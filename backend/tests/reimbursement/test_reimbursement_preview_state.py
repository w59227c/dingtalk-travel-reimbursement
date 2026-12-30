import asyncio
import io
import json
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path
from threading import Event
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from openpyxl import load_workbook
from pypdf import PdfReader

from app.core.errors import ApiError
from app.excel.template_contract import EXCEL_TEMPLATE
from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementDraftRelatedApproval,
    ReimbursementSubmission,
    utc_now,
)
from app.models.session import UserSession
from app.models.setting import Setting
from app.schemas.reimbursements import ReimbursementDraftInput
from app.services.materials.reimbursement_evidence import validate_draft_file_references
from app.services.oa.oa_reimbursement_payload import parse_snapshot
from app.services.sessions import SessionIdentity
from tests.conftest import mock_login
from tests.helpers.oa import (
    PERSONAL_ACTOR,
    LocalWorkflowBoundary,
    oa_schemas,
    persist_ready_draft,
)


def ready_form(client):
    reimbursement, travel, travel_type = oa_schemas()
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    identifier, _ = persist_ready_draft(
        client, LocalWorkflowBoundary(reimbursement, travel), travel_type
    )
    return identifier, headers


def change_preview_state(client, identifier, state):
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, identifier)
        if state == "pending":
            draft.recovery_pending = True
        elif state in {"retired", "locked-history"}:
            draft.workspace_retired = True
        elif state == "expired-status":
            draft.status = "EXPIRED"
        elif state == "expired":
            draft.expires_at = utc_now() - timedelta(seconds=1)
        database.commit()


def test_attachment_previews_use_saved_revision_without_submitting(
    enabled_manual_worker_client, monkeypatch,
):
    from app.services import document_preview
    from tests.helpers.receipts import pdf_bytes

    rendered_workbook = pdf_bytes("Reimbursement preview")

    async def convert(command, **_kwargs):
        source = Path(command[-1])
        with_book = load_workbook(source, data_only=True)
        try:
            sheet = with_book.active
            assert sheet.max_row > 20
            assert sheet.sheet_properties.pageSetUpPr.fitToPage is True
            assert sheet.page_setup.fitToWidth == 1
            assert sheet.page_setup.fitToHeight == 0
            assert sheet.page_setup.orientation == "portrait"
            assert sheet.print_area.endswith("$B$1:$I$55")
        finally:
            with_book.close()
        source.with_suffix(".pdf").write_bytes(rendered_workbook)
        process = MagicMock()
        process.wait = AsyncMock(return_value=0)
        process.aclose = AsyncMock()
        return process

    client = enabled_manual_worker_client
    identifier, headers = ready_form(client)
    base = f"/api/reimbursements/drafts/{identifier}"
    with monkeypatch.context() as patch:
        patch.setattr(document_preview.anyio, "open_process", convert)
        for kind in ("excel", "bundle"):
            url = f"{base}/attachment-preview/{kind}"
            assert client.post(url, json={"expectedRevision": 4}).status_code == 403
            stale = client.post(url, headers=headers, json={"expectedRevision": 3})
            assert stale.status_code == 409
            assert stale.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_REVISION_CONFLICT"
            response = client.post(url, headers=headers, json={"expectedRevision": 4})
            assert response.status_code == 200, response.text
            assert response.headers["cache-control"] == "no-store, private"
            assert response.headers["content-type"] == "application/pdf"
            assert len(PdfReader(io.BytesIO(response.content)).pages) >= 1
            if kind == "excel":
                assert response.content == rendered_workbook
    original = client.post(f"{base}/excel-preview", headers=headers, json={"expectedRevision": 4})
    assert original.status_code == 200, original.text
    with_book = load_workbook(io.BytesIO(original.content), data_only=True)
    try:
        assert with_book.active.page_setup.fitToWidth is None
        assert with_book.active.page_setup.fitToHeight is None
    finally:
        with_book.close()
    with client.app.state.database_session_factory() as database:
        assert database.query(ReimbursementSubmission).count() == 0
        assert database.get(ReimbursementDraft, identifier).revision == 4
    submitted = client.post(
        f"/api/oa/reimbursements/{identifier}/submit",
        json={"expectedRevision": 4},
        headers={**headers, "Idempotency-Key": str(uuid4())},
    )
    assert submitted.status_code == 202, submitted.text


