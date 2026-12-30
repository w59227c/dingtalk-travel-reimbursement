from __future__ import annotations

import asyncio
import io
import json
import stat
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from threading import Event
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from sqlalchemy import delete, event, func, select, update
from sqlalchemy.orm import Session
from starlette.datastructures import UploadFile

from app.api import reimbursement_files as reimbursement_files_api
from app.core.errors import ApiError
from app.database.session import get_db
from app.excel.template_contract import EXCEL_TEMPLATE
from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementDraftFileRole,
    ReimbursementSubmission,
    ReimbursementUpload,
    utc_now,
)
from app.models.session import UserSession
from app.ocr.engine import FakeOcrEngine
from app.ocr.types import OcrLine
from app.schemas.reimbursements import ReimbursementDraftInput
from app.services.dingtalk import DepartmentIdentity, DingTalkIdentity
from app.services.materials import reimbursement_files
from app.services.materials.file_coordination import SessionFilesRetired, UploadBusy
from app.services.materials.reimbursement_files import recognize_draft_file
from app.services.materials.reimbursement_quota import DraftFileOwner
from app.services.materials.reimbursement_staging import StagingLayoutError
from app.services.reimbursement import reimbursement_preview
from app.services.reimbursement.reimbursement_drafts import DraftActor
from app.services.sessions import require_fresh_active_file_session
from tests.conftest import mock_login
from tests.helpers.materials import insert_draft, material_draft_input, upload_file
from tests.helpers.receipts import named_image_bytes, upload_image_bytes


@pytest.fixture
def synthetic_preview_catalog(monkeypatch):
    from tests.reimbursement.test_reimbursement_drafts import _catalog

    async def fresh_catalog(_session_factory, _workflow):
        return _catalog()

    monkeypatch.setattr(reimbursement_files_api, "load_fresh_submission_catalog", fresh_catalog)


def test_upload_is_durable_private_and_recovers_after_restart(client_factory) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)

    uploaded = upload_file(client, csrf, draft_id, revision=1, content_type="text/plain")

    assert uploaded.status_code == 201, uploaded.text
    data = uploaded.json()["data"]
    assert data["revision"] == 2
    assert data["file"]["role"] == "EXPENSE_SOURCE"
    assert data["file"]["ocrStatus"] == "NOT_REQUESTED"
    assert data["file"]["ocrResult"] is None
    assert "storage" not in uploaded.text.lower()
    file_id = data["file"]["id"]

    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        stored = database.get(ReimbursementDraftFile, file_id)
        assert draft is not None and draft.revision == 2
        assert stored is not None and stored.file_status == "ACTIVE"
        storage_path = client.app.state.reimbursement_staging.root / stored.storage_key
        assert stat.S_IMODE(storage_path.stat().st_mode) == 0o600

    restarted = client_factory(auth_mock_enabled=True)
    mock_login(restarted)
    listed = restarted.get(f"/api/reimbursements/drafts/{draft_id}/files")
    assert listed.status_code == 200, listed.text
    assert listed.json()["data"] == {
        "draftId": draft_id,
        "revision": 2,
        "items": [data["file"]],
    }


@pytest.mark.parametrize("status", ["RESERVED", "WRITING"])
def test_lists_owned_upload_progress_without_exposing_incomplete_content(
    client_factory,
    status: str,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    draft_id = insert_draft(client)
    coordinator = client.app.state.reimbursement_quota
    owner = DraftFileOwner("corp-fixed", "mock-user", draft_id, 1)
    reservation = coordinator.reserve_draft_file(
        owner,
        sort_order=0,
        processing_role=ReimbursementDraftFileRole.EXPENSE_SOURCE,
        original_name="正在上传的票据.png",
        extension="png",
        media_type="image/png",
        reserved_bytes=256,
        expires_at=utc_now() + timedelta(minutes=5),
    )
    if status == "WRITING":
        coordinator.mark_writing(owner, reservation)

    files_url = f"/api/reimbursements/drafts/{draft_id}/files"
    listed = client.get(files_url)
    assert listed.status_code == 200, listed.text
    assert listed.json()["data"]["revision"] == 2
    assert listed.json()["data"]["items"] == []
    (item,) = listed.json()["data"]["pendingUploads"]
    assert item["id"] == reservation.record_id
    assert item["status"] == status
    assert item["name"] == "正在上传的票据.png"
    assert "storage" not in listed.text.lower()
    assert client.get(f"{files_url}/{reservation.record_id}/content").status_code == 404


def test_upload_rejects_duplicate_content_without_changing_the_draft(client_factory) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    content = upload_image_bytes()

    first = upload_file(
        client,
        csrf,
        draft_id,
        revision=1,
        name="原始票据.png",
        content=content,
    )
    duplicate = upload_file(
        client,
        csrf,
        draft_id,
        revision=2,
        name="改名后的同一票据.png",
        content=content,
        role="ATTACHMENT_ONLY",
    )

    assert first.status_code == 201, first.text
    assert duplicate.status_code == 409, duplicate.text
    assert duplicate.json()["error"] == {
        "code": "REIMBURSEMENT_FILE_DUPLICATE",
        "message": "该文件已在本次报销中上传，已跳过：原始票据.png",
    }

    listed = client.get(f"/api/reimbursements/drafts/{draft_id}/files")
    assert listed.status_code == 200, listed.text
    assert listed.json()["data"]["revision"] == 2
    assert [item["name"] for item in listed.json()["data"]["items"]] == ["原始票据.png"]

    with client.app.state.database_session_factory() as database:
        assert (
            database.scalar(
                select(func.count())
                .select_from(ReimbursementDraftFile)
                .where(ReimbursementDraftFile.draft_id == draft_id)
            )
            == 1
        )


@pytest.mark.parametrize("kind", ["other", "payment_proof", "itinerary", "hotel_bill", "waybill"])
def test_replays_only_the_same_completed_upload_operation(client_factory, kind) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    path = f"/api/reimbursements/drafts/{draft_id}/files"
    operation = "a" * 32
    content = upload_image_bytes()

    def upload(revision, operation_id, data=content):
        return upload_file(
            client, csrf, draft_id, revision=revision, content=data, role="ATTACHMENT_ONLY",
            attachment_kind=kind, upload_operation_id=operation_id,
        )

    first = upload(1, operation)
    assert first.status_code == 201, first.text
    saved = first.json()["data"]
    assert saved["file"]["uploadOperationId"] == operation
    assert upload(2, operation).json()["data"] == saved
    assert upload(2, "b" * 32).json()["error"]["code"] == "REIMBURSEMENT_FILE_DUPLICATE"
    assert (
        upload(2, operation, named_image_bytes("other")).json()["error"]["code"]
        == "UPLOAD_OPERATION_CONFLICT"
    )
    listed = client.get(path).json()["data"]
    assert listed["revision"] == 2
    assert listed["items"] == [saved["file"] | {"ocrStale": False}]
    deleted = client.delete(
        f"{path}/{saved['file']['id']}", params={"expectedRevision": 2},
        headers={"X-CSRF-Token": csrf},
    )
    assert deleted.status_code == 200, deleted.text
    assert upload(3, operation).json()["error"]["code"] == "UPLOAD_OPERATION_CONFLICT"
    assert client.get(path).json()["data"]["items"] == []


def test_upload_allows_a_reused_name_when_the_content_changed(client_factory) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)

    first = upload_file(
        client,
        csrf,
        draft_id,
        revision=1,
        name="发票.png",
        content=upload_image_bytes(color="white"),
    )
    changed = upload_file(
        client,
        csrf,
        draft_id,
        revision=2,
        name="发票.png",
        content=upload_image_bytes(color="black"),
    )

    assert first.status_code == 201, first.text
    assert changed.status_code == 201, changed.text
    assert changed.json()["data"]["revision"] == 3


