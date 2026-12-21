"""Real request identities must survive the wait for the SQLite writer."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Event

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event

from app.api import auth
from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementSubmission,
    ReimbursementSubmissionRecoveryAudit,
    utc_now,
)
from app.models.session import UserSession
from app.models.setting import Setting
from app.ocr.engine import FakeOcrEngine
from app.ocr.types import OcrLine
from app.services.application_settings import _admin_department_key, _admin_user_key
from app.services.dingtalk import DepartmentIdentity, DingTalkIdentity
from app.services.materials import reimbursement_files
from tests.conftest import mock_login
from tests.helpers.general_oa import PURCHASE_INSTANCE, GeneralWorkflow, configure_profiles
from tests.helpers.materials import insert_draft, upload_file
from tests.helpers.oa import (
    LocalWorkflowBoundary,
    oa_schemas,
    persist_ready_draft,
)
from tests.reimbursement.test_reimbursement_drafts import (
    FakeTravelWorkflow,
    _catalog_with_travel,
    _selection,
)
from tests.submission.test_reimbursement_recovery import failed_form, recover
from tests.submission.test_reimbursement_submission_api import (
    _manual_review_checkpoint,
    _persist_submission_for_mock_user,
    _stub_recovery_readback,
)


@pytest.mark.parametrize("action", ["general", "travel", "ocr"])
def test_draft_writes_run_outside_event_loop(client_factory, action):
    engine = FakeOcrEngine({"*": [OcrLine(value, 0.99) for value in (
        "铁路电子客票 G123", "2026年6月30日", "北京南-合肥南", "票价 ￥454.00",
    )]})
    client = client_factory(auth_mock_enabled=True, ocr_enabled=True, ocr_engine=engine)
    csrf = mock_login(client)["csrfToken"]
    headers = {"X-CSRF-Token": csrf}
    asyncio.run(configure_profiles(client.app, GeneralWorkflow()))
    kind = "travel" if action == "travel" else "general"
    draft = client.post(
        "/api/reimbursements/drafts", headers=headers,
        json={"kind": kind, "expectedRevision": 0, "input": {"items": []}},
    ).json()["data"]
    path = f"/api/reimbursements/drafts/{draft['id']}"
    body = {"expectedRevision": draft["revision"]}
    if action == "ocr":
        uploaded = upload_file(client, csrf, draft["id"], revision=draft["revision"]).json()["data"]
        path += f"/files/{uploaded['file']['id']}/ocr"
        body["expectedRevision"] = uploaded["revision"]
    elif action == "travel":
        path += "/related-approvals"
        body["selections"] = []
    else:
        path += "/general-approvals"
        body["instanceIds"] = [PURCHASE_INSTANCE]

    writes = []

    def check_write(_connection, _cursor, sql, *_args):
        if sql.startswith(("BEGIN IMMEDIATE", "UPDATE reimbursement_")):
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                writes.append("worker")
            else:
                writes.append("event loop")

    engine = client.app.state.database_engine
    event.listen(engine, "before_cursor_execute", check_write)
    try:
        send = client.post if action == "ocr" else client.put
        response = send(path, headers=headers, json=body)
        assert response.status_code == 200, response.text
        assert set(writes) == {"worker"}
        if action == "ocr":
            assert response.json()["data"]["file"]["ocrStatus"] == "COMPLETE"
    finally:
        event.remove(engine, "before_cursor_execute", check_write)


def _before_write(client, operation, revoke):
    """Pause just before BEGIN IMMEDIATE or a CAS that takes the same lock."""
    engine = client.app.state.database_engine
    waiting, resume = Event(), Event()

    def pause(_connection, _cursor, sql, *_args):
        starts_write = sql.startswith(
            ("BEGIN IMMEDIATE", "UPDATE reimbursement_", "UPDATE sessions")
        )
        if not waiting.is_set() and starts_write:
            waiting.set()
            assert resume.wait(10)

    event.listen(engine, "before_cursor_execute", pause)
    try:
        with ThreadPoolExecutor() as pool:
            request = pool.submit(operation)
            try:
                assert waiting.wait(5)
                revoke()
            finally:
                resume.set()
            return request.result(timeout=5)
    finally:
        event.remove(engine, "before_cursor_execute", pause)


def _logout(client, headers):
    # Independent portal so even a paused async file endpoint cannot block logout.
    other = TestClient(client.app, cookies=dict(client.cookies))
    try:
        assert other.post("/api/auth/logout", headers=headers).status_code == 200
    finally:
        other.close()


def _expire(client):
    with client.app.state.database_session_factory() as database:
        database.query(UserSession).one().expires_at = utc_now() - timedelta(seconds=1)
        database.commit()


@pytest.mark.parametrize(
    "action", ["save", "replace", "delete", "clear", "rename", "discard", "ocr"]
)
def test_logout_while_waiting_to_edit_never_changes_draft(enabled_manual_worker_client, action):
    client = enabled_manual_worker_client
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    reimbursement, travel, travel_type = oa_schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    draft_id, files = persist_ready_draft(client, workflow, travel_type)
    path = f"/api/reimbursements/drafts/{draft_id}"
    data = client.get(path).json()["data"]["input"]
    data["items"][1]["description"] = "合成更正"
    with client.app.state.database_session_factory() as database:
        original = database.get(ReimbursementDraft, draft_id).input_json
        names = [database.get(ReimbursementDraftFile, fid).original_name for fid in files]

    def mutate():
        revision = {"expectedRevision": 4}
        if action == "replace":
            return client.post("/api/reimbursements/drafts", headers=headers, json={
                "expectedRevision": 0, "replacesDraftId": draft_id,
                "replacesDraftRevision": 4, "input": {"items": []},
            })
        if action == "discard":
            return client.delete(path, headers=headers, params=revision)
        if action == "clear":
            return client.post(f"{path}/files/clear", headers=headers, json=revision)
        file_path = f"{path}/files/{files[0]}"
        if action == "delete":
            return client.delete(file_path, headers=headers, params=revision)
        if action == "ocr":
            return client.post(f"{file_path}/ocr", headers=headers, json=revision)
        if action == "rename":
            name = "修改后." + names[0].rsplit(".", 1)[-1]
            return client.patch(file_path, headers=headers, json={**revision, "name": name})
        return client.put(path, headers=headers, json={**revision, "input": data})

    result = _before_write(client, mutate, lambda: _logout(client, headers))
    assert result.status_code == 401
    assert result.json()["error"]["code"] == "UNAUTHORIZED"
    with client.app.state.database_session_factory() as database:
        draft = database.query(ReimbursementDraft).one()
        assert draft.id == draft_id and not draft.workspace_retired
        assert draft.revision == 4 and draft.input_json == original
        assert database.get(ReimbursementDraftFile, files[0]).ocr_status == "COMPLETE"
        for fid, name in zip(files, names, strict=True):
            file = database.get(ReimbursementDraftFile, fid)
            assert file.file_status == "ACTIVE" and file.original_name == name


def test_logout_before_workspace_choice_keeps_both_candidates(client_factory):
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    first = insert_draft(client)
    second = insert_draft(client, department_id="200", department_name="合成部门")
    body = {
        "draftId": first,
        "candidates": [{"id": first, "revision": 1}, {"id": second, "revision": 1}],
    }
    result = _before_write(
        client,
        lambda: client.post("/api/reimbursements/workspace/open", headers=headers, json=body),
        lambda: _logout(client, headers),
    )
    assert result.status_code == 401
    with client.app.state.database_session_factory() as database:
        current = database.query(ReimbursementDraft).filter_by(workspace_retired=False)
        assert {draft.id for draft in current} == {first, second}


@pytest.mark.parametrize("travel", [False, True])
def test_logout_before_binding_department(client_factory, monkeypatch, travel):
    client = client_factory(
        auth_mock_enabled=True, auth_mock_departments="100:合成部门,200:第二部门"
    )
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    if travel:
        catalog = _catalog_with_travel()
        monkeypatch.setattr(auth, "require_submission_ready_catalog", lambda db: catalog)
        client.app.state.dingtalk_workflow = FakeTravelWorkflow(department_id="200")
        url, body = "/api/me/department/from-travel-approval", _selection()
    else:
        url, body = "/api/me/department/for-general-reimbursement", {"departmentId": "200"}
    result = _before_write(
        client,
        lambda: client.post(url, headers=headers, json=body),
        lambda: _logout(client, headers),
    )
    assert result.status_code == 401
    assert result.json()["error"]["code"] == "UNAUTHORIZED"


@pytest.mark.parametrize("ended", ["logout", "expired"])
def test_conversion_keeps_original_login_across_validation(client_factory, monkeypatch, ended):
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    draft_id = insert_draft(client)
    result = upload_file(
        client, headers["X-CSRF-Token"], draft_id, revision=1, role="ATTACHMENT_ONLY"
    )
    file_id = result.json()["data"]["file"]["id"]
    validate = reimbursement_files.validate_new_file

    async def validate_then_end_session(*args, **kwargs):
        value = await validate(*args, **kwargs)
        if ended == "logout":
            _logout(client, headers)
        else:
            _expire(client)
        return value

    monkeypatch.setattr(reimbursement_files, "validate_new_file", validate_then_end_session)
    result = client.patch(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}", headers=headers,
        json={"expectedRevision": 2, "role": "EXPENSE_SOURCE"},
    )
    assert result.status_code == 401
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementDraft, draft_id).revision == 2
        assert database.get(ReimbursementDraftFile, file_id).processing_role == "ATTACHMENT_ONLY"


def test_expired_upload_releases_only_its_reservation(client_factory, monkeypatch):
    client = client_factory(auth_mock_enabled=True)
    csrf = mock_login(client)["csrfToken"]
    draft_id = insert_draft(client)
    quota = client.app.state.reimbursement_quota
    finalize = quota.finalize_draft_file

    def expire_before_publish(*args, **kwargs):
        _expire(client)
        return finalize(*args, **kwargs)

    monkeypatch.setattr(quota, "finalize_draft_file", expire_before_publish)
    result = upload_file(client, csrf, draft_id, revision=1)
    assert result.status_code == 401
    with client.app.state.database_session_factory() as database:
        file = database.query(ReimbursementDraftFile).one()
        assert file.file_status == "PURGED" and file.part_storage_key is None
        assert database.get(ReimbursementDraft, draft_id).revision == 2


def test_logout_during_copy_leaves_recovery_resumable(enabled_manual_worker_client, monkeypatch):
    client = enabled_manual_worker_client
    source, revision, files, headers = failed_form(client)
    staging = client.app.state.reimbursement_staging
    copy = staging.copy

    def copy_then_logout(*args, **kwargs):
        value = copy(*args, **kwargs)
        _logout(client, headers)
        patch.setattr(staging, "copy", copy)
        return value

    with monkeypatch.context() as patch:
        patch.setattr(staging, "copy", copy_then_logout)
        result = recover(client, source, revision, headers)
    assert result.status_code == 401 and "data" not in result.json()
    with client.app.state.database_session_factory() as database:
        target = database.query(ReimbursementDraft).filter_by(recovery_source_draft_id=source).one()
        assert target.recovery_pending
        target_id = target.id
        copies = database.query(ReimbursementDraftFile).filter_by(draft_id=target_id).all()
        assert len(copies) == len(files) and all(f.file_status == "RESERVED" for f in copies)
    fresh = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    retried = recover(client, source, revision, fresh).json()["data"]
    assert retried["id"] == target_id and not retried["recoveryPending"]


def test_logout_before_user_recheck_keeps_manual_review(client_factory):
    client = client_factory(
        auth_mock_enabled=True, auth_mock_user_id="owner-1", dingtalk_oa_worker_enabled=False,
    )
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    _, sid = _persist_submission_for_mock_user(client)
    _manual_review_checkpoint(client, sid)
    with client.app.state.database_session_factory() as database:
        database.get(ReimbursementSubmission, sid).process_instance_id = "known-oa"
        database.commit()
    client.app.state.settings.dingtalk_oa_worker_enabled = True
    url = f"/api/oa/reimbursements/submissions/{sid}/recheck"
    result = _before_write(
        client, lambda: client.post(url, headers=headers), lambda: _logout(client, headers),
    )
    assert result.status_code == 401
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementSubmission, sid).status == "MANUAL_REVIEW"


@pytest.mark.parametrize("action", ["CONFIRM_NOT_CREATED", "ATTACH_INSTANCE"])
@pytest.mark.parametrize("revoked", ["session", "employee", "department"])
def test_recovery_rechecks_authority_under_lock(client_factory, monkeypatch, action, revoked):
    client = client_factory(
        auth_mock_enabled=True, auth_mock_user_id="staff-1", admin_user_ids="other-admin",
        auth_mock_departments="200:登录时的部门", dingtalk_oa_worker_enabled=False,
    )
    state = client.app.state
    corp_id = state.settings.dingtalk_corp_id
    department = revoked == "department"
    key = _admin_department_key(corp_id) if department else _admin_user_key(corp_id)
    with state.database_session_factory() as database:
        database.merge(Setting(key=key, value='["100"]' if department else '["staff-1"]'))
        database.commit()

    async def employee(user_id, *, fresh):
        assert fresh
        return DingTalkIdentity(
            user_id, f"mock-union-id:{user_id}", "合成员工", (DepartmentIdentity("100", "合成"),),
        )

    monkeypatch.setattr(state.dingtalk_service, "get_employee_identity", employee)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    _, sid = _persist_submission_for_mock_user(client, valid_snapshot=True)
    _manual_review_checkpoint(client, sid)
    _stub_recovery_readback(client)
    state.settings.dingtalk_oa_worker_enabled = True
    url = f"/api/admin/oa/reimbursements/submissions/{sid}/recover"
    payload = {"action": action, "verificationNote": "已核对合成审批"}
    if action == "ATTACH_INSTANCE":
        payload["processInstanceId"] = "oa-1"

    def revoke():
        if revoked == "session":
            _logout(client, headers)
        else:
            with state.database_session_factory() as database:
                # Department 200 exists only in the stale login cache.
                database.get(Setting, key).value = '["200"]' if department else "[]"
                database.commit()

    result = _before_write(client, lambda: client.post(url, headers=headers, json=payload), revoke)
    assert result.status_code == (401 if revoked == "session" else 403)
    with state.database_session_factory() as database:
        task = database.get(ReimbursementSubmission, sid)
        assert task.status == "MANUAL_REVIEW" and task.process_instance_id is None
        assert task.orphan_confirmed_at is None
        assert database.query(ReimbursementSubmissionRecoveryAudit).count() == 0