def test_workbook_build_keeps_the_pdf_slot_until_cancellation_finishes(
    enabled_manual_worker_client, monkeypatch,
):
    from app.services import document_preview, excel_generator
    from app.services.excel_generator import WorkbookResult
    from app.services.reimbursement import reimbursement_preview

    client = enabled_manual_worker_client
    identifier, _ = ready_form(client)

    async def verify_slot():
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release_workbook = Event()

        def build_workbook(**_kwargs):
            if not started.is_set():
                loop.call_soon_threadsafe(started.set)
                assert release_workbook.wait(timeout=5)
            return WorkbookResult(content=b"synthetic workbook", filename="synthetic.xlsx")

        build = MagicMock(side_effect=build_workbook)
        convert = AsyncMock(return_value=b"%PDF-synthetic")
        monkeypatch.setattr(excel_generator, "generate_expense_workbook", build)
        monkeypatch.setattr(reimbursement_preview, "render_workbook_pdf", convert)

        async def preview_excel():
            return await reimbursement_preview.generate_draft_excel_preview(
                actor=PERSONAL_ACTOR, employee_name="合成员工", draft_id=identifier,
                expected_revision=4, settings=client.app.state.settings,
                staging=client.app.state.reimbursement_staging,
                session_factory=client.app.state.database_session_factory, as_pdf=True,
            )

        preview_bundle = AsyncMock(return_value=b"%PDF-synthetic bundle")
        first = asyncio.create_task(preview_excel())
        try:
            await started.wait()
            with pytest.raises(ApiError, match="文档预览正在生成") as busy:
                await preview_excel()
            assert busy.value.status_code == 429
            assert build.call_count == 1

            first.cancel()
            await asyncio.sleep(0)
            assert not first.done()
            with pytest.raises(ApiError, match="文档预览正在生成") as busy:
                await document_preview.generate_document_preview(preview_bundle)
            assert busy.value.status_code == 429
            preview_bundle.assert_not_called()
        finally:
            release_workbook.set()
            await asyncio.gather(first, return_exceptions=True)
        assert first.cancelled()
        convert.assert_not_called()

        result = await preview_excel()
        assert result.content == b"%PDF-synthetic"
        assert build.call_count == 2
        convert.assert_awaited_once()

    asyncio.run(asyncio.wait_for(verify_slot(), timeout=5))


def test_cancelled_excel_preview_waits_for_ocr_recovery(
    enabled_manual_worker_client, monkeypatch,
):
    from app.services import excel_generator
    from app.services.reimbursement import reimbursement_preview

    client = enabled_manual_worker_client
    identifier, _ = ready_form(client)
    factory = client.app.state.database_session_factory
    with factory() as database:
        login = SessionIdentity.from_record(database.query(UserSession).one())

    async def verify_cleanup():
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        finish = Event()
        build = MagicMock()

        def recover(*_args, **_kwargs):
            loop.call_soon_threadsafe(started.set)
            assert finish.wait(timeout=5)

        monkeypatch.setattr(reimbursement_preview, "_recover_excel_preview_ocr", recover)
        monkeypatch.setattr(excel_generator, "generate_expense_workbook", build)
        preview = asyncio.create_task(reimbursement_preview.generate_draft_excel_preview(
            actor=PERSONAL_ACTOR, employee_name="合成员工", draft_id=identifier,
            expected_revision=4, settings=client.app.state.settings,
            staging=client.app.state.reimbursement_staging,
            session_factory=factory, as_pdf=True, ocr_recovery_session=login,
        ))
        try:
            await asyncio.wait_for(started.wait(), timeout=5)
            preview.cancel()
            await asyncio.sleep(0)
            assert not preview.done()
        finally:
            finish.set()
            await asyncio.gather(preview, return_exceptions=True)
        assert preview.cancelled()
        build.assert_not_called()

    asyncio.run(verify_cleanup())