def test_locked_draft_lists_only_purged_file_metadata_referenced_by_submitted_input(
    client_factory,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    source = upload_file(client, csrf, draft_id, revision=1, name="打车发票.png")
    itinerary = upload_file(
        client,
        csrf,
        draft_id,
        revision=2,
        name="打车行程单.png",
        role="ATTACHMENT_ONLY",
    )
    deleted_before_submit = upload_file(
        client,
        csrf,
        draft_id,
        revision=3,
        name="已删除材料.png",
        role="ATTACHMENT_ONLY",
    )
    source_id = source.json()["data"]["file"]["id"]
    itinerary_id = itinerary.json()["data"]["file"]["id"]
    deleted_id = deleted_before_submit.json()["data"]["file"]["id"]

    with client.app.state.database_session_factory() as database:
        draft_record = database.get(ReimbursementDraft, draft_id)
        assert draft_record is not None
        input_data = json.loads(draft_record.input_json)
        input_data["items"][0].update(
            {
                "sourceFileId": source_id,
                "requiresItinerary": True,
                "transportType": "ride_hailing",
                "itineraryFileIds": [itinerary_id],
            }
        )
        draft_record.input_json = json.dumps(
            input_data,
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        )
        draft_record.status = "LOCKED"
        draft_record.locked_at = utc_now()
        for file_id, kind in (
            (source_id, "other"),
            (itinerary_id, "itinerary"),
            (deleted_id, "other"),
        ):
            file_record = database.get(ReimbursementDraftFile, file_id)
            assert file_record is not None
            file_record.attachment_kind = kind
            file_record.file_status = "PURGED"
            file_record.purged_at = utc_now()
        database.commit()

    listed = client.get(f"/api/reimbursements/drafts/{draft_id}/files")

    assert listed.status_code == 200, listed.text
    files = listed.json()["data"]["items"]
    assert [item["id"] for item in files] == [source_id, itinerary_id]
    assert [item["status"] for item in files] == ["PURGED", "PURGED"]


@pytest.mark.parametrize("diagnostic", [False, True])
def test_unfinished_upload_preserves_earlier_material_and_allows_retry(
    client_factory, diagnostic,
):
    client = client_factory(
        auth_mock_enabled=True, admin_user_ids="mock-user", upload_spool_memory_bytes=1,
    )
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    first = upload_file(client, csrf, draft_id, revision=1)
    assert first.status_code == 201
    files = f"/api/reimbursements/drafts/{draft_id}/files"
    saved = client.get(files).json()["data"]
    usage = client.app.state.reimbursement_quota.usage()
    image = upload_image_bytes(color="red")
    path = (
        "/api/admin/receipts/diagnose"
        if diagnostic else f"{files}?expectedRevision=2&role=EXPENSE_SOURCE"
    )
    failed = client.post(
        path,
        headers={
            "X-CSRF-Token": csrf,
            "Content-Type": "multipart/form-data; boundary=broken",
        },
        content=(
            b'--broken\r\nContent-Disposition: form-data; name="files[]"; '
            b'filename="second.png"\r\nContent-Type: image/png\r\n\r\n'
            + image + b"\r\n--broken\r\n"
        ),
    )
    assert failed.status_code == 400
    assert failed.json()["error"]["code"] == "MALFORMED_MULTIPART"
    assert not list((client.app.state.settings.temp_dir / ".spool").glob("*.spool"))
    assert client.get(files).json()["data"] == saved
    assert client.app.state.reimbursement_quota.usage() == usage
    retried = upload_file(client, csrf, draft_id, revision=2, name="second.png", content=image)
    assert retried.status_code == 201, retried.text
    assert client.get(files).json()["data"]["items"] == [
        first.json()["data"]["file"], retried.json()["data"]["file"],
    ]


def test_upload_releases_sync_session_before_reading_multipart(
    client_factory,
    monkeypatch,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    database = client.app.state.database_session_factory()

    def database_override():
        yield database

    async def stop_at_multipart(*_args, **_kwargs):
        assert not database.in_transaction()
        raise ApiError("BOUNDARY_REACHED", "boundary reached", 418)

    client.app.dependency_overrides[get_db] = database_override
    monkeypatch.setattr(reimbursement_files_api, "parse_upload_files", stop_at_multipart)
    try:
        response = upload_file(client, csrf, draft_id, revision=1)
    finally:
        client.app.dependency_overrides.pop(get_db, None)
        database.close()

    assert response.status_code == 418, response.text
    assert response.json()["error"]["code"] == "BOUNDARY_REACHED"


def test_upload_rechecks_session_inside_lease_and_holds_it_through_persist(
    client_factory,
    monkeypatch,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    database = client.app.state.database_session_factory()
    events: list[str] = []

    class RecordingCoordinator:
        active = False

        @asynccontextmanager
        async def async_upload_lease(self, session_id_hash: str):
            assert len(session_id_hash) == 64
            self.active = True
            events.append("lease")
            try:
                yield
            finally:
                self.active = False
                events.append("release")

    coordinator = RecordingCoordinator()

    def database_override():
        yield database

    def checked_fresh_session(session_factory, settings, session_id_hash):
        assert coordinator.active
        assert not database.in_transaction()
        events.append("fresh")
        return require_fresh_active_file_session(session_factory, settings, session_id_hash)

    async def stop_at_persist(**_kwargs):
        assert coordinator.active
        assert not database.in_transaction()
        assert events == ["lease", "fresh"]
        await asyncio.sleep(0)
        assert coordinator.active
        events.append("persist")
        raise ApiError("BOUNDARY_REACHED", "boundary reached", 418)

    client.app.state.file_coordinator = coordinator
    client.app.dependency_overrides[get_db] = database_override
    monkeypatch.setattr(
        reimbursement_files_api,
        "require_fresh_active_file_session",
        checked_fresh_session,
    )
    monkeypatch.setattr(reimbursement_files_api, "persist_draft_upload", stop_at_persist)
    try:
        response = upload_file(client, csrf, draft_id, revision=1)
    finally:
        client.app.dependency_overrides.pop(get_db, None)
        database.close()

    assert response.status_code == 418, response.text
    assert response.json()["error"]["code"] == "BOUNDARY_REACHED"
    assert events == ["lease", "fresh", "persist", "release"]


def test_upload_rechecks_the_session_after_initial_authorization(
    client_factory,
    monkeypatch,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    original_require_owned_draft = reimbursement_files_api.require_owned_draft
    multipart_consumed = False

    def remove_session_after_initial_check(*args, **kwargs):
        draft = original_require_owned_draft(*args, **kwargs)
        with client.app.state.database_session_factory() as database:
            database.execute(delete(UserSession))
            database.commit()
        return draft

    async def record_multipart_consumption(*_args, **_kwargs):
        nonlocal multipart_consumed
        multipart_consumed = True
        raise AssertionError("multipart body must not be consumed for a retired session")

    monkeypatch.setattr(
        reimbursement_files_api,
        "require_owned_draft",
        remove_session_after_initial_check,
    )
    monkeypatch.setattr(
        reimbursement_files_api,
        "parse_upload_files",
        record_multipart_consumption,
    )

    response = upload_file(client, csrf, draft_id, revision=1)

    assert response.status_code == 401, response.text
    assert response.json()["error"]["code"] == "UNAUTHORIZED"
    assert multipart_consumed is False
    assert client.app.state.reimbursement_quota.usage().reserved_bytes == 0


@pytest.mark.parametrize(
    ("failure", "expected_status", "expected_code"),
    [
        (SessionFilesRetired("session retired"), 401, "UNAUTHORIZED"),
        (UploadBusy("admission busy"), 429, "UPLOAD_BUSY"),
    ],
)
def test_upload_maps_admission_failures_before_consuming_multipart(
    client_factory,
    monkeypatch,
    failure: Exception,
    expected_status: int,
    expected_code: str,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    multipart_consumed = False

    class RejectingCoordinator:
        @asynccontextmanager
        async def async_upload_lease(self, _session_id_hash: str):
            raise failure
            yield

    async def record_multipart_consumption(*_args, **_kwargs):
        nonlocal multipart_consumed
        multipart_consumed = True
        raise AssertionError("multipart body must not be consumed without admission")

    client.app.state.file_coordinator = RejectingCoordinator()
    monkeypatch.setattr(
        reimbursement_files_api,
        "parse_upload_files",
        record_multipart_consumption,
    )

    response = upload_file(client, csrf, draft_id, revision=1)

    assert response.status_code == expected_status, response.text
    assert response.json()["error"]["code"] == expected_code
    assert multipart_consumed is False
    assert client.app.state.reimbursement_quota.usage().reserved_bytes == 0


def test_upload_reuses_magic_validation_and_attachment_role_blocks_ocr(client_factory) -> None:
    client = client_factory(auth_mock_enabled=True, ocr_enabled=True, ocr_engine=FakeOcrEngine())
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)

    mismatch = upload_file(client, csrf, draft_id, revision=1, name="wrong.jpg")
    assert mismatch.status_code == 400
    assert mismatch.json()["error"]["code"] == "FILE_TYPE_MISMATCH"
    assert client.app.state.reimbursement_quota.usage().reserved_bytes == 0

    attached = upload_file(
        client,
        csrf,
        draft_id,
        revision=1,
        role="ATTACHMENT_ONLY",
    )
    assert attached.status_code == 201, attached.text
    file_id = attached.json()["data"]["file"]["id"]
    recognized = client.post(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}/ocr",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 2},
    )
    assert recognized.status_code == 409
    assert recognized.json()["error"]["code"] == "REIMBURSEMENT_FILE_OCR_NOT_ALLOWED"


def test_upload_quota_failure_creates_no_persistent_bytes(client_factory) -> None:
    client = client_factory(
        auth_mock_enabled=True,
        upload_max_file_bytes=4096,
        upload_max_request_bytes=8192,
        session_max_bytes=4096,
        temp_storage_max_bytes=16384,
        temp_storage_reserve_bytes=8192,
        # Two full originals fit, leaving exactly the PDF and workbook reserve.
        reimbursement_staging_max_bytes=16384,
    )
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    quota_owner_draft_id = insert_draft(client)
    with client.app.state.database_session_factory() as database:
        database.get(
            ReimbursementDraft, quota_owner_draft_id
        ).owner_user_id = "synthetic-quota-owner"
        database.commit()
    quota = client.app.state.reimbursement_quota
    for sort_order in range(2):
        quota.reserve_draft_file(
            DraftFileOwner(
                "corp-fixed",
                "synthetic-quota-owner",
                quota_owner_draft_id,
                sort_order + 1,
            ),
            sort_order=sort_order,
            processing_role=ReimbursementDraftFileRole.EXPENSE_SOURCE,
            original_name=f"reserved-{sort_order}.png",
            extension="png",
            media_type="image/png",
            reserved_bytes=4096,
            expires_at=utc_now() + timedelta(minutes=5),
        )

    response = upload_file(client, csrf, draft_id, revision=1)

    assert response.status_code == 503
    assert response.json()["error"]["code"] == "REIMBURSEMENT_STORAGE_FULL"
    assert quota.usage().reserved_bytes == 8192
    assert not [
        path for path in client.app.state.reimbursement_staging.root.rglob("*") if path.is_file()
    ]
    with client.app.state.database_session_factory() as database:
        assert database.scalar(select(func.count()).select_from(ReimbursementDraftFile)) == 2


@pytest.mark.parametrize("published", [False, True])
@pytest.mark.parametrize("cleanup", ["delete", "draft_ttl", "upload_ttl", "restart"])
def test_cleanup_waits_for_durable_upload_before_releasing_files_and_quota(
    client_factory, monkeypatch, cleanup, published,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    url = f"/api/reimbursements/drafts/{draft_id}"
    quota = client.app.state.reimbursement_quota
    staging = client.app.state.reimbursement_staging
    first = upload_file(client, csrf, draft_id, revision=1, name="first.png")
    assert first.status_code == 201
    first_id = first.json()["data"]["file"]["id"]
    write = staging.write_stream
    ready, resume = Event(), Event()

    def paused_write(*args, **kwargs):
        result = write(*args, **kwargs) if published else None
        ready.set()
        assert resume.wait(10)
        return result if published else write(*args, **kwargs)

    monkeypatch.setattr(staging, "write_stream", paused_write)
    with ThreadPoolExecutor(max_workers=1) as pool:
        posting = pool.submit(upload_file, client, csrf, draft_id, revision=2, name="second.png")
        try:
            assert ready.wait(10)
            data = client.get(f"{url}/files").json()["data"]
            assert data["revision"] == 3
            assert data["pendingUploads"][0]["status"] == "WRITING"
            usage = quota.usage()
            if cleanup == "delete":
                response = client.delete(
                    url, headers={"X-CSRF-Token": csrf}, params={"expectedRevision": 3},
                )
                assert response.status_code == 409
                assert response.json()["error"]["code"] == "REIMBURSEMENT_FILE_BUSY"
            elif cleanup == "restart":
                assert quota.reclaim_interrupted_local_writes() == 0
            else:
                delay = timedelta(days=2) if cleanup == "draft_ttl" else timedelta(hours=1)
                failures = []
                assert quota.reclaim_expired(now=utc_now() + delay, on_failure=failures.append) == 0
                assert failures == []
            assert quota.usage() == usage
            assert client.get(f"{url}/files").json()["data"] == data
        finally:
            resume.set()
        result = posting.result(timeout=10)

    assert result.status_code == 201, result.text
    second_id = result.json()["data"]["file"]["id"]
    for file_id, name in [(first_id, "first.png"), (second_id, "second.png")]:
        assert client.get(f"{url}/files/{file_id}/content").content == named_image_bytes(name)
    assert quota.usage() == usage
    assert quota.reclaim_interrupted_local_writes() == 0
    if cleanup == "delete":
        response = client.delete(
            url, headers={"X-CSRF-Token": csrf}, params={"expectedRevision": 3},
        )
        assert response.status_code == 200
    else:
        assert quota.reclaim_expired(now=utc_now() + timedelta(days=2)) == 1
    assert client.get(url).status_code == 404
    assert quota.usage().reserved_bytes == 0
    assert not any(path.is_file() for path in staging.root.rglob("*"))


def test_upload_during_directory_cleanup_can_retry_without_a_new_revision(client_factory):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    with client.app.state.reimbursement_staging.recovery_guard(draft_id, exclusive=True):
        busy = upload_file(client, csrf, draft_id, revision=1)
        assert busy.status_code == 429
        assert busy.json()["error"]["code"] == "UPLOAD_BUSY"
        assert client.app.state.reimbursement_quota.usage().reserved_bytes == 0
    assert upload_file(client, csrf, draft_id, revision=1).status_code == 201


@pytest.mark.parametrize("phase", ["reserve_draft_file", "finalize_draft_file"])
def test_upload_waiting_for_sqlite_write_does_not_block_health(client_factory, monkeypatch, phase):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    quota = client.app.state.reimbursement_quota
    original = getattr(quota, phase)
    phase_started, continue_upload, write_requested = Event(), Event(), Event()

    def synchronize_write(*args, **kwargs):
        phase_started.set()
        assert continue_upload.wait(10)
        return original(*args, **kwargs)

    monkeypatch.setattr(quota, phase, synchronize_write)
    engine = client.app.state.database_engine
    with ThreadPoolExecutor(max_workers=2) as executor, engine.connect() as lock:
        def observe_begin(connection, _cursor, statement, *_):
            if (
                connection is not lock
                and statement == "BEGIN IMMEDIATE"
                and continue_upload.is_set()
            ):
                write_requested.set()

        event.listen(engine, "before_cursor_execute", observe_begin)
        try:
            posting = executor.submit(upload_file, client, csrf, draft_id, revision=1)
            assert phase_started.wait(10)
            lock.exec_driver_sql("BEGIN IMMEDIATE")
            continue_upload.set()
            assert write_requested.wait(2)
            health = executor.submit(client.get, "/api/health")
            assert health.result(timeout=2).status_code == 200
            assert not posting.done()
        finally:
            lock.rollback()
            continue_upload.set()
            event.remove(engine, "before_cursor_execute", observe_begin)
        assert posting.result(timeout=10).status_code == 201


@pytest.mark.parametrize("action", ["rename", "delete", "clear"])
def test_file_mutation_waiting_for_sqlite_write_does_not_block_health(client_factory, action):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(client, csrf, draft_id, revision=1).json()["data"]
    base = f"/api/reimbursements/drafts/{draft_id}/files"
    path = f"{base}/{uploaded['file']['id']}"
    headers = {"X-CSRF-Token": csrf}
    revision = {"expectedRevision": uploaded["revision"]}
    engine = client.app.state.database_engine
    write_requested = Event()

    def mutate():
        if action == "rename":
            return client.patch(path, headers=headers, json={**revision, "name": "updated.png"})
        if action == "delete":
            return client.delete(path, headers=headers, params=revision)
        return client.post(f"{base}/clear", headers=headers, json=revision)

    def observe_write(_connection, _cursor, statement, *_):
        if statement.startswith(("BEGIN IMMEDIATE", "UPDATE reimbursement_drafts ")):
            write_requested.set()

    with ThreadPoolExecutor(max_workers=2) as executor, engine.connect() as lock:
        lock.exec_driver_sql("BEGIN IMMEDIATE")
        event.listen(engine, "before_cursor_execute", observe_write)
        try:
            pending = executor.submit(mutate)
            assert write_requested.wait(5)
            assert executor.submit(client.get, "/api/health").result(timeout=2).status_code == 200
            assert not pending.done()
        finally:
            lock.rollback()
            event.remove(engine, "before_cursor_execute", observe_write)
        result = pending.result(timeout=10)
    assert result.status_code == 200, result.text
    assert result.json()["data"]["revision"] == uploaded["revision"] + 1


@pytest.mark.asyncio
@pytest.mark.parametrize("cancellation", ["repeated", "shutdown"])
async def test_cancel_keeps_draft_reservation_until_disk_writer_finishes(
    client_factory, monkeypatch, tmp_path, cancellation,
):
    client = client_factory(auth_mock_enabled=True)
    draft_id = insert_draft(client)
    quota = client.app.state.reimbursement_quota
    staging = client.app.state.reimbursement_staging
    ready, resume = Event(), Event()
    write = staging.write_stream

    def paused_write(*args, **kwargs):
        ready.set()
        assert resume.wait(10)
        return write(*args, **kwargs)

    monkeypatch.setattr(staging, "write_stream", paused_write)
    path = tmp_path / "synthetic.png"
    path.write_bytes(upload_image_bytes())
    with path.open("rb") as source:
        prior_tasks = asyncio.all_tasks()
        task = asyncio.create_task(reimbursement_files.persist_draft_upload(
            upload=UploadFile(source, filename=path.name),
            actor=DraftActor(
                corp_id="corp-fixed", user_id="mock-user",
                department_id="100", department_name="测试部门",
            ),
            draft_id=draft_id,
            expected_revision=1,
            processing_role=ReimbursementDraftFileRole.EXPENSE_SOURCE,
            settings=client.app.state.settings,
            session_factory=client.app.state.database_session_factory,
            quota=quota,
            staging=staging,
            process_runner=client.app.state.file_validation_runner,
        ))
        try:
            assert await asyncio.to_thread(ready.wait, 10)
            if cancellation == "shutdown":
                # Simulate loop shutdown for the request and all its child tasks.
                for pending in asyncio.all_tasks() - prior_tasks:
                    pending.cancel()
            else:
                task.cancel()
                await asyncio.sleep(0)
                task.cancel()
            done, _ = await asyncio.wait([task], timeout=0.05)
            assert not done
            assert quota.usage().reserved_bytes == path.stat().st_size
        finally:
            resume.set()
            with pytest.raises(asyncio.CancelledError):
                await task

    assert quota.usage().reserved_bytes == 0
    assert not any(path.is_file() for path in staging.root.rglob("*"))
    with client.app.state.database_session_factory() as database:
        assert database.scalar(select(ReimbursementDraftFile.file_status)) == "PURGED"


def test_upload_revision_drift_discards_written_object_and_reservation(
    client_factory,
    monkeypatch,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    quota = client.app.state.reimbursement_quota
    original_finalize = quota.finalize_draft_file

    def finalize_after_competing_update(owner, reservation, staged, *, actor):
        with client.app.state.database_session_factory() as database:
            database.execute(
                update(ReimbursementDraft)
                .where(ReimbursementDraft.id == draft_id)
                .values(revision=3)
            )
            database.commit()
        return original_finalize(owner, reservation, staged, actor=actor)

    monkeypatch.setattr(quota, "finalize_draft_file", finalize_after_competing_update)

    response = upload_file(client, csrf, draft_id, revision=1)

    assert response.status_code == 409, response.text
    assert response.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_REVISION_CONFLICT"
    assert quota.usage().reserved_bytes == 0
    assert not [
        path for path in client.app.state.reimbursement_staging.root.rglob("*") if path.is_file()
    ]
    with client.app.state.database_session_factory() as database:
        file = database.scalar(select(ReimbursementDraftFile))
        assert file is not None and file.file_status == "PURGED"
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft is not None and draft.revision == 3


def test_batch_clear_uses_one_revision_and_preserves_manual_input(client_factory) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    ids = []
    for index in range(3):
        response = upload_file(client, csrf, draft_id, revision=index + 1, name=f"file{index}.png")
        assert response.status_code == 201, response.text
        ids.append(response.json()["data"]["file"]["id"])
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        data = material_draft_input()
        manual = dict(data["items"][0])
        manual["description"] = "手工费用"
        manual["itineraryFileIds"] = [ids[1]]
        manual["paymentProofFileIds"] = [ids[2]]
        data["items"][0]["sourceFileId"] = ids[0]
        data["items"].append(manual)
        data["dismissedOcrFileIds"] = [ids[1]]
        draft.input_json = json.dumps(data)
        database.commit()
    url = f"/api/reimbursements/drafts/{draft_id}/files/clear"
    assert client.post(url, json={"expectedRevision": 4}).status_code == 403
    assert (
        client.post(url, headers={"X-CSRF-Token": csrf}, json={"expectedRevision": 3}).status_code
        == 409
    )
    cleared = client.post(url, headers={"X-CSRF-Token": csrf}, json={"expectedRevision": 4})
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["data"]["revision"] == 5
    assert set(cleared.json()["data"]["deletedFileIds"]) == set(ids)
    assert client.app.state.reimbursement_quota.usage().reserved_bytes == 0
    after = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]["input"]
    assert len(after["items"]) == 1
    assert after["items"][0]["description"] == "手工费用"
    assert after["items"][0]["itineraryFileIds"] == []
    assert after["items"][0]["paymentProofFileIds"] == []
    assert after["dismissedOcrFileIds"] == []
    assert after["trip"] == data["trip"]
    again = client.post(url, headers={"X-CSRF-Token": csrf}, json={"expectedRevision": 5})
    assert again.status_code == 200
    assert again.json()["data"] == {"draftId": draft_id, "revision": 5, "deletedFileIds": []}
    assert upload_file(client, csrf, draft_id, revision=5).status_code == 201


def test_batch_clear_parallel_cleanup_failure_is_resumable(client_factory, monkeypatch) -> None:
    from threading import Barrier, Lock

    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    for index in range(4):
        assert (
            upload_file(
                client, csrf, draft_id, revision=index + 1, name=f"receipt{index}.png"
            ).status_code
            == 201
        )
    staging = client.app.state.reimbursement_staging
    original = staging.delete
    barrier = Barrier(2, timeout=5)
    lock = Lock()
    active = 0
    peak = 0
    calls = 0

    def controlled_delete(*args, **kwargs):
        nonlocal active, peak, calls
        with lock:
            active += 1
            peak = max(peak, active)
            calls += 1
            call = calls
        try:
            barrier.wait()
            if call == 1:
                raise StagingLayoutError("simulated failure")
            return original(*args, **kwargs)
        finally:
            with lock:
                active -= 1

    monkeypatch.setattr(staging, "delete", controlled_delete)
    url = f"/api/reimbursements/drafts/{draft_id}/files/clear"
    failed = client.post(url, headers={"X-CSRF-Token": csrf}, json={"expectedRevision": 5})
    assert failed.status_code >= 400
    assert calls == 4 and peak == 2
    with client.app.state.database_session_factory() as database:
        files = list(
            database.scalars(
                select(ReimbursementDraftFile).where(ReimbursementDraftFile.draft_id == draft_id)
            )
        )
        assert sorted(file.file_status for file in files) == [
            "DELETING",
            "PURGED",
            "PURGED",
            "PURGED",
        ]
        assert database.get(ReimbursementDraft, draft_id).revision == 6
    assert client.app.state.reimbursement_quota.usage().reserved_bytes > 0
    monkeypatch.setattr(staging, "delete", original)
    retry = client.post(url, headers={"X-CSRF-Token": csrf}, json={"expectedRevision": 6})
    assert retry.status_code == 200, retry.text
    assert len(retry.json()["data"]["deletedFileIds"]) == 1
    assert client.app.state.reimbursement_quota.usage().reserved_bytes == 0


def test_batch_clear_rejects_running_ocr_without_partial_changes(client_factory) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    for index in range(2):
        uploaded = upload_file(client, csrf, draft_id, revision=index + 1, name=f"{index}.png")
        assert uploaded.status_code == 201
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, uploaded.json()["data"]["file"]["id"])
        file.ocr_status = "RUNNING"
        database.commit()
    response = client.post(
        f"/api/reimbursements/drafts/{draft_id}/files/clear",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 3},
    )
    assert response.status_code == 409
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementDraft, draft_id).revision == 3
        assert all(
            file.file_status == "ACTIVE"
            for file in database.scalars(
                select(ReimbursementDraftFile).where(ReimbursementDraftFile.draft_id == draft_id)
            )
        )


def test_batch_clear_allows_stale_running_ocr_after_restart(client_factory) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    stale_upload = upload_file(client, csrf, draft_id, revision=1, name="stale.png")
    current_upload = upload_file(client, csrf, draft_id, revision=2, name="current.png")
    assert stale_upload.status_code == 201
    assert current_upload.status_code == 201
    stale_file_id = stale_upload.json()["data"]["file"]["id"]
    current_file_id = current_upload.json()["data"]["file"]["id"]

    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, stale_file_id)
        file.ocr_status = "RUNNING"
        file.updated_at = utc_now() - timedelta(
            seconds=client.app.state.settings.ocr_operation_timeout_seconds + 31
        )
        database.commit()

    response = client.post(
        f"/api/reimbursements/drafts/{draft_id}/files/clear",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 3},
    )

    assert response.status_code == 200, response.text
    assert set(response.json()["data"]["deletedFileIds"]) == {
        stale_file_id,
        current_file_id,
    }
    with client.app.state.database_session_factory() as database:
        stale_file = database.get(ReimbursementDraftFile, stale_file_id)
        assert stale_file.file_status == "PURGED"
        assert stale_file.ocr_status == "FAILED"
        assert database.get(ReimbursementDraftFile, current_file_id).file_status == "PURGED"


