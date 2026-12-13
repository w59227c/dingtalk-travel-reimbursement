import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Event
from uuid import uuid4

import pytest
from sqlalchemy import event, select, update

from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementSubmission,
    ReimbursementUpload,
    utc_now,
)
from app.services.submission import reimbursement_recovery
from app.services.submission.reimbursement_submission_cleanup import (
    finalize_bundled_source_release,
    list_due_bundled_source_release_candidates,
    list_due_linked_local_release_candidates,
)
from app.services.submission.reimbursement_submission_guards import ReimbursementSubmissionConflict
from tests.conftest import mock_login
from tests.helpers.oa import (
    LocalStorageBoundary,
    LocalWorkflowBoundary,
    build_worker,
    oa_schemas,
    persist_ready_draft,
)
from tests.submission.test_reimbursement_recovery import failed_form, recover


def source_states(client, ids):
    with client.app.state.database_session_factory() as database:
        return list(
            database.scalars(
                select(ReimbursementDraftFile.file_status).where(
                    ReimbursementDraftFile.id.in_(ids),
                )
            )
        )


def test_safe_failed_sources_expire_without_deleting_the_snapshot(enabled_manual_worker_client):
    client = enabled_manual_worker_client
    draft_id, revision, source_ids, headers = failed_form(client)
    before = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    maintenance = client.app.state.oa_reimbursement_maintenance
    assert asyncio.run(maintenance.release_linked_local_files(limit=20)) == 0
    assert source_states(client, source_ids) == ["ACTIVE"] * len(source_ids)
    with client.app.state.database_session_factory() as database:
        database.get(ReimbursementDraft, draft_id).expires_at = utc_now() - timedelta(seconds=1)
        database.commit()
    quota_before = client.app.state.reimbursement_quota.usage().reserved_bytes
    assert asyncio.run(maintenance.release_linked_local_files(limit=20)) == len(source_ids)
    assert source_states(client, source_ids) == ["PURGED"] * len(source_ids)
    assert client.app.state.reimbursement_quota.usage().reserved_bytes < quota_before
    assert asyncio.run(maintenance.release_linked_local_files(limit=20)) == 0
    after = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    assert after["input"] == before["input"]
    assert after["status"] == "LOCKED"
    expired = client.post(
        f"/api/reimbursements/drafts/{draft_id}/recover",
        json={"expectedRevision": revision},
        headers=headers,
    )
    assert expired.status_code == 409
    assert expired.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_EXPIRED"


@pytest.mark.parametrize(
    ("status", "mismatch"), [("CLEANED", False), ("PENDING", False), ("PENDING", True)]
)
def test_legacy_upload_sharing_an_original_preserves_it_through_expiry(
    enabled_manual_worker_client, status, mismatch,
):
    client = enabled_manual_worker_client
    draft_id, _, source_ids, _ = failed_form(client)
    with client.app.state.database_session_factory() as database:
        task = database.scalar(
            select(ReimbursementSubmission).where(ReimbursementSubmission.draft_id == draft_id)
        )
        source = database.get(ReimbursementDraftFile, source_ids[0])
        upload = ReimbursementUpload(
            submission_id=task.id, draft_id=draft_id, source_draft_file_id=source.id,
            role="ORIGINAL", sort_order=10, local_status="READY", upload_status=status,
            local_storage_key=source.storage_key, reserved_bytes=source.reserved_bytes,
            file_name=source.original_name, file_type=source.extension,
            media_type=source.media_type, size_bytes=source.size_bytes, sha256=source.sha256,
        )
        if mismatch:
            upload.sha256 = "0" * 64
        if status == "CLEANED":
            upload.space_id, upload.file_id = "synthetic-space", "synthetic-file"
            upload.cleanup_started_at = upload.cleaned_at = utc_now()
        database.add(upload)
        database.commit()
        upload_id = upload.id

    maintenance = client.app.state.oa_reimbursement_maintenance
    assert asyncio.run(maintenance.release_linked_local_files(limit=20)) == 0
    assert source_states(client, source_ids) == ["ACTIVE"] * len(source_ids)
    with client.app.state.database_session_factory() as database:
        database.get(ReimbursementDraft, draft_id).expires_at = utc_now()
        database.commit()
        bundled, _ = list_due_bundled_source_release_candidates(
            database, corp_id=client.app.state.settings.dingtalk_corp_id,
        )
        assert source_ids[0] not in {candidate.file_id for candidate in bundled}
        uploads, _ = list_due_linked_local_release_candidates(
            database, corp_id=client.app.state.settings.dingtalk_corp_id,
        )
        expected_uploads = set() if mismatch else {upload_id}
        assert {candidate.upload_id for candidate in uploads} == expected_uploads
    released = asyncio.run(maintenance.release_linked_local_files(limit=20))
    expected_count = 1 if status == "CLEANED" else len(source_ids) - int(mismatch)
    assert released == expected_count
    with client.app.state.database_session_factory() as database:
        recorded = database.get(ReimbursementUpload, upload_id)
        original = database.get(ReimbursementDraftFile, source_ids[0])
        assert recorded.local_status == ("READY" if mismatch else "DELETED")
        assert original.file_status == ("ACTIVE" if mismatch else "PURGED")