@pytest.mark.parametrize("stage", ["print-copy", "converter-cleanup"])
async def test_cancelled_preview_keeps_print_workspace_until_cleanup(stage, tmp_path, monkeypatch):
    from app.services import document_preview

    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    copy_finished = asyncio.Event()
    cleanup_started = asyncio.Event()
    finish_copy = Event()
    finish_cleanup = asyncio.Event()

    def write_copy(_workbook, _path):
        if stage == "print-copy":
            loop.call_soon_threadsafe(started.set)
            assert finish_copy.wait(timeout=5)
            loop.call_soon_threadsafe(copy_finished.set)

    async def wait_for_converter():
        started.set()
        await asyncio.Future()

    async def close_converter():
        cleanup_started.set()
        await finish_cleanup.wait()

    converter = MagicMock(pid=12345, wait=wait_for_converter, aclose=close_converter)
    start_converter = AsyncMock(return_value=converter)
    kill = MagicMock()
    monkeypatch.setattr(document_preview, "_write_preview_workbook", write_copy)
    monkeypatch.setattr(document_preview.anyio, "open_process", start_converter)
    monkeypatch.setattr(document_preview.os, "killpg", kill)

    async def next_preview():
        return b"synthetic next preview"

    request = asyncio.create_task(document_preview.generate_document_preview(
        lambda: document_preview.render_workbook_pdf(b"synthetic workbook", tmp_path)
    ))
    try:
        await asyncio.wait_for(started.wait(), timeout=5)
        directory, = tmp_path.iterdir()
        request.cancel()
        if stage == "converter-cleanup":
            await asyncio.wait_for(cleanup_started.wait(), timeout=5)
            kill.assert_called_once_with(converter.pid, document_preview.signal.SIGKILL)
        request.cancel()
        await asyncio.sleep(0)
        with pytest.raises(ApiError) as busy:
            await document_preview.generate_document_preview(next_preview)
        assert busy.value.code == "DOCUMENT_PREVIEW_BUSY"
        assert directory.is_dir()
        assert not request.done()
    finally:
        finish_copy.set()
        finish_cleanup.set()
        await asyncio.gather(request, return_exceptions=True)
        if stage == "print-copy" and started.is_set():
            await asyncio.wait_for(copy_finished.wait(), timeout=5)

    assert request.cancelled()
    assert not list(tmp_path.iterdir())
    result = await document_preview.generate_document_preview(next_preview)
    assert result == b"synthetic next preview"
    if stage == "print-copy":
        start_converter.assert_not_called()


@pytest.mark.parametrize(
    ("kind", "stage"), [("bundle", "merge"), ("excel", "convert"), ("excel", "workbook")]
)
def test_closing_attachment_preview_releases_the_shared_slot(
    enabled_manual_worker_client, monkeypatch, kind, stage,
):
    from app.services import document_preview, excel_generator
    from app.services.excel_generator import WorkbookResult
    from app.services.reimbursement import reimbursement_preview

    client = enabled_manual_worker_client
    identifier, headers = ready_form(client)
    request = client.build_request(
        "POST", f"/api/reimbursements/drafts/{identifier}/attachment-preview/{kind}",
        headers=headers, json={"expectedRevision": 4},
    )

    async def verify_disconnect():
        started = asyncio.Event()
        released = asyncio.Event()
        disconnected = asyncio.Event()
        finish_workbook = Event()
        messages = []
        request_received = False

        async def blocked():
            started.set()
            await asyncio.Future()

        if stage == "workbook":
            loop = asyncio.get_running_loop()

            def run_workbook(**_kwargs):
                loop.call_soon_threadsafe(started.set)
                assert finish_workbook.wait(timeout=5)
                loop.call_soon_threadsafe(released.set)
                return WorkbookResult(content=b"synthetic workbook", filename="synthetic.xlsx")

            convert = AsyncMock()
            monkeypatch.setattr(excel_generator, "generate_expense_workbook", run_workbook)
            monkeypatch.setattr(reimbursement_preview, "render_workbook_pdf", convert)
        elif stage == "merge":
            async def run_worker(_function, *_args, **_kwargs):
                try:
                    await blocked()
                finally:
                    released.set()

            monkeypatch.setattr(client.app.state.bundle_preview_runner, "_run_sync", run_worker)
        else:
            process = MagicMock(pid=12345)
            process.wait = blocked
            process.aclose = AsyncMock(side_effect=released.set)
            monkeypatch.setattr(
                document_preview.anyio, "open_process", AsyncMock(return_value=process),
            )
            kill = MagicMock()
            monkeypatch.setattr(document_preview.os, "killpg", kill)

        async def receive():
            nonlocal request_received
            if not request_received:
                request_received = True
                return {"type": "http.request", "body": request.content}
            await started.wait()
            disconnected.set()
            return {"type": "http.disconnect"}

        async def send(message):
            messages.append(message)

        async def next_preview():
            return b"synthetic second preview"

        preview = client.app({
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.4"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": request.url.scheme,
            "path": request.url.path,
            "root_path": "",
            "query_string": b"",
            "headers": [(name.lower(), value) for name, value in request.headers.raw],
            "client": ("127.0.0.1", 12345),
            "server": (request.url.host, 80),
        }, receive, send)
        if stage == "workbook":
            task = asyncio.create_task(preview)
            try:
                await disconnected.wait()
                with pytest.raises(ApiError) as busy:
                    await document_preview.generate_document_preview(next_preview)
                assert busy.value.code == "DOCUMENT_PREVIEW_BUSY"
                assert not task.done()
            finally:
                finish_workbook.set()
                await task
            convert.assert_not_called()
        else:
            await preview
        assert released.is_set()
        assert messages[0]["status"] == 499
        if stage == "convert":
            kill.assert_called_once_with(process.pid, document_preview.signal.SIGKILL)

        result = await document_preview.generate_document_preview(next_preview)
        assert result == b"synthetic second preview"

    asyncio.run(asyncio.wait_for(verify_disconnect(), timeout=5))