def test_delete_allows_stale_running_ocr_after_restart(client_factory) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(client, csrf, draft_id, revision=1)
    assert uploaded.status_code == 201
    file_id = uploaded.json()["data"]["file"]["id"]

    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        file.ocr_status = "RUNNING"
        file.updated_at = utc_now() - timedelta(
            seconds=client.app.state.settings.ocr_operation_timeout_seconds + 31
        )
        database.commit()

    response = client.delete(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
        params={"expectedRevision": 2},
        headers={"X-CSRF-Token": csrf},
    )

    assert response.status_code == 200, response.text
    assert response.json()["data"]["deletedFileId"] == file_id
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        assert file.file_status == "PURGED"
        assert file.ocr_status == "FAILED"


@pytest.mark.parametrize("request_id", [None, "fixture-ocr-before-restart"])
def test_listing_exposes_stale_running_ocr_without_mutating_from_get(
    client_factory, request_id,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(client, csrf, draft_id, revision=1)
    assert uploaded.status_code == 201
    file_id = uploaded.json()["data"]["file"]["id"]

    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        file.ocr_status = "RUNNING"
        marker = {"operationId": "interrupted-operation"}
        if request_id:
            marker["requestId"] = request_id
        file.ocr_result_json = json.dumps(marker)
        file.updated_at = utc_now() - timedelta(
            seconds=client.app.state.settings.ocr_operation_timeout_seconds + 31
        )
        database.commit()

    response = client.get(f"/api/reimbursements/drafts/{draft_id}/files")

    assert response.status_code == 200, response.text
    listed = response.json()["data"]["items"][0]
    assert listed["ocrStatus"] == "RUNNING"
    assert listed["ocrStale"] is True
    assert listed.get("ocrInterruptedRequestId") == request_id
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementDraftFile, file_id).ocr_status == "RUNNING"