def test_source_release_checks_expiry_in_the_final_write(enabled_manual_worker_client, monkeypatch):
    client = enabled_manual_worker_client
    draft_id, _, source_ids, _ = failed_form(client)
    now = utc_now()
    with client.app.state.database_session_factory() as database:
        database.get(ReimbursementDraft, draft_id).expires_at = now
        database.commit()
        candidates, _ = list_due_bundled_source_release_candidates(
            database, corp_id=client.app.state.settings.dingtalk_corp_id, now=now,
        )
        assert {candidate.file_id for candidate in candidates} == set(source_ids)
        execute = database.execute

        def extend_expiry_before_write(statement, *args, **kwargs):
            if getattr(statement, "is_update", False):
                database.connection().execute(
                    update(ReimbursementDraft)
                    .where(ReimbursementDraft.id == draft_id)
                    .values(expires_at=now + timedelta(minutes=5))
                )
            return execute(statement, *args, **kwargs)

        monkeypatch.setattr(database, "execute", extend_expiry_before_write)
        with pytest.raises(ReimbursementSubmissionConflict):
            finalize_bundled_source_release(database, candidate=candidates[0], now=now)
    assert source_states(client, source_ids) == ["ACTIVE"] * len(source_ids)


def test_recovery_rechecks_source_ttl_after_acquiring_the_writer_lock(
    enabled_manual_worker_client, monkeypatch,
):
    client = enabled_manual_worker_client
    draft_id, revision, _, headers = failed_form(client)
    with client.app.state.database_session_factory() as database:
        expires_at = database.get(ReimbursementDraft, draft_id).expires_at
        engine = database.get_bind()
    now = expires_at - timedelta(seconds=1)
    monkeypatch.setattr(reimbursement_recovery, "utc_now", lambda: now)

    def cross_expiry(_conn, _cursor, statement, *_):
        nonlocal now
        if statement == "BEGIN IMMEDIATE":
            now = expires_at

    event.listen(engine, "after_cursor_execute", cross_expiry)
    try:
        response = recover(client, draft_id, revision, headers)
    finally:
        event.remove(engine, "after_cursor_execute", cross_expiry)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_EXPIRED"