@pytest.mark.parametrize(
    ("state", "error_code"),
    [
        ("editable", None),
        ("locked-history", None),
        ("pending", "REIMBURSEMENT_RECOVERY_PENDING"),
        ("retired", "REIMBURSEMENT_DRAFT_REPLACED"),
        ("expired", "REIMBURSEMENT_DRAFT_EXPIRED"),
        ("expired-status", "REIMBURSEMENT_DRAFT_EXPIRED"),
    ],
)
def test_all_excel_preview_paths_enforce_current_state(
    enabled_manual_worker_client, state, error_code
):
    client = enabled_manual_worker_client
    identifier, headers = ready_form(client)
    url = f"/api/reimbursements/drafts/{identifier}/excel-preview"
    assert client.post(url, json={"expectedRevision": 4}, headers=headers).status_code == 200
    if state == "locked-history":
        submitted = client.post(
            f"/api/oa/reimbursements/{identifier}/submit",
            json={"expectedRevision": 4},
            headers={**headers, "Idempotency-Key": str(uuid4())},
        )
        assert submitted.status_code == 202, submitted.text
    with client.app.state.database_session_factory() as database:
        revision = database.get(ReimbursementDraft, identifier).revision
    payload = {"expectedRevision": revision}
    issued_before = client.post(f"{url}-ticket", json=payload, headers=headers)
    assert issued_before.status_code == 200, issued_before.text
    change_preview_state(client, identifier, state)
    desktop = client.post(url, json=payload, headers=headers)
    opened = client.get(url, params=payload)
    issued_after = client.post(f"{url}-ticket", json=payload, headers=headers)
    ticket = issued_before.json()["data"]
    client.cookies.clear()
    native = client.get(
        ticket["downloadUrl"],
        headers={"X-Reimbursement-Download-Token": ticket["downloadToken"]},
    )
    for response in (desktop, opened, issued_after, native):
        assert response.status_code == (409 if error_code else 200), response.text
        if error_code:
            assert response.json()["error"]["code"] == error_code


@pytest.mark.parametrize("missing", [False, True])
def test_editable_excel_and_review_check_saved_originals(
    enabled_manual_worker_client, missing,
):
    client = enabled_manual_worker_client
    identifier, headers = ready_form(client)
    base = f"/api/reimbursements/drafts/{identifier}"
    payload = {"expectedRevision": 4}
    issued = client.post(f"{base}/excel-preview-ticket", headers=headers, json=payload)
    assert issued.status_code == 200, issued.text
    ticket = issued.json()["data"]
    with client.app.state.database_session_factory() as database:
        file = database.query(ReimbursementDraftFile).filter_by(draft_id=identifier).first()
        path = client.app.state.reimbursement_staging.root / file.storage_key
    original = path.read_bytes()
    if missing:
        path.unlink()
    else:
        path.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))

    for response in (
        client.get(f"{base}/excel-preview", params=payload),
        client.post(f"{base}/excel-preview", headers=headers, json=payload),
        client.post(f"{base}/excel-preview-ticket", headers=headers, json=payload),
        client.get(ticket["downloadUrl"], headers={
            "X-Reimbursement-Download-Token": ticket["downloadToken"],
        }),
        client.post(f"{base}/attachment-preview/excel", headers=headers, json=payload),
        client.post(f"{base}/review", headers=headers, json=payload),
    ):
        assert response.status_code == 409, response.request.url.path
        assert response.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_FILE_CHANGED"
    assert client.get(base).json()["data"]["revision"] == 4
    path.write_bytes(original)
    reviewed = client.post(f"{base}/review", headers=headers, json=payload)
    assert reviewed.status_code == 200, reviewed.text
    assert reviewed.json()["data"]["status"] == "REVIEW_READY"