def test_listing_exposes_stale_hotel_ocr_as_retryable(client_factory) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(
        client,
        csrf,
        draft_id,
        revision=1,
        role="ATTACHMENT_ONLY",
        attachment_kind="hotel_bill",
    )
    assert uploaded.status_code == 201
    file_id = uploaded.json()["data"]["file"]["id"]
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        file.ocr_status = "RUNNING"
        file.ocr_result_json = json.dumps({"operationId": "interrupted-hotel"})
        file.updated_at = utc_now() - timedelta(
            seconds=client.app.state.settings.ocr_operation_timeout_seconds + 31
        )
        database.commit()

    response = client.get(f"/api/reimbursements/drafts/{draft_id}/files")

    assert response.status_code == 200, response.text
    listed = response.json()["data"]["items"][0]
    assert listed["attachmentKind"] == "hotel_bill"
    assert listed["ocrStatus"] == "RUNNING"
    assert listed["ocrStale"] is True


def test_patch_and_delete_use_revision_cas_and_delete_physical_first(client_factory) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(client, csrf, draft_id, revision=1)
    file_id = uploaded.json()["data"]["file"]["id"]

    wrong_name = client.patch(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 2, "name": "changed.pdf"},
    )
    assert wrong_name.status_code == 400
    assert wrong_name.json()["error"]["code"] == "FILE_TYPE_MISMATCH"

    changed = client.patch(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
        headers={"X-CSRF-Token": csrf},
        json={
            "expectedRevision": 2,
            "name": "行程单.png",
            "role": "ATTACHMENT_ONLY",
        },
    )
    assert changed.status_code == 200, changed.text
    assert changed.json()["data"]["revision"] == 3
    assert changed.json()["data"]["file"]["name"] == "行程单.png"

    stale = client.delete(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
        params={"expectedRevision": 2},
        headers={"X-CSRF-Token": csrf},
    )
    assert stale.status_code == 409

    deleted = client.delete(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
        params={"expectedRevision": 3},
        headers={"X-CSRF-Token": csrf},
    )
    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["data"]["revision"] == 4
    assert client.app.state.reimbursement_quota.usage().reserved_bytes == 0
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        assert file is not None and file.file_status == "PURGED"
        assert not (client.app.state.reimbursement_staging.root / file.storage_key).exists()

    repeated = client.delete(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
        params={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf},
    )
    assert repeated.status_code == 200
    assert repeated.json()["data"]["revision"] == 4


@pytest.mark.parametrize("operation", ["upload", "edit"])
def test_material_write_returns_the_file_from_its_own_revision(
    client_factory, monkeypatch, operation,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    second_page = TestClient(client.app, cookies=client.cookies)
    headers = {"X-CSRF-Token": csrf}
    draft_id = insert_draft(client)
    files_path = f"/api/reimbursements/drafts/{draft_id}/files"
    first_name, later_name = "合成材料 A.png", "合成材料 B.png"
    competing = None

    def edit_from_second_page():
        nonlocal competing
        listed = second_page.get(files_path).json()["data"]
        (file,) = listed["items"]
        assert file["name"] == first_name
        competing = second_page.patch(f"{files_path}/{file['id']}", headers=headers, json={
            "expectedRevision": listed["revision"], "name": later_name,
        })
        assert competing.status_code == 200, competing.text

    if operation == "upload":
        quota = client.app.state.reimbursement_quota
        finalize = quota.finalize_draft_file

        def finalize_then_edit(*args, **kwargs):
            result = finalize(*args, **kwargs)
            edit_from_second_page()
            return result

        monkeypatch.setattr(quota, "finalize_draft_file", finalize_then_edit)
        response = upload_file(client, csrf, draft_id, revision=1, name=first_name)
        expected_revision = 2
    else:
        uploaded = upload_file(client, csrf, draft_id, revision=1)
        assert uploaded.status_code == 201, uploaded.text
        file_id = uploaded.json()["data"]["file"]["id"]
        commit = Session.commit

        def commit_then_edit(database):
            commit(database)
            with client.app.state.database_session_factory() as other:
                if other.get(ReimbursementDraft, draft_id).revision != 3:
                    return
            edit_from_second_page()

        monkeypatch.setattr(Session, "commit", commit_then_edit)
        response = client.patch(f"{files_path}/{file_id}", headers=headers, json={
            "expectedRevision": 2, "name": first_name,
        })
        expected_revision = 3

    assert response.is_success, response.text
    returned = response.json()["data"]
    assert (returned["revision"], returned["file"]["name"]) == (expected_revision, first_name)
    assert competing is not None
    latest = competing.json()["data"]
    assert (latest["revision"], latest["file"]["name"]) == (expected_revision + 1, later_name)


def test_file_list_keeps_items_from_its_snapshot_during_concurrent_edit(
    client_factory, monkeypatch,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(client, csrf, draft_id, revision=1, name="合成材料 A.png")
    assert uploaded.status_code == 201, uploaded.text
    file_id = uploaded.json()["data"]["file"]["id"]
    path = f"/api/reimbursements/drafts/{draft_id}/files"
    original = reimbursement_files.require_owned_draft
    edited = None

    def read_then_edit(*args, **kwargs):
        nonlocal edited
        draft = original(*args, **kwargs)
        if draft.revision == 2 and not kwargs.get("mutable") and edited is None:
            edited = client.patch(f"{path}/{file_id}", headers={"X-CSRF-Token": csrf}, json={
                "expectedRevision": 2, "name": "合成材料 B.png",
            })
            assert edited.status_code == 200, edited.text
        return draft

    monkeypatch.setattr(reimbursement_files, "require_owned_draft", read_then_edit)
    earlier = client.get(path).json()["data"]
    assert (earlier["revision"], earlier["items"][0]["name"]) == (2, "合成材料 A.png")
    assert edited is not None
    latest = client.get(path).json()["data"]
    assert (latest["revision"], latest["items"][0]["name"]) == (3, "合成材料 B.png")


@pytest.mark.parametrize("damage", ["missing", "hash_mismatch"])
def test_expense_source_conversion_reports_missing_or_changed_original(
    client_factory, damage: str,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(
        client, csrf, draft_id, revision=1, role="ATTACHMENT_ONLY", attachment_kind="hotel_bill",
    )
    assert uploaded.status_code == 201, uploaded.text
    file_id = uploaded.json()["data"]["file"]["id"]
    with client.app.state.database_session_factory() as database:
        stored_file = database.get(ReimbursementDraftFile, file_id)
        storage_path = client.app.state.reimbursement_staging.root / stored_file.storage_key
    if damage == "missing":
        storage_path.unlink()
    else:
        original = storage_path.read_bytes()
        storage_path.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))

    response = client.patch(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 2, "role": "EXPENSE_SOURCE"},
    )

    assert response.status_code == 409, response.text
    detail = response.json()["error"]
    assert detail["code"] == "REIMBURSEMENT_DRAFT_FILE_CHANGED"
    assert ("先删除" if damage == "missing" else "联系管理员") in detail["message"]
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementDraft, draft_id).revision == 2
        stored_file = database.get(ReimbursementDraftFile, file_id)
        assert stored_file.processing_role == "ATTACHMENT_ONLY"
        assert stored_file.attachment_kind == "hotel_bill"
    assert not list((client.app.state.settings.temp_dir / ".spool").glob("ocr-*"))


@pytest.mark.parametrize("bulk", [False, True])
def test_changed_original_retains_quota_and_reports_recovery_until_restored(client_factory, bulk):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    headers = {"X-CSRF-Token": csrf}
    draft_id = insert_draft(client)
    uploaded = upload_file(client, csrf, draft_id, revision=1, role="ATTACHMENT_ONLY")
    file_id = uploaded.json()["data"]["file"]["id"]
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        path = client.app.state.reimbursement_staging.root / file.storage_key
    original = path.read_bytes()
    damaged = original[:-1] + bytes([original[-1] ^ 1])
    path.write_bytes(damaged)
    base = f"/api/reimbursements/drafts/{draft_id}/files"
    failed = (
        client.post(f"{base}/clear", json={"expectedRevision": 2}, headers=headers)
        if bulk else client.delete(f"{base}/{file_id}?expectedRevision=2", headers=headers)
    )
    assert failed.status_code == 409
    detail = failed.json()["error"]
    assert detail["code"] == "REIMBURSEMENT_DRAFT_FILE_CHANGED"
    assert "联系管理员" in detail["message"] and "重试删除" in detail["message"]
    assert path.read_bytes() == damaged
    assert client.app.state.reimbursement_quota.usage().reserved_bytes == len(original)
    pending = client.get(base).json()["data"]
    assert pending["items"][0]["status"] == "DELETING"

    path.write_bytes(original)
    retry = client.delete(
        f"{base}/{file_id}", params={"expectedRevision": pending["revision"]}, headers=headers,
    )
    assert retry.status_code == 200, retry.text
    assert not path.exists()
    assert client.app.state.reimbursement_quota.usage().reserved_bytes == 0


def test_hotel_date_edits_validate_combined_fields_and_allow_clearing(client_factory) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(
        client, csrf, draft_id, revision=1, role="ATTACHMENT_ONLY", attachment_kind="hotel_bill"
    )
    file_id = uploaded.json()["data"]["file"]["id"]
    endpoint = f"/api/reimbursements/drafts/{draft_id}/files/{file_id}"

    def patch(revision: int, **fields: str | None):
        return client.patch(
            endpoint,
            headers={"X-CSRF-Token": csrf},
            json={"expectedRevision": revision, "materialEdits": {"kind": "hotel_bill", **fields}},
        )

    assert patch(2, checkIn="2026-11-10").status_code == 200
    invalid = patch(3, checkOut="2026-11-09")
    assert invalid.status_code == 422
    assert invalid.json()["error"]["message"] == "离店日期不能早于入住日期"
    assert patch(3, checkOut="2026-11-10").status_code == 200
    cleared = patch(4, checkOut=None)
    assert cleared.status_code == 200
    assert cleared.json()["data"]["file"]["materialEdits"] == {
        "kind": "hotel_bill", "checkIn": "2026-11-10", "checkOut": None,
    }


def test_hotel_readback_keeps_manual_date_when_later_ocr_conflicts(client_factory) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(
        client, csrf, draft_id, revision=1, role="ATTACHMENT_ONLY", attachment_kind="hotel_bill"
    )
    file_id = uploaded.json()["data"]["file"]["id"]
    marker = {
        "hotelBillDetails": {"checkIn": "2026-11-08", "checkOut": "2026-11-10", "total": "100.00"},
        "_materialEdits": {"kind": "hotel_bill", "checkIn": "2026-11-12"},
    }
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        file.ocr_status = "COMPLETE"
        file.ocr_result_json = json.dumps(marker)
        database.commit()

    files = client.get(f"/api/reimbursements/drafts/{draft_id}/files").json()["data"]["items"]
    assert files[0]["hotelBillDetails"] == {**marker["hotelBillDetails"], "checkOut": None}
    assert files[0]["materialEdits"] == marker["_materialEdits"]
    with client.app.state.database_session_factory() as database:
        assert json.loads(database.get(ReimbursementDraftFile, file_id).ocr_result_json) == marker