def test_expiry_scan_waits_for_uncommitted_recovery_before_unlinking_sources(
    enabled_manual_worker_client, monkeypatch,
):
    client = enabled_manual_worker_client
    draft_id, revision, source_ids, headers = failed_form(client)
    with client.app.state.database_session_factory() as database:
        expires_at = database.get(ReimbursementDraft, draft_id).expires_at
        engine = database.get_bind()
    maintenance = client.app.state.oa_reimbursement_maintenance
    monkeypatch.setattr(maintenance, "_clock", lambda: expires_at)
    staging = client.app.state.reimbursement_staging
    reserve = staging.reserve_existing_key
    open_verified = staging.open_verified
    delete = staging.delete
    scanning = Event()
    deleted = []
    cleanup = None

    def before_query(_conn, _cursor, statement, *_):
        if statement == "BEGIN IMMEDIATE":
            scanning.set()

    def track_delete(key, **kwargs):
        deleted.append(key)
        scanning.set()
        return delete(key, **kwargs)

    def scan_before_recovery_commits(*args, **kwargs):
        nonlocal cleanup
        if cleanup is None:
            event.listen(engine, "before_cursor_execute", before_query)
            cleanup = pool.submit(asyncio.run, maintenance.release_linked_local_files(limit=20))
            assert scanning.wait(timeout=5)
        return reserve(*args, **kwargs)

    def copy_after_scan(*args, **kwargs):
        assert cleanup.result(timeout=5) == 0
        assert not deleted
        return open_verified(*args, **kwargs)

    monkeypatch.setattr(staging, "reserve_existing_key", scan_before_recovery_commits)
    monkeypatch.setattr(staging, "delete", track_delete)
    monkeypatch.setattr(staging, "open_verified", copy_after_scan)
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            recovered = recover(client, draft_id, revision, headers)
    finally:
        if event.contains(engine, "before_cursor_execute", before_query):
            event.remove(engine, "before_cursor_execute", before_query)
    assert recovered.status_code == 200, recovered.text
    assert not recovered.json()["data"]["recoveryPending"]
    assert not deleted
    assert source_states(client, source_ids) == ["ACTIVE"] * len(source_ids)


def test_failed_sources_stay_available_while_their_recovery_is_pending(
    enabled_manual_worker_client,
    monkeypatch,
):
    from app.services.materials.reimbursement_staging import ReimbursementStaging

    client = enabled_manual_worker_client
    draft_id, revision, source_ids, headers = failed_form(client)
    original_open = ReimbursementStaging.open_verified
    maintenance = client.app.state.oa_reimbursement_maintenance
    inspected = False

    def open_while_expiring(staging, key, **kwargs):
        nonlocal inspected
        if not inspected:
            inspected = True
            with client.app.state.database_session_factory() as database:
                database.get(ReimbursementDraft, draft_id).expires_at = utc_now() - timedelta(
                    seconds=1
                )
                database.commit()
            assert asyncio.run(maintenance.release_linked_local_files(limit=20)) == 0
            assert source_states(client, source_ids) == ["ACTIVE"] * len(source_ids)
        return original_open(staging, key, **kwargs)

    monkeypatch.setattr(ReimbursementStaging, "open_verified", open_while_expiring)
    recovered = client.post(
        f"/api/reimbursements/drafts/{draft_id}/recover",
        json={"expectedRevision": revision},
        headers=headers,
    )
    assert recovered.status_code == 200, recovered.text
    assert inspected and not recovered.json()["data"]["recoveryPending"]
    assert asyncio.run(maintenance.release_linked_local_files(limit=20)) == len(source_ids)
    new_id = recovered.json()["data"]["id"]
    assert source_states(client, source_ids) == ["PURGED"] * len(source_ids)
    with client.app.state.database_session_factory() as database:
        copies = list(
            database.scalars(
                select(ReimbursementDraftFile).where(
                    ReimbursementDraftFile.draft_id == new_id,
                )
            )
        )
        assert len(copies) == len(source_ids)
        assert all(file.file_status == "ACTIVE" for file in copies)


@pytest.mark.parametrize("unknown_commit", [False, True])
def test_expiry_never_purges_sources_during_submission_or_uncertain_commit(
    enabled_manual_worker_client,
    unknown_commit,
):
    client = enabled_manual_worker_client
    schemas = oa_schemas()
    workflow = LocalWorkflowBoundary(*schemas[:2])
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"], "Idempotency-Key": str(uuid4())}
    draft_id, files = persist_ready_draft(client, workflow, schemas[2])
    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit", json={"expectedRevision": 4}, headers=headers
    )
    assert response.status_code == 202, response.text
    if unknown_commit:
        assert asyncio.run(
            build_worker(client, workflow, LocalStorageBoundary(unknown_commit_at=1)).run_once()
        )
    with client.app.state.database_session_factory() as database:
        database.get(ReimbursementDraft, draft_id).expires_at = utc_now() - timedelta(seconds=1)
        database.commit()
    maintenance = client.app.state.oa_reimbursement_maintenance
    assert asyncio.run(maintenance.release_linked_local_files(limit=20)) == 0
    assert source_states(client, files) == ["ACTIVE"] * len(files)