@pytest.mark.parametrize("action", ["excel-preview", "excel-preview-ticket", "review"])
def test_file_checks_allow_concurrent_writes_and_reject_new_metadata(
    enabled_manual_worker_client, monkeypatch, action,
):
    client = enabled_manual_worker_client
    identifier, headers = ready_form(client)
    staging = client.app.state.reimbursement_staging
    read = staging.open_verified
    changed = False

    @contextmanager
    def check_then_change(key, **kwargs):
        nonlocal changed
        with read(key, **kwargs) as stream:
            yield stream
        if not changed:
            with client.app.state.database_session_factory() as writer:
                writer.connection().exec_driver_sql("BEGIN IMMEDIATE")
                file = writer.query(ReimbursementDraftFile).filter_by(storage_key=key).one()
                file.sha256 = "b" * 64
                writer.commit()
            changed = True

    monkeypatch.setattr(staging, "open_verified", check_then_change)
    base = f"/api/reimbursements/drafts/{identifier}"
    response = client.post(f"{base}/{action}", headers=headers, json={"expectedRevision": 4})
    assert changed
    assert response.status_code == 409
    assert response.json()["error"]["code"] == (
        "REIMBURSEMENT_DRAFT_FILE_CHANGED"
        if action == "review" else "REIMBURSEMENT_PREVIEW_CHANGED"
    )
    assert client.get(base).json()["data"]["revision"] == 4


@pytest.mark.parametrize("locked", [False, True])
def test_bundle_compares_subsidy_calculation_unless_frozen(
    enabled_manual_worker_client, monkeypatch, locked
):
    client = enabled_manual_worker_client
    identifier, headers = ready_form(client)
    url = f"/api/reimbursements/drafts/{identifier}/attachment-preview/bundle"
    payload = {"expectedRevision": 4}
    if locked:
        response = client.post(
            f"/api/oa/reimbursements/{identifier}/submit",
            headers={**headers, "Idempotency-Key": str(uuid4())},
            json=payload,
        )
        assert response.status_code == 202, response.text
        payload["expectedRevision"] += 1

    async def render(*args, **kwargs):
        with client.app.state.database_session_factory() as database:
            database.merge(Setting(key="subsidy_short_term_project_per_day", value="150.00"))
            database.commit()
        return b"%PDF-synthetic"

    monkeypatch.setattr(client.app.state.bundle_preview_runner, "run", render)
    response = client.post(url, headers=headers, json=payload)
    if not locked:
        assert response.status_code == 409, response.text
        assert response.json()["error"]["code"] == "REIMBURSEMENT_PREVIEW_CHANGED"
        response = client.post(url, headers=headers, json=payload)
    assert response.status_code == 200, response.text
    assert response.content == b"%PDF-synthetic"


def test_oversized_saved_approval_is_readable_but_needs_correction_before_output(
    enabled_manual_worker_client,
):
    client = enabled_manual_worker_client
    identifier, headers = ready_form(client)
    base = f"/api/reimbursements/drafts/{identifier}"
    with client.app.state.database_session_factory() as database:
        row = database.query(ReimbursementDraftRelatedApproval).filter_by(draft_id=identifier).one()
        row.business_id = "x" * 129
        database.commit()
    payload = {"expectedRevision": 4}
    for response in (
        client.post(f"{base}/excel-preview", headers=headers, json=payload),
        client.post(f"{base}/review", headers=headers, json=payload),
        client.post(
            f"/api/oa/reimbursements/{identifier}/submit",
            headers={**headers, "Idempotency-Key": str(uuid4())},
            json=payload,
        ),
    ):
        assert response.status_code == 422, response.text
        assert response.json()["error"]["code"] == "TRAVEL_APPROVAL_FIELDS_UNAVAILABLE"
        assert "审批编号" in response.json()["error"]["message"]
    draft = client.get(base).json()["data"]
    assert draft["revision"] == 4
    assert draft["relatedApprovals"][0]["businessId"] == "x" * 129
    cleared = client.put(
        f"{base}/related-approvals", headers=headers, json={**payload, "selections": []}
    )
    assert cleared.status_code == 200, cleared.text
    assert cleared.json()["data"]["relatedApprovals"] == []