@pytest.mark.parametrize("recognized_start", [False, True])
def test_itinerary_date_edits_validate_merged_range_and_allow_one_date(
    client_factory, recognized_start,
):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(
        client, csrf, draft_id, revision=1, role="ATTACHMENT_ONLY", attachment_kind="itinerary"
    )
    file_id = uploaded.json()["data"]["file"]["id"]

    def patch(revision: int, **fields: str | None):
        return client.patch(
            f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
            headers={"X-CSRF-Token": csrf},
            json={"expectedRevision": revision, "materialEdits": {"kind": "itinerary", **fields}},
        )

    revision = 2
    if recognized_start:
        with client.app.state.database_session_factory() as database:
            file = database.get(ReimbursementDraftFile, file_id)
            file.ocr_status = "COMPLETE"
            file.ocr_result_json = json.dumps({
                "kind": "itinerary", "status": "recognized", "fileId": file_id,
                "summary": {"startDate": "2026-11-10"},
            })
            database.commit()
    else:
        assert patch(revision, startDate="2026-11-10").status_code == 200
        revision += 1

    invalid = patch(revision, endDate="2026-11-09")
    assert invalid.status_code == 422
    assert invalid.json()["error"]["message"] == "结束日期不能早于开始日期"
    same_day = patch(revision, endDate="2026-11-10")
    assert same_day.status_code == 200, same_day.text
    end_only = patch(revision + 1, startDate=None, endDate="2026-11-09")
    assert end_only.status_code == 200, end_only.text
    assert end_only.json()["data"]["file"]["materialEdits"] == {
        "kind": "itinerary", "startDate": None, "endDate": "2026-11-09",
    }


@pytest.mark.parametrize(
    ("manual_field", "manual_date", "hidden_field", "effective_dates"),
    [
        ("startDate", "2026-11-20", "endDate", ("2026-11-20", None)),
        ("endDate", "2026-11-12", "startDate", (None, "2026-11-12")),
        ("endDate", "2026-11-14", None, ("2026-11-13", "2026-11-14")),
    ],
)
def test_itinerary_rerecognition_preserves_manual_date_and_raw_evidence(
    client_factory, manual_field, manual_date, hidden_field, effective_dates,
):
    observations = {"*": [OcrLine("出行行程单", 1)]}
    client = client_factory(
        auth_mock_enabled=True, ocr_enabled=True, ocr_fake_enabled=True,
        ocr_engine=FakeOcrEngine(observations),
    )
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(
        client, csrf, draft_id, revision=1, role="ATTACHMENT_ONLY", attachment_kind="itinerary",
    )
    file_id = uploaded.json()["data"]["file"]["id"]
    endpoint = f"/api/reimbursements/drafts/{draft_id}/files/{file_id}"
    headers = {"X-CSRF-Token": csrf}
    initial = client.post(endpoint + "/ocr", headers=headers, json={"expectedRevision": 2})
    assert initial.status_code == 200, initial.text
    initial_revision = initial.json()["data"]["revision"]
    edits = {"kind": "itinerary", manual_field: manual_date}
    edited = client.patch(
        endpoint, headers=headers,
        json={"expectedRevision": initial_revision, "materialEdits": edits},
    )
    assert edited.status_code == 200, edited.text
    observations["*"] = [OcrLine(value, 1) for value in (
        "出行行程单", "行程起止日期：2026-11-13 至 2026-11-14", "总金额：35.00元",
        "序号  上车时间  起点  终点  金额",
        "1  2026-11-13 09:10  合成甲场  合成乙场  15.00",
        "2  2026-11-14 11:20  合成乙场  合成丙场  20.00",
    )]
    refreshed = client.post(
        endpoint + "/ocr", headers=headers,
        json={"expectedRevision": edited.json()["data"]["revision"], "tripYear": 2026},
    )
    assert refreshed.status_code == 200, refreshed.text
    returned = refreshed.json()["data"]["file"]
    listed = client.get(f"/api/reimbursements/drafts/{draft_id}/files").json()["data"]["items"][0]
    for file in (returned, listed):
        assert file["materialEdits"] == edits
        assert file["ocrStatus"] == "COMPLETE"
        if hidden_field:
            assert file["ocrResult"]["summary"][hidden_field] is None
        combined = {**file["ocrResult"]["summary"], **file["materialEdits"]}
        assert (combined["startDate"], combined["endDate"]) == effective_dates
        assert [trip["date"] for trip in file["ocrResult"]["trips"]] == ["2026-11-13", "2026-11-14"]
    with client.app.state.database_session_factory() as database:
        raw = json.loads(database.get(ReimbursementDraftFile, file_id).ocr_result_json)
        assert raw["summary"]["startDate"] == "2026-11-13"
        assert raw["summary"]["endDate"] == "2026-11-14"


@pytest.mark.parametrize(
    "legacy_warning",
    ["ITINERARY_CURRENCY_UNKNOWN", "ITINERARY_CURRENCY_CONFLICT", "ITINERARY_AMOUNT_NEEDS_REVIEW"],
)
def test_itinerary_readback_keeps_legacy_unverified_amount_out_of_matching(
    client_factory, legacy_warning,
):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(
        client, csrf, draft_id, revision=1, role="ATTACHMENT_ONLY", attachment_kind="itinerary"
    )
    file_id = uploaded.json()["data"]["file"]["id"]
    marker = {
        "kind": "itinerary", "status": "recognized", "complete": False,
        "pageCount": 1, "processedPageCount": 1, "warnings": [legacy_warning],
        "summary": {"currency": None, "amount": "20.00", "startDate": "2026-11-10"},
    }
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        file.ocr_status = "COMPLETE"
        file.ocr_result_json = json.dumps(marker)
        database.commit()

    found = client.get(f"/api/reimbursements/drafts/{draft_id}/files").json()["data"]["items"][0]
    assert found["ocrResult"]["summary"] == {**marker["summary"], "currency": "CNY"}
    assert found["ocrResult"]["complete"] is False
    assert found["ocrResult"]["warnings"] == ["ITINERARY_AMOUNT_NEEDS_REVIEW"]
    with client.app.state.database_session_factory() as database:
        assert json.loads(database.get(ReimbursementDraftFile, file_id).ocr_result_json) == marker


@pytest.mark.parametrize("version", [1, 2])
def test_itinerary_readback_requires_current_evidence_for_automatic_matching(
    client_factory, version,
):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(
        client, csrf, draft_id, revision=1, role="ATTACHMENT_ONLY", attachment_kind="itinerary"
    )
    file_id = uploaded.json()["data"]["file"]["id"]
    marker = {
        "kind": "itinerary", "version": version, "status": "recognized", "complete": True,
        "pageCount": 1, "processedPageCount": 1, "warnings": [],
        "summary": {"currency": "CNY", "amount": "12.30", "startDate": "2026-11-10"},
        "trips": [{"page": 1, "row": 1, "amount": "12.30"}],
    }
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        file.ocr_status = "COMPLETE"
        file.ocr_result_json = json.dumps(marker)
        database.commit()

    result = client.get(f"/api/reimbursements/drafts/{draft_id}/files").json()["data"]["items"][0]
    assert result["ocrResult"]["complete"] is (version == 2)
    assert result["ocrResult"]["warnings"] == (
        [] if version == 2 else ["ITINERARY_AMOUNT_NEEDS_REVIEW"]
    )
    assert result["ocrResult"]["summary"] == marker["summary"]
    assert result["ocrResult"]["trips"] == marker["trips"]
    assert result["attachmentKind"] == "itinerary"
    with client.app.state.database_session_factory() as database:
        assert json.loads(database.get(ReimbursementDraftFile, file_id).ocr_result_json) == marker


def test_delete_file_atomically_clears_linked_item_and_ocr_disposition(
    client_factory,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    first = upload_file(client, csrf, draft_id, revision=1)
    second = upload_file(client, csrf, draft_id, revision=2, name="second.png")
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text
    linked_file_id = first.json()["data"]["file"]["id"]
    dismissed_file_id = second.json()["data"]["file"]["id"]
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft is not None
        input_data = material_draft_input()
        input_data["items"][0]["sourceFileId"] = linked_file_id
        input_data["dismissedOcrFileIds"] = [dismissed_file_id]
        draft.input_json = json.dumps(
            input_data,
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        )
        database.commit()

    deleted_linked = client.delete(
        f"/api/reimbursements/drafts/{draft_id}/files/{linked_file_id}",
        params={"expectedRevision": 3},
        headers={"X-CSRF-Token": csrf},
    )
    assert deleted_linked.status_code == 200, deleted_linked.text
    after_linked = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    assert after_linked["input"]["items"] == []
    assert after_linked["input"]["dismissedOcrFileIds"] == [dismissed_file_id]
    assert after_linked["totals"]["expenseTotal"] == "0.00"
    assert after_linked["totals"]["totalAmount"] == "200.00"

    deleted_dismissed = client.delete(
        f"/api/reimbursements/drafts/{draft_id}/files/{dismissed_file_id}",
        params={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf},
    )
    assert deleted_dismissed.status_code == 200, deleted_dismissed.text
    after_dismissed = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    assert after_dismissed["input"]["dismissedOcrFileIds"] == []


def test_delete_releases_sync_session_before_physical_cleanup(
    client_factory,
    monkeypatch,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(client, csrf, draft_id, revision=1)
    file_id = uploaded.json()["data"]["file"]["id"]
    database = client.app.state.database_session_factory()

    def database_override():
        yield database

    async def stop_before_cleanup(**kwargs):
        assert not database.in_transaction()
        return kwargs["deletion"].revision

    client.app.dependency_overrides[get_db] = database_override
    monkeypatch.setattr(
        reimbursement_files,
        "complete_draft_file_delete",
        stop_before_cleanup,
    )
    try:
        response = client.delete(
            f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
            params={"expectedRevision": 2},
            headers={"X-CSRF-Token": csrf},
        )
    finally:
        client.app.dependency_overrides.pop(get_db, None)
        database.close()

    assert response.status_code == 200, response.text
    assert response.json()["data"]["revision"] == 3


def test_interrupted_delete_remains_visible_and_is_safely_resumable(
    client_factory,
    monkeypatch,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(client, csrf, draft_id, revision=1)
    file_id = uploaded.json()["data"]["file"]["id"]
    staging = client.app.state.reimbursement_staging
    original_delete = staging.delete

    def fail_delete(*_args, **_kwargs):
        raise StagingLayoutError("simulated local delete failure")

    monkeypatch.setattr(staging, "delete", fail_delete)
    failed = client.delete(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
        params={"expectedRevision": 2},
        headers={"X-CSRF-Token": csrf},
    )
    assert failed.status_code == 500
    assert failed.json()["error"]["code"] == "REIMBURSEMENT_STORAGE_ERROR"

    visible = client.get(f"/api/reimbursements/drafts/{draft_id}/files")
    assert visible.status_code == 200
    assert visible.json()["data"]["revision"] == 3
    assert visible.json()["data"]["items"][0]["status"] == "DELETING"

    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft is not None
        draft.expires_at = utc_now() - timedelta(seconds=1)
        database.commit()

    monkeypatch.setattr(staging, "delete", original_delete)
    resumed = client.delete(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
        params={"expectedRevision": 3},
        headers={"X-CSRF-Token": csrf},
    )
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["data"]["revision"] == 3
    assert client.app.state.reimbursement_quota.usage().reserved_bytes == 0


def test_material_deadline_allows_retry_without_replaying_a_saved_upload(
    client_factory, monkeypatch,
) -> None:
    from app.services.materials import material_deadline

    client = client_factory(auth_mock_enabled=True, ocr_enabled=True, ocr_engine=FakeOcrEngine({}))
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    path = f"/api/reimbursements/drafts/{draft_id}/files"

    async def slow(*args, **kwargs):
        await asyncio.sleep(1)
        raise AssertionError("request outlived the material deadline")

    with monkeypatch.context() as patch:
        patch.setattr(material_deadline, "PROCESSING_SECONDS", 0.1)
        patch.setattr(client.app.state.file_validation_runner, "run", slow)
        rejected = upload_file(client, csrf, draft_id, revision=1)
    assert rejected.status_code == 504
    assert rejected.json()["error"]["code"] == "UPLOAD_PROCESSING_TIMEOUT"
    assert client.app.state.reimbursement_quota.usage().reserved_bytes == 0

    uploaded = upload_file(client, csrf, draft_id, revision=1).json()["data"]
    file_id = uploaded["file"]["id"]
    with monkeypatch.context() as patch:
        patch.setattr(material_deadline, "PROCESSING_SECONDS", 0.1)
        patch.setattr(client.app.state.ocr_service, "recognize_file", slow)
        response = client.post(
            f"{path}/{file_id}/ocr", headers={"X-CSRF-Token": csrf},
            json={"expectedRevision": uploaded["revision"]},
        )
    assert response.status_code == 200
    saved = client.get(path).json()["data"]["items"]
    assert len(saved) == 1
    assert saved[0]["id"] == file_id
    assert saved[0]["ocrStatus"] == "FAILED"
    assert saved[0]["ocrResult"]["error"]["code"] == "OCR_TIMEOUT"


def test_ocr_result_is_persisted_and_recovered_after_restart(client_factory) -> None:
    engine = FakeOcrEngine(
        {
            "*": [
                OcrLine("铁路电子客票 G123", 0.98),
                OcrLine("乘车日期 2026年6月30日", 0.97),
                OcrLine("北京南-合肥南", 0.96),
                OcrLine("票价 ￥454.00", 0.99),
            ]
        }
    )
    client = client_factory(auth_mock_enabled=True, ocr_enabled=True, ocr_engine=engine)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(client, csrf, draft_id, revision=1)
    file_id = uploaded.json()["data"]["file"]["id"]

    response = client.post(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}/ocr",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 2, "tripYear": 2026},
    )

    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["revision"] == 3
    assert data["file"]["ocrStatus"] == "COMPLETE"
    assert data["file"]["ocrResult"]["amount"] == "454.00"
    assert "operationId" not in response.text

    restarted = client_factory(auth_mock_enabled=True, ocr_enabled=True, ocr_engine=engine)
    mock_login(restarted)
    listed = restarted.get(f"/api/reimbursements/drafts/{draft_id}/files")
    assert listed.status_code == 200
    recovered = listed.json()["data"]["items"][0]
    assert recovered["ocrStatus"] == "COMPLETE"
    assert recovered["ocrResult"] == data["file"]["ocrResult"]


def _delegated_file_context(client, headers, monkeypatch, grant):
    delegate_draft = insert_draft(
        client,
        owner_user_id="travel-employee",
        operator_user_id="mock-user",
        department_id="200",
        department_name="报销部门",
    )
    admin_path = "/api/admin/reimbursement-delegation"
    previous = client.get(admin_path).json()["data"]["revision"]
    policy = client.put(
        admin_path,
        headers=headers,
        json={
            "expectedRevision": previous,
            "departmentIds": ["100"] if grant == "department" else [],
            "employeeUserIds": ["mock-user"] if grant == "employee" else [],
        },
    )
    assert policy.status_code == 200, policy.text

    async def employee(user_id, *, fresh=False):
        if grant == "department" and user_id == "mock-user":
            return DingTalkIdentity(
                user_id,
                "mock-union-id:mock-user",
                "经办人",
                (DepartmentIdentity("100", "测试部门"),),
            )
        assert user_id == "travel-employee"
        return DingTalkIdentity(
            user_id, "beneficiary-union", "报销员工", (DepartmentIdentity("200", "报销部门"),)
        )

    monkeypatch.setattr(client.app.state.dingtalk_service, "get_employee_identity", employee)
    context = client.post(
        "/api/me/reimbursement-context", json={"userId": "travel-employee"}, headers=headers
    ).json()["data"]["reimbursementContext"]

    def revoke():
        revoked = client.put(
            admin_path,
            headers=headers,
            json={
                "expectedRevision": policy.json()["data"]["revision"],
                "departmentIds": [],
                "employeeUserIds": [],
            },
        )
        assert revoked.status_code == 200, revoked.text

    return delegate_draft, context, revoke


@pytest.mark.parametrize("access_end", ["logout", "expiry", "employee", "department"])
@pytest.mark.parametrize("with_previous_result", [False, True])
def test_ocr_completion_requires_the_original_live_session(
    client_factory, monkeypatch, access_end, with_previous_result,
):
    engine = FakeOcrEngine({"*": [OcrLine(value, 0.99) for value in (
        "铁路电子客票 G123", "2026年6月30日", "北京南-合肥南", "票价 ￥454.00",
    )]})
    client = client_factory(
        auth_mock_enabled=True, admin_user_ids="mock-user", ocr_enabled=True, ocr_engine=engine,
    )
    csrf = str(mock_login(client)["csrfToken"])
    headers = {"X-CSRF-Token": csrf}
    delegated = access_end in {"employee", "department"}
    context = None
    if delegated:
        draft_id, context, revoke = _delegated_file_context(
            client, headers, monkeypatch, access_end,
        )
        headers = {**headers, "X-Reimbursement-Context": context}
    else:
        draft_id = insert_draft(client)
    uploaded = upload_file(client, csrf, draft_id, revision=1, reimbursement_context=context)
    upload = uploaded.json()["data"]
    file_id = upload["file"]["id"]
    url = f"/api/reimbursements/drafts/{draft_id}/files/{file_id}/ocr"
    revision = upload["revision"]
    previous = None
    if with_previous_result:
        first = client.post(
            url, headers=headers, json={"expectedRevision": revision, "tripYear": 2026},
        )
        assert first.status_code == 200, first.text
        data = first.json()["data"]
        assert data["file"]["ocrStatus"] == "COMPLETE"
        assert data["file"]["ocrResult"]["amount"] == "454.00"
        revision = data["revision"]
        with client.app.state.database_session_factory() as database:
            previous = database.get(ReimbursementDraftFile, file_id).ocr_result_json
    service = client.app.state.ocr_service
    recognize = service.recognize_file
    started, finish = Event(), Event()

    async def paused_recognition(*args, **kwargs):
        started.set()
        assert await asyncio.to_thread(finish.wait, 10)
        return await recognize(*args, **kwargs)

    monkeypatch.setattr(service, "recognize_file", paused_recognition)
    with ThreadPoolExecutor(max_workers=1) as executor:
        identification = executor.submit(
            client.post, url, headers=headers,
            json={"expectedRevision": revision, "tripYear": 2026},
        )
        try:
            assert started.wait(5)
            if delegated:
                revoke()
            elif access_end == "logout":
                assert client.post("/api/auth/logout", headers=headers).status_code == 200
            else:
                with client.app.state.database_session_factory() as database:
                    database.execute(update(UserSession).values(expires_at=utc_now()))
                    database.commit()
        finally:
            finish.set()
        response = identification.result(timeout=15)

    if delegated:
        assert response.status_code == 403, response.text
        assert response.json()["error"]["code"] == "REIMBURSEMENT_DELEGATION_FORBIDDEN"
    else:
        assert response.status_code == 401, response.text
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        if with_previous_result:
            assert file.ocr_status == "COMPLETE"
            assert file.ocr_result_json == previous
        else:
            assert file.ocr_status == "FAILED"
            evidence = json.loads(file.ocr_result_json)
            assert evidence["error"]["code"] == "OCR_CANCELLED"
            assert evidence.get("amount") is None


@pytest.mark.parametrize("auto_classify", [False, True])
@pytest.mark.parametrize("damage", ["symlink", "missing", "hash_mismatch"])
def test_ocr_original_failure_is_actionable_and_persisted_without_content_or_path_leak(
    client_factory,
    tmp_path: Path,
    auto_classify: bool,
    damage: str,
) -> None:
    client = client_factory(
        auth_mock_enabled=True, admin_user_ids="mock-user",
        ocr_enabled=True, ocr_engine=FakeOcrEngine({"*": [
            OcrLine("铁路电子客票 G123", 1), OcrLine("乘车日期 2026年6月30日", 1),
            OcrLine("票价 ￥454.00", 1),
        ]}),
    )
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(
        client, csrf, draft_id, revision=1,
        role="ATTACHMENT_ONLY" if auto_classify else "EXPENSE_SOURCE",
        auto_classify=auto_classify,
    )
    file_id = uploaded.json()["data"]["file"]["id"]
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        assert file is not None
        storage_path = client.app.state.reimbursement_staging.root / file.storage_key
        draft = database.get(ReimbursementDraft, draft_id)
        if not auto_classify:
            form = material_draft_input()
            form["items"][0]["sourceFileId"] = file_id
            draft.input_json = json.dumps(form)
            database.commit()
        before = draft.input_json
    original = storage_path.read_bytes()
    if damage == "hash_mismatch":
        storage_path.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))
    else:
        storage_path.unlink()
        if damage == "symlink":
            secret = tmp_path / "do-not-read.txt"
            secret.write_text("VERY-SECRET-RECEIPT-CONTENT")
            storage_path.symlink_to(secret)

    response = client.post(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}/ocr",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 2},
    )

    assert response.status_code == 200, response.text
    file_data = response.json()["data"]["file"]
    assert file_data["ocrStatus"] == "FAILED"
    result_key = "materialClassification" if auto_classify else "ocrResult"
    error = file_data[result_key]["error"]
    assert error["code"] == "REIMBURSEMENT_DRAFT_FILE_CHANGED"
    assert ("先删除" if damage == "missing" else "联系管理员") in error["message"]
    assert "手工填写" not in error["message"]
    assert ("删除" in error["message"]) == (damage == "missing")
    assert error["requestId"] == response.headers["X-Request-ID"]
    if auto_classify:
        assert file_data["ocrResult"] is None
    events = client.post(
        "/api/admin/diagnostics/request-logs/search",
        headers={"X-CSRF-Token": csrf},
        json={"requestId": response.headers["X-Request-ID"]},
    )
    assert events.status_code == 200
    latest = events.json()["data"]["latest"]
    assert latest["status"] == 200
    assert latest["errorCode"] == "REIMBURSEMENT_DRAFT_FILE_CHANGED"
    stage, = latest["ocrStages"]
    assert stage == {
        "stage": "read_file", "outcome": "failed", "durationMs": stage["durationMs"],
    }
    assert stage["durationMs"] >= 0
    assert "VERY-SECRET" not in events.text
    assert str(storage_path) not in events.text
    listed = client.get(f"/api/reimbursements/drafts/{draft_id}/files").json()["data"]["items"]
    assert listed[0][result_key]["error"] == error
    assert "VERY-SECRET" not in response.text
    assert str(client.app.state.reimbursement_staging.root) not in response.text
    assert not list((client.app.state.settings.temp_dir / ".spool").glob("ocr-*"))
    assert client.app.state.reimbursement_quota.usage().reserved_bytes == len(original)
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementDraft, draft_id).input_json == before
    assert listed[0]["status"] == "ACTIVE" and listed[0]["ocrStatus"] == "FAILED"

    if damage == "symlink":
        assert storage_path.is_symlink()
        return
    url = f"/api/reimbursements/drafts/{draft_id}/files/{file_id}"
    headers = {"X-CSRF-Token": csrf}
    if damage == "missing":
        assert client.delete(url, headers=headers, params={"expectedRevision": 3}).is_success
        assert client.app.state.reimbursement_quota.usage().reserved_bytes == 0
        assert upload_file(client, csrf, draft_id, revision=4, content=original).is_success
    else:
        storage_path.write_bytes(original)
        stale = client.post(f"{url}/ocr", headers=headers, json={"expectedRevision": 2})
        assert stale.status_code == 409
        retry = client.post(f"{url}/ocr", headers=headers, json={"expectedRevision": 3})
        assert retry.status_code == 200, retry.text
        assert retry.json()["data"]["file"]["ocrStatus"] == "COMPLETE"
        with client.app.state.database_session_factory() as database:
            after = database.get(ReimbursementDraft, draft_id).input_json
            assert ReimbursementDraftInput.model_validate_json(after) == (
                ReimbursementDraftInput.model_validate_json(before)
            )