@pytest.mark.parametrize("route", ["post", "get", "native", "pdf", "locked-history"])
def test_excel_rechecks_subsidy_rates_after_rendering_unless_frozen(
    enabled_manual_worker_client, monkeypatch, route,
):
    from app.services import excel_generator
    from app.services.reimbursement import reimbursement_preview

    client = enabled_manual_worker_client
    identifier, headers = ready_form(client)
    base = f"/api/reimbursements/drafts/{identifier}"
    payload = {"expectedRevision": 4}
    if route == "locked-history":
        submitted = client.post(
            f"/api/oa/reimbursements/{identifier}/submit", json=payload,
            headers={**headers, "Idempotency-Key": str(uuid4())},
        )
        assert submitted.status_code == 202, submitted.text
        change_preview_state(client, identifier, route)
        with client.app.state.database_session_factory() as database:
            payload["expectedRevision"] = database.get(ReimbursementDraft, identifier).revision
    if route == "native":
        issued = client.post(f"{base}/excel-preview-ticket", headers=headers, json=payload)
        assert issued.status_code == 200, issued.text
        ticket = issued.json()["data"]
        client.cookies.clear()

    def download():
        if route == "native":
            return client.get(ticket["downloadUrl"], headers={
                "X-Reimbursement-Download-Token": ticket["downloadToken"],
            })
        if route == "get":
            return client.get(f"{base}/excel-preview", params=payload)
        action = "attachment-preview/excel" if route == "pdf" else "excel-preview"
        return client.post(f"{base}/{action}", headers=headers, json=payload)

    generate = excel_generator.generate_expense_workbook
    rendered = []

    def change_rate_after_generation(**kwargs):
        workbook = generate(**kwargs)
        book = load_workbook(io.BytesIO(workbook.content), data_only=True)
        try:
            rendered.append(book.active[EXCEL_TEMPLATE.total_amount_cell].value)
        finally:
            book.close()
        if len(rendered) == 1:
            with client.app.state.database_session_factory() as database:
                database.merge(Setting(key="subsidy_short_term_project_per_day", value="150.00"))
                database.commit()
        return workbook

    async def convert(*_args):
        return b"%PDF-synthetic"

    monkeypatch.setattr(
        excel_generator, "generate_expense_workbook", change_rate_after_generation,
    )
    monkeypatch.setattr(reimbursement_preview, "render_workbook_pdf", convert)
    first = download()
    assert rendered == [818.39]
    if route == "locked-history":
        assert first.status_code == 200, first.text
    else:
        assert first.status_code == 409, route
        assert first.json()["error"]["code"] == "REIMBURSEMENT_PREVIEW_CHANGED"
    retry = download()
    assert retry.status_code == 200, retry.text
    assert rendered == [818.39, 818.39 if route == "locked-history" else 968.39]


@pytest.mark.parametrize("state", ["pending", "retired", "expired"])
def test_preview_rechecks_access_after_generation_without_a_revision_change(
    enabled_manual_worker_client, monkeypatch, state
):
    from app.services import excel_generator

    client = enabled_manual_worker_client
    identifier, headers = ready_form(client)
    generate = excel_generator.generate_expense_workbook

    def change_during_generation(**kwargs):
        change_preview_state(client, identifier, state)
        return generate(**kwargs)

    monkeypatch.setattr(excel_generator, "generate_expense_workbook", change_during_generation)
    response = client.post(
        f"/api/reimbursements/drafts/{identifier}/excel-preview",
        json={"expectedRevision": 4},
        headers=headers,
    )
    assert response.status_code == 409, response.text
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementDraft, identifier).revision == 4


@pytest.mark.parametrize(
    ("kind", "field", "label"),
    [
        ("itinerary", "itineraryFileIds", "行程单"),
        ("hotel_bill", "hotelBillFileIds", "住宿明细"),
        ("payment_proof", "paymentProofFileIds", "付款凭证"),
    ],
)
@pytest.mark.parametrize("resolution", ["associate", "other", "delete"])
def test_unassociated_proofs_block_all_export_paths_but_allow_saving_and_resolution(
    enabled_manual_worker_client, kind, field, label, resolution,
):
    client = enabled_manual_worker_client
    identifier, headers = ready_form(client)
    base = f"/api/reimbursements/drafts/{identifier}"
    ticket = client.post(
        f"{base}/excel-preview-ticket", json={"expectedRevision": 4}, headers=headers,
    ).json()["data"]
    with client.app.state.database_session_factory() as database:
        file = database.query(ReimbursementDraftFile).filter_by(
            draft_id=identifier, processing_role="ATTACHMENT_ONLY",
        ).one()
        file.attachment_kind = kind
        file_id = file.id
        database.commit()
        # The worker validates an already frozen manifest under its original policy.
        draft = database.get(ReimbursementDraft, identifier)
        validate_draft_file_references(
            database, draft_id=identifier,
            draft_input=ReimbursementDraftInput.model_validate_json(draft.input_json),
            require_terminal_disposition=True, require_submission_proofs=True,
            require_linked_support_files=False,
        )
    payload = {"expectedRevision": 4}
    responses = [
        client.post(f"{base}/excel-preview", json=payload, headers=headers),
        client.get(f"{base}/excel-preview", params=payload),
        client.post(f"{base}/excel-preview-ticket", json=payload, headers=headers),
        client.get(ticket["downloadUrl"], headers={
            "X-Reimbursement-Download-Token": ticket["downloadToken"],
        }),
        client.post(f"{base}/review", json=payload, headers=headers),
        client.post(f"/api/oa/reimbursements/{identifier}/submit", json=payload,
                    headers={**headers, "Idempotency-Key": str(uuid4())}),
    ]
    for response in responses:
        assert response.status_code == 409, response.text
        assert response.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"
        assert label in response.json()["error"]["message"]
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, identifier)
        assert draft.revision == 4
        assert draft.status == "REVIEW_READY"
        assert database.query(ReimbursementSubmission).count() == 0
        saved_input = json.loads(draft.input_json)
    # Autosave is intentionally allowed while association is incomplete.
    saved = client.put(base, json={**payload, "input": saved_input}, headers=headers)
    assert saved.status_code == 200, saved.text
    revision = saved.json()["data"]["revision"]
    if resolution == "associate":
        saved_input["items"][0][field] = [file_id]
        if kind == "itinerary":
            saved_input["items"][0].update(transportType="ride_hailing", requiresItinerary=True)
        elif kind == "hotel_bill":
            saved_input["items"][0]["category"] = "lodging"
        linked = client.put(
            base, json={"expectedRevision": revision, "input": saved_input}, headers=headers,
        )
        assert linked.status_code == 200, linked.text
        revision = linked.json()["data"]["revision"]
    else:
        if resolution == "other":
            resolved = client.patch(
                f"{base}/files/{file_id}", headers=headers,
                json={"expectedRevision": revision, "attachmentKind": "other"},
            )
        else:
            resolved = client.delete(
                f"{base}/files/{file_id}", params={"expectedRevision": revision},
                headers=headers,
            )
        assert resolved.status_code == 200, resolved.text
        revision = resolved.json()["data"]["revision"]
    reloaded = client.get(base).json()["data"]
    if resolution == "associate":
        assert reloaded["input"]["items"][0][field] == [file_id]
    preview = client.post(
        f"{base}/excel-preview", json={"expectedRevision": revision}, headers=headers,
    )
    assert preview.status_code == 200, preview.text
    reviewed = client.post(
        f"{base}/review", json={"expectedRevision": revision}, headers=headers,
    )
    assert reviewed.status_code == 200, reviewed.text
    submitted = client.post(
        f"/api/oa/reimbursements/{identifier}/submit",
        json={"expectedRevision": reviewed.json()["data"]["revision"]},
        headers={**headers, "Idempotency-Key": str(uuid4())},
    )
    assert submitted.status_code == 202, submitted.text
    with client.app.state.database_session_factory() as database:
        submission = database.query(ReimbursementSubmission).one()
        snapshot = parse_snapshot(
            submission.form_snapshot_json, expected_sha256=submission.snapshot_sha256,
        )
        assert (file_id in {file.draft_file_id for file in snapshot.original_files}) == (
            resolution != "delete"
        )