def test_legacy_subsidy_needs_approval_before_excel_preview_and_recalculates_after_linking(
    client_factory,
    monkeypatch,
) -> None:
    from app.core.security import token_hash
    from app.services.excel_preview_tickets import issue_excel_preview_ticket
    from app.services.reimbursement import reimbursement_drafts
    from tests.reimbursement.test_reimbursement_drafts import (
        FakeTravelWorkflow,
        _catalog_with_travel,
        _selection,
    )

    catalog = _catalog_with_travel()
    catalog.config_version = 1

    async def fresh_catalog(*args, **kwargs):
        return catalog

    monkeypatch.setattr(reimbursement_files_api, "load_fresh_submission_catalog", fresh_catalog)
    monkeypatch.setattr(
        reimbursement_preview, "require_submission_ready_catalog", lambda _: catalog,
    )
    monkeypatch.setattr(reimbursement_drafts, "load_fresh_submission_catalog", fresh_catalog)
    monkeypatch.setattr(reimbursement_drafts, "require_submission_ready_catalog", lambda _: catalog)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    draft_id = insert_draft(client, legacy_subsidy=True)
    base = f"/api/reimbursements/drafts/{draft_id}"
    revision = {"expectedRevision": 1}
    settings = client.app.state.settings
    # A native ticket from the old version must not bypass the download check.
    credential = issue_excel_preview_ticket(
        draft_id=draft_id, expected_revision=1,
        session_id_hash=token_hash(
            client.cookies[settings.session_cookie_name], settings.session_secret,
        ),
        secret=settings.session_secret,
    )
    for blocked in (
        client.post(f"{base}/excel-preview-ticket", headers=headers, json=revision),
        client.get(f"{base}/excel-preview", params=revision),
        client.get(
            f"{base}/excel-preview/native", headers={"X-Reimbursement-Download-Token": credential},
        ),
        client.post(f"{base}/excel-preview", headers=headers, json=revision),
        client.post(f"{base}/attachment-preview/excel", headers=headers, json=revision),
        client.post(f"{base}/review", headers=headers, json=revision),
    ):
        assert blocked.status_code == 409, blocked.request.url.path
        assert blocked.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"
        assert "审批" in blocked.json()["error"]["message"]

    client.app.state.dingtalk_workflow = FakeTravelWorkflow()
    linked = client.put(
        f"{base}/related-approvals", headers=headers,
        json={**revision, "selections": [_selection()]},
    )
    assert linked.status_code == 200, linked.text
    linked_data = linked.json()["data"]
    assert linked_data["input"]["editingState"]["legacySubsidyReviewRequired"] is True
    assert linked_data["totals"]["subsidyTotal"] == "0.00"
    blocked = client.post(
        f"{base}/excel-preview",
        headers=headers,
        json={"expectedRevision": linked_data["revision"]},
    )
    assert blocked.status_code == 409
    assert "核对旧稿补助" in blocked.json()["error"]["message"]
    checked = linked_data["input"]
    checked["trips"] = [dict(checked["trip"], relatedApprovalId="travel-1")]
    checked["trip"] = None
    checked.pop("editingState")
    saved = client.put(base, headers=headers, json={
        "expectedRevision": linked_data["revision"], "input": checked,
    })
    assert saved.status_code == 200, saved.text
    response = client.post(
        f"{base}/excel-preview",
        headers=headers,
        json={"expectedRevision": saved.json()["data"]["revision"]},
    )

    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    workbook = load_workbook(io.BytesIO(response.content), data_only=True)
    try:
        worksheet = workbook.active
        assert str(worksheet[EXCEL_TEMPLATE.total_amount_cell].value) == "244.89"
        assert worksheet[EXCEL_TEMPLATE.project_cell].value == "示例项目"
    finally:
        workbook.close()
    with client.app.state.database_session_factory() as database:
        assert database.scalar(select(func.count()).select_from(ReimbursementSubmission)) == 0
        assert database.scalar(select(func.count()).select_from(ReimbursementUpload)) == 0


@pytest.mark.parametrize("configured", [False, True])
def test_excel_preview_recovers_stale_ocr_and_requires_explicit_disposition(
    client_factory,
    monkeypatch,
    synthetic_preview_catalog,
    configured,
) -> None:
    from tests.reimbursement.test_reimbursement_drafts import _catalog


    monkeypatch.setattr(
        reimbursement_preview, "require_submission_ready_catalog", lambda _: _catalog()
    )
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    if configured:
        assert client.get("/api/settings").status_code == 200
    draft_id = insert_draft(client, amount="44.89")
    uploaded = upload_file(client, csrf, draft_id, revision=1)
    assert uploaded.status_code == 201
    file_id = uploaded.json()["data"]["file"]["id"]
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        file.ocr_status = "RUNNING"
        file.ocr_result_json = json.dumps({
            "operationId": "interrupted-operation", "requestId": "fixture-ocr-before-restart",
            "categoryId": "local_transport", "transportType": "taxi",
        })
        file.updated_at = utc_now() - timedelta(
            seconds=client.app.state.settings.ocr_operation_timeout_seconds + 31
        )
        database.commit()

    path = f"/api/reimbursements/drafts/{draft_id}/excel-preview"
    direct = client.get(path, params={"expectedRevision": 2})
    assert direct.status_code == 409, direct.text
    ticket = client.post(
        f"{path}-ticket", headers={"X-CSRF-Token": csrf}, json={"expectedRevision": 2},
    )
    assert ticket.status_code == 200, ticket.text
    token = ticket.json()["data"]["downloadToken"]
    native = client.get(f"{path}/native", headers={"X-Reimbursement-Download-Token": token})
    assert native.status_code == 409, native.text
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        assert file.ocr_status == "RUNNING"
        assert json.loads(file.ocr_result_json)["operationId"] == "interrupted-operation"

    response = client.post(
        path,
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 2},
    )

    assert response.status_code == 409, response.text
    assert response.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        assert file.ocr_status == "FAILED"
        assert json.loads(file.ocr_result_json)["categoryId"] == "local_transport"
        assert json.loads(file.ocr_result_json)["error"] == {
            "code": "OCR_INTERRUPTED",
            "message": "材料识别因服务中断未完成，请重新识别或手动处理",
            "requestId": "fixture-ocr-before-restart",
        }
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft.revision == 2
        value = json.loads(draft.input_json)
        value["dismissedOcrFileIds"] = [file_id]
        draft.input_json = json.dumps(value)
        draft.revision += 1
        database.commit()
    corp_id = client.app.state.settings.dingtalk_corp_id
    diagnostics = client.app.state.request_diagnostics.search(
        corp_id, "fixture-admin", "fixture-ocr-before-restart", None,
    )
    assert diagnostics["latest"]["operation"] == "ocr_recovery"
    assert diagnostics["latest"]["errorCode"] == "OCR_INTERRUPTED"
    assert "status" not in diagnostics["latest"]
    resolved = client.post(
        f"/api/reimbursements/drafts/{draft_id}/excel-preview",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 3},
    )
    assert resolved.status_code == 200


@pytest.mark.parametrize("endpoint", ["excel-preview", "attachment-preview/excel"])
@pytest.mark.parametrize("change", ["expire_session", "replace_draft"])
def test_excel_preview_rechecks_authority_before_recovering_ocr(
    client_factory, monkeypatch, synthetic_preview_catalog, endpoint, change,
) -> None:
    from tests.reimbursement.test_reimbursement_drafts import _catalog

    monkeypatch.setattr(
        reimbursement_preview, "require_submission_ready_catalog", lambda _: _catalog(),
    )
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": str(mock_login(client)["csrfToken"])}
    draft_id = insert_draft(client)
    uploaded = upload_file(client, headers["X-CSRF-Token"], draft_id, revision=1)
    assert uploaded.status_code == 201
    file_id = uploaded.json()["data"]["file"]["id"]
    factory = client.app.state.database_session_factory
    engine = client.app.state.database_engine
    with factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        file.ocr_status = "RUNNING"
        marker = json.dumps({"operationId": "synthetic-interrupted-ocr"})
        file.ocr_result_json = marker
        file.updated_at = utc_now() - timedelta(
            seconds=client.app.state.settings.ocr_operation_timeout_seconds + 31
        )
        database.commit()

    checked_preview = reimbursement_files_api.verify_delegated_saved_approvals
    recovery_pending = False
    changed = False

    async def check_preview_then_arm(*args, **kwargs):
        nonlocal recovery_pending
        await checked_preview(*args, **kwargs)
        recovery_pending = True

    def change_authority_before_first_write(_connection, _cursor, statement, *_):
        nonlocal changed
        if changed or not recovery_pending or not (
            statement == "BEGIN IMMEDIATE"
            or statement.startswith("UPDATE reimbursement_draft_files ")
        ):
            return
        changed = True
        with factory() as other:
            if change == "expire_session":
                other.execute(update(UserSession).values(expires_at=utc_now()))
            else:
                draft = other.get(ReimbursementDraft, draft_id)
                draft.workspace_retired = True
                draft.revision += 1
            other.commit()

    monkeypatch.setattr(
        reimbursement_files_api, "verify_delegated_saved_approvals", check_preview_then_arm,
    )
    event.listen(engine, "before_cursor_execute", change_authority_before_first_write)
    try:
        response = client.post(
            f"/api/reimbursements/drafts/{draft_id}/{endpoint}",
            headers=headers, json={"expectedRevision": 2},
        )
    finally:
        event.remove(engine, "before_cursor_execute", change_authority_before_first_write)
    assert changed
    with factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        assert (file.ocr_status, file.ocr_result_json) == ("RUNNING", marker)
    expected = (401, "UNAUTHORIZED") if change == "expire_session" else (
        409, "REIMBURSEMENT_DRAFT_REVISION_CONFLICT",
    )
    assert (response.status_code, response.json()["error"]["code"]) == expected


@pytest.mark.parametrize("grant", ("employee", "department"))
def test_delegated_workspace_restores_its_files_and_native_ticket_rechecks_policy(
    client_factory,
    monkeypatch,
    grant,
    synthetic_preview_catalog,
) -> None:
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = str(mock_login(client)["csrfToken"])
    headers = {"X-CSRF-Token": csrf}
    personal_draft = insert_draft(client)
    employee_draft = insert_draft(
        client,
        owner_user_id="travel-employee",
        department_id="200",
        department_name="报销部门",
    )
    delegate_draft, context, revoke = _delegated_file_context(client, headers, monkeypatch, grant)
    context_headers = {**headers, "X-Reimbursement-Context": context}

    personal_upload = upload_file(client, csrf, personal_draft, revision=1, name="personal.png")
    delegated_bytes = named_image_bytes("delegated.png")
    delegated_upload = upload_file(
        client,
        csrf,
        delegate_draft,
        revision=1,
        name="delegated.png",
        content=delegated_bytes,
        reimbursement_context=context,
    )
    assert personal_upload.status_code == 201, personal_upload.text
    assert delegated_upload.status_code == 201, delegated_upload.text
    assert delegated_upload.json()["data"]["revision"] == 2

    def workspace_ids(request_headers):
        response = client.get("/api/reimbursements/workspace", headers=request_headers)
        assert response.status_code == 200, response.text
        return [item["id"] for item in response.json()["data"]["items"]]

    assert workspace_ids(context_headers) == [delegate_draft]
    assert workspace_ids(headers) == [personal_draft]
    assert (
        client.get(
            f"/api/reimbursements/drafts/{employee_draft}/files", headers=context_headers
        ).status_code
        == 404
    )
    assert client.get(f"/api/reimbursements/drafts/{delegate_draft}/files").status_code == 404
    assert workspace_ids(context_headers) == [delegate_draft]
    files = client.get(
        f"/api/reimbursements/drafts/{delegate_draft}/files",
        headers=context_headers,
    ).json()["data"]["items"]
    assert [item["name"] for item in files] == ["delegated.png"]
    source_url = f"/api/reimbursements/drafts/{delegate_draft}/files/{files[0]['id']}/content"
    original = client.get(source_url, headers=context_headers)
    assert original.status_code == 200
    assert original.content == delegated_bytes

    ticket = client.post(
        f"/api/reimbursements/drafts/{delegate_draft}/excel-preview-ticket",
        headers=context_headers,
        json={"expectedRevision": 2},
    )
    assert ticket.status_code == 200, ticket.text
    preview = ticket.json()["data"]
    download_headers = {"X-Reimbursement-Download-Token": preview["downloadToken"]}

    async def verify_approvals(_database, _workflow, *, actor, **_kwargs):
        assert actor.user_id == "travel-employee"
        assert actor.operator_user_id == "mock-user"

    async def render(**kwargs):
        assert kwargs["employee_name"] == "报销员工"
        assert kwargs["draft_id"] == delegate_draft
        return SimpleNamespace(filename="report.xlsx", content=b"synthetic workbook")

    monkeypatch.setattr(
        reimbursement_files_api, "verify_delegated_saved_approvals", verify_approvals
    )
    monkeypatch.setattr(reimbursement_files_api, "generate_draft_excel_preview", render)
    download = client.get(preview["downloadUrl"], headers=download_headers)
    assert download.status_code == 200, download.text
    assert download.content == b"synthetic workbook"

    revoke()
    assert client.get(source_url, headers=context_headers).status_code == 403
    native = TestClient(client.app)
    try:
        failed = native.get(preview["downloadUrl"], headers=download_headers)
    finally:
        native.close()
    assert failed.status_code == 403
    logged = client.post(
        "/api/admin/diagnostics/request-logs/search", headers=headers,
        json={"requestId": failed.headers["X-Request-ID"]},
    )
    assert logged.status_code == 200
    assert logged.json()["data"]["latest"]["errorCode"] == "REIMBURSEMENT_DELEGATION_FORBIDDEN"
    assert workspace_ids(headers) == [personal_draft]


def test_excel_preview_native_ticket_survives_external_download_without_session_cookie(
    client_factory,
    monkeypatch,
    synthetic_preview_catalog,
) -> None:
    from tests.reimbursement.test_reimbursement_drafts import _catalog


    monkeypatch.setattr(
        reimbursement_preview, "require_submission_ready_catalog", lambda _: _catalog()
    )
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client, amount="44.89")

    issued = client.post(
        f"/api/reimbursements/drafts/{draft_id}/excel-preview-ticket",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 1},
    )
    assert issued.status_code == 200, issued.text
    ticket = issued.json()["data"]

    client.cookies.clear()
    response = client.get(
        ticket["downloadUrl"],
        headers={"X-Reimbursement-Download-Token": ticket["downloadToken"]},
    )

    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    assert "attachment" in response.headers["content-disposition"]
    assert response.headers["cache-control"] == "no-store"


def test_excel_preview_native_ticket_rejects_tampering_without_session_cookie(
    client_factory,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    issued = client.post(
        f"/api/reimbursements/drafts/{draft_id}/excel-preview-ticket",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 1},
    )
    ticket = issued.json()["data"]
    token = ticket["downloadToken"]
    tampered = f"{token[:-1]}{'0' if token[-1] != '0' else '1'}"

    client.cookies.clear()
    response = client.get(
        ticket["downloadUrl"],
        headers={"X-Reimbursement-Download-Token": tampered},
    )

    assert response.status_code == 401
    assert response.json()["error"]["code"] == "EXCEL_PREVIEW_TICKET_INVALID"


def test_expired_excel_preview_ticket_explains_failure_to_its_issuing_session(client_factory):
    from app.core.security import token_hash
    from app.services.excel_preview_tickets import issue_excel_preview_ticket

    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = str(mock_login(client)["csrfToken"])
    settings = client.app.state.settings
    draft_id = insert_draft(client)
    session_cookie = client.cookies[settings.session_cookie_name]
    credential = issue_excel_preview_ticket(
        draft_id=draft_id, expected_revision=1,
        session_id_hash=token_hash(session_cookie, settings.session_secret),
        secret=settings.session_secret, now=datetime.now(UTC) - timedelta(seconds=61),
    )
    base = f"/api/reimbursements/drafts/{draft_id}/excel-preview"
    headers = {"X-Reimbursement-Download-Token": credential}
    original = client.get(f"{base}/native", headers=headers)
    assert original.status_code == 401
    assert original.json()["error"]["code"] == "EXCEL_PREVIEW_TICKET_INVALID"
    reference = original.json()["requestId"]
    recovered = client.get(f"{base}/native-failure", headers=headers)
    assert recovered.json()["data"] == {**original.json()["error"], "requestId": reference}
    lookup = client.post(
        "/api/admin/diagnostics/request-logs/search",
        headers={"X-CSRF-Token": csrf},
        json={"requestId": reference},
    )
    latest = lookup.json()["data"]["latest"]
    assert latest["status"] == 401 and latest["errorCode"] == "EXCEL_PREVIEW_TICKET_INVALID"
    assert credential not in lookup.text
    client.cookies.clear()
    assert client.get(f"{base}/native-failure", headers=headers).status_code == 401
    mock_login(client)
    assert client.get(f"{base}/native-failure", headers=headers).json()["data"] is None


@pytest.mark.parametrize("failure_stage", ["session", "generation"])
def test_native_excel_500_reuses_safe_error_and_original_reference(
    client_factory, monkeypatch, synthetic_preview_catalog, failure_stage,
):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    token = mock_login(client)["csrfToken"]
    draft_id = insert_draft(client)
    base = f"/api/reimbursements/drafts/{draft_id}/excel-preview"
    issued = client.post(f"{base}-ticket", headers={"X-CSRF-Token": token},
                         json={"expectedRevision": 1})
    assert issued.status_code == 200, issued.text
    download_token = issued.json()["data"]["downloadToken"]

    generation_calls = 0

    async def failed_generation(**kwargs):
        nonlocal generation_calls
        generation_calls += 1
        raise OSError("synthetic-private-filesystem-error")

    monkeypatch.setattr(reimbursement_files_api, "generate_draft_excel_preview", failed_generation)
    requests = TestClient(client.app, raise_server_exceptions=False)
    requests.cookies.update(dict(client.cookies))
    try:
        desktop = requests.post(base, headers={"X-CSRF-Token": token}, json={"expectedRevision": 1})
        if failure_stage == "session":
            get = Session.get
            fail_next_session = True

            def read_session(self, entity, *args, **kwargs):
                nonlocal fail_next_session
                if entity is UserSession and fail_next_session:
                    fail_next_session = False
                    raise OSError("synthetic-private-session-storage-error")
                return get(self, entity, *args, **kwargs)

            monkeypatch.setattr(Session, "get", read_session)

        headers = {"X-Reimbursement-Download-Token": download_token}
        requests.cookies.clear()
        native = requests.get(f"{base}/native", headers={
            **headers, "X-Request-ID": "synthetic-native-500",
        })
        assert desktop.status_code == native.status_code == 500
        assert desktop.json()["error"] == native.json()["error"] == {
            "code": "INTERNAL_ERROR", "message": "服务暂时不可用",
        }
        recovered = client.get(f"{base}/native-failure", headers=headers)
        assert recovered.json()["data"] == {
            **native.json()["error"], "requestId": "synthetic-native-500",
        }
        assert "synthetic-private" not in desktop.text + native.text + recovered.text
        assert generation_calls == (1 if failure_stage == "session" else 2)
        if failure_stage == "generation":
            lookup = client.post(
                "/api/admin/diagnostics/request-logs/search", headers={"X-CSRF-Token": token},
                json={"requestId": "synthetic-native-500"},
            )
            assert lookup.status_code == 200, lookup.text
            latest = lookup.json()["data"]["latest"]
            assert latest["status"] == 500
            assert latest["operation"].endswith("/excel-preview/native")
    finally:
        requests.close()


def test_excel_preview_releases_sync_session_before_generation(
    client_factory,
    monkeypatch,
    synthetic_preview_catalog,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    database = client.app.state.database_session_factory()

    def database_override():
        yield database

    async def stop_before_generation(**kwargs):
        assert not database.in_transaction()
        assert kwargs["employee_name"] == client.app.state.settings.auth_mock_user_name
        raise ApiError("BOUNDARY_REACHED", "boundary reached", 418)

    client.app.dependency_overrides[get_db] = database_override
    monkeypatch.setattr(
        reimbursement_files_api,
        "generate_draft_excel_preview",
        stop_before_generation,
    )
    try:
        response = client.post(
            f"/api/reimbursements/drafts/{draft_id}/excel-preview",
            headers={"X-CSRF-Token": csrf},
            json={"expectedRevision": 1},
        )
    finally:
        client.app.dependency_overrides.pop(get_db, None)
        database.close()

    assert response.status_code == 418, response.text
    assert response.json()["error"]["code"] == "BOUNDARY_REACHED"


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["initial", "retry", "itinerary", "claim"])
@pytest.mark.parametrize("draft_changed", [False, True])
async def test_cancelled_ocr_finishes_as_failed_and_releases_worker_copy(
    client_factory,
    monkeypatch,
    case,
    draft_changed,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = upload_file(client, csrf, draft_id, revision=1)
    file_id = uploaded.json()["data"]["file"]["id"]
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft is not None
        draft.status = "REVIEW_READY"
        file = database.get(ReimbursementDraftFile, file_id)
        if case == "itinerary":
            file.processing_role = "ATTACHMENT_ONLY"
            file.attachment_kind = "itinerary"
        if case == "retry":
            file.ocr_status = "COMPLETE"
            file.ocr_result_json = json.dumps({
                "categoryId": "local_transport", "transportType": "taxi",
                "status": "recognized", "amount": "660.00",
            })
        database.commit()
    started = asyncio.Event()

    release_claim = Event()
    if case == "claim":
        claim = reimbursement_files._claim_ocr
        loop = asyncio.get_running_loop()

        def pause_after_commit(**kwargs):
            operation = claim(**kwargs)
            loop.call_soon_threadsafe(started.set)
            assert release_claim.wait(5)
            return operation

        monkeypatch.setattr(reimbursement_files, "_claim_ocr", pause_after_commit)

    class BlockingOcrService:
        async def recognize_file(self, *_args, **_kwargs):
            started.set()
            await asyncio.Event().wait()

        recognize_itinerary_file = recognize_file

    task = asyncio.create_task(
        recognize_draft_file(
            actor=DraftActor(
                corp_id="corp-fixed",
                user_id="mock-user",
                department_id="100",
                department_name="测试部门",
            ),
            draft_id=draft_id,
            file_id=file_id,
            expected_revision=2,
            reference_year=2026,
            settings=client.app.state.settings,
            session_factory=client.app.state.database_session_factory,
            staging=client.app.state.reimbursement_staging,
            ocr_service=BlockingOcrService(),  # type: ignore[arg-type]
            request_id="fixture-ocr-cancelled",
        )
    )
    await asyncio.wait_for(started.wait(), timeout=5)
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        file = database.get(ReimbursementDraftFile, file_id)
        assert draft is not None and file is not None
        assert draft.revision == 3
        assert draft.status == "DRAFT"
        assert file.ocr_status == "RUNNING"
        assert json.loads(file.ocr_result_json)["requestId"] == "fixture-ocr-cancelled"
        if draft_changed:
            draft.revision += 1
            database.commit()
    task.cancel()
    release_claim.set()
    with pytest.raises(asyncio.CancelledError):
        await task

    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        file = database.get(ReimbursementDraftFile, file_id)
        assert draft is not None and draft.revision == (4 if draft_changed else 3)
        assert file is not None and file.ocr_status == "FAILED"
        result = json.loads(file.ocr_result_json)
        expected_error = "OCR_RESULT_CONFLICT" if draft_changed else "OCR_CANCELLED"
        assert result["error"]["code"] == expected_error
        assert result["error"]["requestId"] == "fixture-ocr-cancelled"
        if case == "itinerary":
            assert result["kind"] == "itinerary"
        elif case == "retry":
            assert result["categoryId"] == "local_transport"
            assert result["transportType"] == "taxi"
            assert result["status"] == "failed"
            assert result["amount"] is None
    assert not list((client.app.state.settings.temp_dir / ".spool").glob("ocr-*"))
