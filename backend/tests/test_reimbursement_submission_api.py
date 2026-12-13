from __future__ import annotations

import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path
from threading import Event
from types import SimpleNamespace

import pytest
from alembic import command
from alembic.config import Config
from conftest import mock_login
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from test_oa_reimbursement_payload import seed_snapshot_catalog

from app.api import reimbursement_submissions as api
from app.core.config import get_settings
from app.core.request_id import submission_request_id
from app.integrations.dingtalk.workflow import WorkflowFormValue, WorkflowProcessInstance
from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementDraftFileRole,
    ReimbursementDraftFileStatus,
    ReimbursementDraftStatus,
    ReimbursementSubmission,
    ReimbursementSubmissionRecoveryAudit,
    ReimbursementUpload,
    utc_now,
)
from app.models.setting import Setting
from app.schemas.common import ApiSuccess
from app.schemas.reimbursement_submissions import SubmitReimbursementRequest
from app.schemas.responses import SubmissionData
from app.services.application_settings import _admin_department_key
from app.services.dingtalk import DepartmentIdentity, DingTalkIdentity
from app.services.reimbursement_drafts import DraftActor
from app.services.reimbursement_submissions import create_submission


@pytest.mark.parametrize("amount", [300, 300.0, "-1.00", "0.001", "NaN", "1000000000000.00"])
def test_confirmed_submission_total_requires_an_exact_supported_decimal_string(amount) -> None:
    with pytest.raises(ValueError):
        SubmitReimbursementRequest.model_validate(
            {"expectedRevision": 1, "expectedTotalAmount": amount}
        )


def _manual_review_checkpoint(client, submission_id: str) -> None:
    from app.integrations.dingtalk.workflow import (
        CreateProcessInstanceCommand,
        CreateWorkflowFormValue,
    )
    from app.services.oa_reimbursement_payload import (
        create_command_sha256,
        serialize_create_command,
    )

    command = CreateProcessInstanceCommand(
        "PROC-REIMBURSEMENT",
        "owner-1",
        100,
        123,
        (CreateWorkflowFormValue("金额", "199.00"),),
    )
    with client.app.state.database_session_factory() as database:
        record = database.get(ReimbursementSubmission, submission_id)
        record.status = "MANUAL_REVIEW"
        record.oa_request_json = serialize_create_command(command)
        record.oa_request_hash = create_command_sha256(command)
        record.oa_create_started_at = utc_now()
        database.commit()


def _stub_recovery_readback(client, *, mismatched_id: str | None = None) -> list[str]:
    calls = []

    async def readback(instance_id):
        calls.append(instance_id)
        return WorkflowProcessInstance(
            instance_id, "合成审批", "SYNTHETIC-OA", "owner-1", "100", "RUNNING", None,
            "2026-09-04 00:00:00", None,
            (WorkflowFormValue(
                component_id=None, name="金额", component_type=None,
                value="999.00" if instance_id == mismatched_id else "199.00",
                ext_value=None, biz_alias=None,
            ),),
        )

    client.app.state.dingtalk_workflow = SimpleNamespace(get_process_instance=readback)
    return calls


def test_admin_can_attach_known_instance_to_manual_review_submission(client_factory) -> None:
    client = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="admin-1",
        auth_mock_departments="100:测试部门",
        admin_user_ids="admin-1",
        dingtalk_oa_worker_enabled=False,
    )
    login = mock_login(client)
    _, submission_id = _persist_submission_for_mock_user(client, valid_snapshot=True)
    _manual_review_checkpoint(client, submission_id)
    calls = _stub_recovery_readback(client, mismatched_id="wrong-instance")
    client.app.state.settings.dingtalk_oa_worker_enabled = True
    url = f"/api/admin/oa/reimbursements/submissions/{submission_id}/recover"
    payload = {
        "action": "ATTACH_INSTANCE",
        "processInstanceId": "oa-1",
        "verificationNote": "已在钉钉按发起人和时间核对表单字段",
    }

    without_csrf = client.post(url, json=payload)
    assert without_csrf.status_code == 403
    without_note = client.post(
        url,
        json={
            "action": "ATTACH_INSTANCE",
            "processInstanceId": "oa-1",
        },
        headers={"X-CSRF-Token": login["csrfToken"]},
    )
    assert without_note.status_code == 422
    malformed = client.post(
        url, json={**payload, "processInstanceId": "invalid\tinstance"},
        headers={"X-CSRF-Token": login["csrfToken"]},
    )
    assert malformed.status_code == 422
    assert malformed.json()["error"]["code"] == "OA_INSTANCE_ID_INVALID"
    wrong = client.post(
        url, json={**payload, "processInstanceId": "wrong-instance"},
        headers={"X-CSRF-Token": login["csrfToken"]},
    )
    assert wrong.status_code == 409, wrong.text
    assert wrong.json()["error"]["code"] == "OA_READBACK_MISMATCH"
    with client.app.state.database_session_factory() as database:
        task = database.get(ReimbursementSubmission, submission_id)
        assert task.status == "MANUAL_REVIEW"
        assert task.process_instance_id is None
        assert database.query(ReimbursementSubmissionRecoveryAudit).count() == 0
    response = client.post(
        url,
        json=payload,
        headers={"X-CSRF-Token": login["csrfToken"]},
    )

    assert response.status_code == 200, response.text
    assert response.json()["data"]["status"] == "VERIFYING"
    assert response.json()["data"]["processInstanceId"] == "oa-1"
    with client.app.state.database_session_factory() as database:
        audit = database.query(ReimbursementSubmissionRecoveryAudit).one()
        assert audit.submission_id == submission_id
        assert audit.admin_user_id == "admin-1"
        assert audit.action == "ATTACH_INSTANCE"
        assert audit.verification_note == "已在钉钉按发起人和时间核对表单字段"
        assert audit.process_instance_id == "oa-1"
        assert audit.status_before == "MANUAL_REVIEW"
        assert audit.status_after == "VERIFYING"

    repeated = client.post(
        url,
        json=payload,
        headers={"X-CSRF-Token": login["csrfToken"]},
    )
    assert repeated.status_code == 200
    assert calls == ["wrong-instance", "oa-1"]
    diagnostic_id = submission_request_id(submission_id)
    timeline = client.post(
        "/api/admin/diagnostics/request-logs/search",
        json={"requestId": diagnostic_id},
        headers={"X-CSRF-Token": login["csrfToken"]},
    )
    assert timeline.status_code == 200, timeline.text
    diagnostic_data = timeline.json()["data"]
    assert diagnostic_data.pop("requestId") == diagnostic_id
    events = diagnostic_data["events"]
    assert [(event["operation"], event["phase"]) for event in events] == [
        ("admin_recovery", "VERIFYING"),
    ]
    diagnostics = json.dumps(diagnostic_data, ensure_ascii=False)
    assert payload["verificationNote"] not in diagnostics
    assert payload["processInstanceId"] not in diagnostics
    with client.app.state.database_session_factory() as database:
        assert database.query(ReimbursementSubmissionRecoveryAudit).count() == 1


@pytest.mark.parametrize("department_after_readback", ["100", "200"])
def test_recovery_checks_live_department_admin_after_oa_readback(
    client_factory, monkeypatch, department_after_readback,
):
    client = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="department-admin",
        admin_user_ids="other-admin",
        dingtalk_oa_worker_enabled=False,
    )
    login = mock_login(client)
    _, submission_id = _persist_submission_for_mock_user(client, valid_snapshot=True)
    _manual_review_checkpoint(client, submission_id)
    _stub_recovery_readback(client)
    state = client.app.state
    with state.database_session_factory() as database:
        database.merge(Setting(
            key=_admin_department_key(state.settings.dingtalk_corp_id), value='["100"]',
        ))
        database.commit()

    department = "100"
    checked_departments: list[str] = []

    async def read_employee(user_id):
        checked_departments.append(department)
        return {"userid": user_id}

    async def read_identity(user_id, _user):
        return DingTalkIdentity(
            user_id, f"mock-union-id:{user_id}", "合成员工",
            (DepartmentIdentity(department, "合成部门"),),
        )

    readback = state.dingtalk_workflow.get_process_instance

    async def readback_then_change_department(instance_id):
        nonlocal department
        department = department_after_readback
        return await readback(instance_id)

    monkeypatch.setattr(state.dingtalk_service, "_get_user", read_employee)
    monkeypatch.setattr(state.dingtalk_service, "_identity_from_user", read_identity)
    monkeypatch.setattr(
        state.dingtalk_workflow, "get_process_instance", readback_then_change_department,
    )
    state.settings.dingtalk_oa_worker_enabled = True

    response = client.post(
        f"/api/admin/oa/reimbursements/submissions/{submission_id}/recover",
        headers={"X-CSRF-Token": login["csrfToken"]},
        json={
            "action": "ATTACH_INSTANCE",
            "processInstanceId": "oa-1",
            "verificationNote": "已核对合成审批",
        },
    )

    allowed = department_after_readback == "100"
    assert response.status_code == (200 if allowed else 403), response.text
    assert checked_departments == ["100", department_after_readback]
    with state.database_session_factory() as database:
        submission = database.get(ReimbursementSubmission, submission_id)
        assert submission.status == ("VERIFYING" if allowed else "MANUAL_REVIEW")
        assert submission.process_instance_id == ("oa-1" if allowed else None)
        assert database.query(ReimbursementSubmissionRecoveryAudit).count() == int(allowed)


def test_recovery_write_lock_does_not_block_health(client_factory, monkeypatch):
    client = client_factory(
        auth_mock_enabled=True, auth_mock_user_id="admin-1", admin_user_ids="admin-1",
        dingtalk_oa_worker_enabled=False,
    )
    login = mock_login(client)
    _, submission_id = _persist_submission_for_mock_user(client, valid_snapshot=True)
    _manual_review_checkpoint(client, submission_id)
    _stub_recovery_readback(client)
    lock_requested = Event()
    bind_instance = api.admin_resume_manual_review_with_instance

    def track_recovery_write(*args, **kwargs):
        lock_requested.set()
        return bind_instance(*args, **kwargs)

    monkeypatch.setattr(api, "admin_resume_manual_review_with_instance", track_recovery_write)
    client.app.state.settings.dingtalk_oa_worker_enabled = True
    with (
        ThreadPoolExecutor(max_workers=2) as executor,
        client.app.state.database_engine.connect() as lock,
    ):
        lock.exec_driver_sql("BEGIN IMMEDIATE")
        try:
            recovery = executor.submit(
                client.post, f"/api/admin/oa/reimbursements/submissions/{submission_id}/recover",
                headers={"X-CSRF-Token": login["csrfToken"]},
                json={
                    "action": "ATTACH_INSTANCE",
                    "processInstanceId": "oa-1",
                    "verificationNote": "已核对合成审批",
                },
            )
            assert lock_requested.wait(5)
            health = executor.submit(client.get, "/api/health")
            assert health.result(timeout=2).status_code == 200
            assert not recovery.done()
        finally:
            lock.rollback()
        assert recovery.result(timeout=5).json()["data"]["status"] == "VERIFYING"


def test_migration_releases_only_audited_invalid_bindings_and_allows_recovery(
    client_factory, tmp_path, monkeypatch,
):
    url = f"sqlite:///{tmp_path / 'oa-binding-migration.db'}"
    monkeypatch.setenv("DATABASE_URL", url)
    get_settings.cache_clear()
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "migrations"))
    try:
        command.upgrade(config, "head")
        client = client_factory(
            database_url=url, auth_mock_enabled=True, auth_mock_user_id="admin-1",
            admin_user_ids="admin-1", dingtalk_oa_worker_enabled=False,
        )
        headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
        ids = [_persist_submission_for_mock_user(client, valid_snapshot=True)[1] for _ in range(3)]
        for submission_id in ids:
            _manual_review_checkpoint(client, submission_id)
        command.downgrade(config, "20261125_0030")
        historical_ids = ("invalid\tinstance", "normal-instance", "bad\x7fid")
        with client.app.state.database_session_factory() as database:
            for index, instance_id in enumerate(historical_ids):
                row = database.get(ReimbursementSubmission, ids[index])
                if index != 2:
                    database.add(ReimbursementSubmissionRecoveryAudit(
                        submission_id=row.id, corp_id=row.corp_id, admin_user_id="admin-1",
                        action="ATTACH_INSTANCE", verification_note="合成历史核对记录",
                        process_instance_id=instance_id, status_before="MANUAL_REVIEW",
                        status_after="VERIFYING", status_version_before=row.status_version,
                    ))
                row.process_instance_id = instance_id
                row.status = "VERIFYING"
                row.status_version += 1
            database.commit()
        command.upgrade(config, "head")
        with client.app.state.database_session_factory() as database:
            restored = database.get(ReimbursementSubmission, ids[0])
            assert restored.status == "MANUAL_REVIEW" and restored.process_instance_id is None
            assert restored.last_error_code == "OA_INSTANCE_ID_INVALID"
            assert restored.oa_request_hash
            unaffected = [database.get(ReimbursementSubmission, value) for value in ids[1:]]
            assert tuple(item.process_instance_id for item in unaffected) == historical_ids[1:]
            assert all(item.status == "VERIFYING" for item in unaffected)
            with pytest.raises(IntegrityError, match="immutable once set"):
                database.execute(text(
                    "UPDATE reimbursement_submissions SET process_instance_id = 'changed' "
                    "WHERE id = :submission_id",
                ), {"submission_id": ids[1]})
            database.rollback()
            recoverable = database.get(ReimbursementSubmission, ids[1])
            recoverable.status = "MANUAL_REVIEW"
            recoverable.status_version += 1
            recoverable.last_error_code = "OA_READBACK_MISMATCH"
            database.commit()
        client.app.state.settings.dingtalk_oa_worker_enabled = True
        _stub_recovery_readback(client)
        response = client.post(
            f"/api/admin/oa/reimbursements/submissions/{ids[0]}/recover",
            json={
                "action": "ATTACH_INSTANCE", "processInstanceId": "corrected-instance",
                "verificationNote": "已重新核对合成审批编号",
            },
            headers=headers,
        )
        assert response.status_code == 200, response.text
        assert response.json()["data"]["status"] == "VERIFYING"
        correction = client.post(
            f"/api/admin/oa/reimbursements/submissions/{ids[1]}/recover",
            json={
                "action": "ATTACH_INSTANCE", "processInstanceId": "corrected-valid-instance",
                "verificationNote": "合成审批已回读并核对，原补录编号有误",
            },
            headers=headers,
        )
        assert correction.status_code == 200, correction.text
        assert correction.json()["data"]["processInstanceId"] == "corrected-valid-instance"
        command.downgrade(config, "20261125_0030")
        with client.app.state.database_session_factory() as database:
            audits = (
                database.query(ReimbursementSubmissionRecoveryAudit)
                .filter_by(submission_id=ids[0])
                .order_by(ReimbursementSubmissionRecoveryAudit.status_version_before).all()
            )
            assert [row.process_instance_id for row in audits] == [
                "invalid\tinstance", "corrected-instance",
            ]
            assert database.get(ReimbursementSubmission, ids[0]).process_instance_id == (
                "corrected-instance"
            )
            correction_audits = (
                database.query(ReimbursementSubmissionRecoveryAudit)
                .filter_by(submission_id=ids[1])
                .order_by(ReimbursementSubmissionRecoveryAudit.status_version_before).all()
            )
            assert [row.process_instance_id for row in correction_audits] == [
                "normal-instance", "corrected-valid-instance",
            ]
        command.upgrade(config, "head")
    finally:
        get_settings.cache_clear()


def test_admin_confirmation_moves_no_instance_manual_review_to_cleanup(client_factory) -> None:
    client = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="admin-1",
        auth_mock_departments="100:测试部门",
        admin_user_ids="admin-1",
        dingtalk_oa_worker_enabled=False,
    )
    login = mock_login(client)
    _, submission_id = _persist_submission_for_mock_user(client)
    _manual_review_checkpoint(client, submission_id)
    client.app.state.settings.dingtalk_oa_worker_enabled = True

    response = client.post(
        f"/api/admin/oa/reimbursements/submissions/{submission_id}/recover",
        json={
            "action": "CONFIRM_NOT_CREATED",
            "verificationNote": "已按提交时间检查钉钉审批列表，确认没有对应审批",
        },
        headers={"X-CSRF-Token": login["csrfToken"]},
    )

    assert response.status_code == 200, response.text
    assert response.json()["data"]["status"] == "ORPHAN_CLEANUP"
    with client.app.state.database_session_factory() as database:
        record = database.get(ReimbursementSubmission, submission_id)
        assert record.orphan_confirmed_by_user_id == "admin-1"
        audit = database.query(ReimbursementSubmissionRecoveryAudit).one()
        assert audit.admin_user_id == "admin-1"
        assert audit.action == "CONFIRM_NOT_CREATED"
        assert audit.verification_note == "已按提交时间检查钉钉审批列表，确认没有对应审批"
        assert audit.process_instance_id is None
        assert audit.status_after == "ORPHAN_CLEANUP"


def test_admin_must_separately_confirm_unknown_remote_file_is_absent(client_factory) -> None:
    client = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="admin-1",
        auth_mock_departments="100:测试部门",
        admin_user_ids="admin-1",
        dingtalk_oa_worker_enabled=False,
    )
    login = mock_login(client)
    draft_id, submission_id = _persist_submission_for_mock_user(client)
    _manual_review_checkpoint(client, submission_id)
    with client.app.state.database_session_factory() as database:
        source = database.query(ReimbursementDraftFile).filter_by(draft_id=draft_id).one()
        upload = ReimbursementUpload(
            submission_id=submission_id,
            draft_id=draft_id,
            source_draft_file_id=source.id,
            role="ORIGINAL",
            sort_order=0,
            local_storage_key=source.storage_key,
            local_status="READY",
            reserved_bytes=source.reserved_bytes,
            file_name=source.original_name,
            file_type=source.extension,
            media_type=source.media_type,
            size_bytes=source.size_bytes,
            sha256=source.sha256,
            upload_status="COMMIT_UNCERTAIN",
            status_version=1,
            commit_started_at=utc_now(),
        )
        database.add(upload)
        database.commit()
        upload_id = upload.id
    client.app.state.settings.dingtalk_oa_worker_enabled = True
    url = f"/api/admin/oa/reimbursements/submissions/{submission_id}/recover"
    headers = {"X-CSRF-Token": login["csrfToken"]}

    blocked = client.post(
        url,
        json={
            "action": "CONFIRM_NOT_CREATED",
            "verificationNote": "已检查审批列表，未发现对应审批",
        },
        headers=headers,
    )
    assert blocked.status_code == 409
    assert blocked.json()["error"]["code"] == "OA_REMOTE_FILE_CONFIRMATION_REQUIRED"

    resumed = client.post(
        url,
        json={
            "action": "CONFIRM_NOT_CREATED",
            "confirmUncertainUploadsAbsent": True,
            "verificationNote": "已检查审批和钉钉文件，均不存在对应记录",
        },
        headers=headers,
    )
    assert resumed.status_code == 200, resumed.text
    with client.app.state.database_session_factory() as database:
        upload = database.get(ReimbursementUpload, upload_id)
        assert upload.upload_status == "PENDING"
        assert upload.commit_started_at is None
        audit = database.query(ReimbursementSubmissionRecoveryAudit).one()
        assert audit.verification_note == "已检查审批和钉钉文件，均不存在对应记录"


@pytest.mark.parametrize("instance_id", [None, "existing-oa"])
def test_recheck_only_resumes_known_instance_with_csrf_and_keeps_original_draft(
    client_factory, instance_id
):
    from app.integrations.dingtalk.workflow import (
        CreateProcessInstanceCommand,
        CreateWorkflowFormValue,
    )
    from app.services.oa_reimbursement_payload import (
        create_command_sha256,
        serialize_create_command,
    )

    client = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="owner-1",
        auth_mock_departments="100:测试部门",
        dingtalk_oa_worker_enabled=False,
    )
    login = mock_login(client)
    draft_id, submission_id = _persist_submission_for_mock_user(client)
    command = CreateProcessInstanceCommand(
        "PROC-REIMBURSEMENT", "owner-1", 100, 123, (CreateWorkflowFormValue("金额", "199.00"),)
    )
    with client.app.state.database_session_factory() as db:
        record = db.get(ReimbursementSubmission, submission_id)
        record.status = "MANUAL_REVIEW"
        record.process_instance_id = instance_id
        record.oa_request_json = serialize_create_command(command)
        record.oa_request_hash = create_command_sha256(command)
        record.oa_create_started_at = utc_now()
        db.commit()
        locked = db.get(ReimbursementDraft, draft_id)
        before = (locked.revision, locked.locked_at, locked.input_json)
    url = f"/api/oa/reimbursements/submissions/{submission_id}/recheck"
    assert client.post(url).status_code == 403
    headers = {"X-CSRF-Token": login["csrfToken"]}
    assert client.post(url, headers=headers).status_code == 503
    # Enable only the endpoint gate, not a background worker in the isolated test.
    client.app.state.settings.dingtalk_oa_worker_enabled = True
    response = client.post(url, headers=headers)
    if instance_id is None:
        assert response.status_code == 409
    else:
        assert response.status_code == 200, response.text
        assert response.json()["data"]["status"] == "VERIFYING"
        assert response.json()["data"]["processInstanceId"] == instance_id
        again = client.post(url, headers=headers)
        assert again.json()["data"]["statusVersion"] == response.json()["data"]["statusVersion"]
    with client.app.state.database_session_factory() as db:
        locked = db.get(ReimbursementDraft, draft_id)
        assert (locked.revision, locked.locked_at, locked.input_json) == before


@pytest.mark.asyncio
async def test_submit_refresh_returns_existing_before_rebuilding_locked_snapshot(
    monkeypatch,
) -> None:
    expected_actor = object()
    database = object()
    existing = SimpleNamespace(
        id="submission-existing",
        draft_id="draft-1",
        status="UPLOADING",
        status_version=7,
        attempt_count=1,
        process_instance_id=None,
        business_id=None,
        approval_url=None,
        last_error_code=None,
        last_error_message=None,
        created_at=datetime(2026, 9, 4, 8, 0, 0),
        updated_at=datetime(2026, 9, 4, 8, 1, 0),
        submitted_at=None,
    )
    first_key = "11111111-1111-4111-8111-111111111111"
    keys = iter((first_key, first_key, "22222222-2222-4222-8222-222222222222"))

    monkeypatch.setattr(api, "draft_actor", lambda _current: expected_actor)

    def find_owned(received_database, *, actor: object, draft_id: str):
        assert received_database is database
        assert actor is expected_actor
        assert draft_id == "draft-1"
        return existing

    monkeypatch.setattr(api, "find_owned_submission_for_draft", find_owned)
    monkeypatch.setattr(
        api,
        "collect_snapshot_source",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            AssertionError("existing submissions must not rebuild a locked snapshot")
        ),
    )

    results = []
    for revision in (3, 3, 999):
        results.append(
            await api.submit_reimbursement(
                "draft-1",
                SubmitReimbursementRequest(expectedRevision=revision),
                SimpleNamespace(),
                database,
                object(),
                next(keys),
            )
        )

    assert [item["data"]["submissionId"] for item in results] == [
        "submission-existing",
        "submission-existing",
        "submission-existing",
    ]


def _persist_submission_for_mock_user(client, *, valid_snapshot: bool = False) -> tuple[str, str]:
    actor = DraftActor(
        corp_id=client.app.state.settings.dingtalk_corp_id,
        user_id="owner-1",
        department_id="100",
        department_name="测试部门",
    )
    fixture = None
    if valid_snapshot:
        fixture_path = Path(__file__).parent / "fixtures/reimbursement_snapshots/adjusted_v11.json"
        fixture = json.loads(fixture_path.read_text())
    with client.app.state.database_session_factory() as database:
        if fixture:
            seed_snapshot_catalog(database)
            # Reproduce the rates in effect when the historical v11 task was created.
            database.merge(Setting(key="subsidy_short_term_project_per_day", value="180.00"))
        draft = ReimbursementDraft(
            corp_id=actor.corp_id,
            owner_user_id=actor.user_id,
            status=ReimbursementDraftStatus.REVIEW_READY.value,
            revision=1,
            department_id=actor.department_id,
            department_name=actor.department_name,
            template_process_code="PROC-REIMBURSEMENT",
            template_config_version=fixture["template"]["configVersion"] if fixture else 1,
            schema_fingerprint=fixture["template"]["schemaFingerprint"] if fixture else "a" * 64,
            input_json="{}",
            related_instance_ids_json="[]",
            expires_at=utc_now() + timedelta(days=7),
        )
        database.add(draft)
        database.flush()
        database.add(
            ReimbursementDraftFile(
                draft_id=draft.id,
                sort_order=0,
                processing_role=ReimbursementDraftFileRole.ATTACHMENT_ONLY.value,
                file_status=ReimbursementDraftFileStatus.ACTIVE.value,
                storage_key=f"drafts/{draft.id}/invoice.pdf",
                part_storage_key=None,
                reserved_bytes=10,
                reservation_expires_at=None,
                original_name="发票.pdf",
                extension="pdf",
                media_type="application/pdf",
                size_bytes=10,
                sha256="b" * 64,
            )
        )
        database.commit()
        if fixture:
            fixture.update(draftId=draft.id, draftRevision=draft.revision)
            fixture["identity"].update(
                corpId=actor.corp_id, userId=actor.user_id, unionId="union-owner-1",
                departmentId=actor.department_id, departmentName=actor.department_name,
            )
        snapshot_json = json.dumps(
            fixture or {}, sort_keys=True, ensure_ascii=False, separators=(",", ":"),
        )
        result = create_submission(
            database,
            actor=actor,
            draft_id=draft.id,
            expected_revision=1,
            originator_union_id="union-owner-1",
            originator_name="测试员工",
            idempotency_key="submission-recovery-test",
            snapshot_version=fixture["snapshotVersion"] if fixture else 6,
            schema_fingerprint=draft.schema_fingerprint,
            form_snapshot_json=snapshot_json,
            snapshot_sha256=hashlib.sha256(snapshot_json.encode()).hexdigest(),
        )
        return draft.id, result.submission_id


def test_worker_skips_jobs_queued_by_another_company(client_factory):
    owner = client_factory(auth_mock_enabled=True)
    _, submission_id = _persist_submission_for_mock_user(owner)
    other = client_factory(auth_mock_enabled=True, dingtalk_corp_id="corp-other")
    assert not other.portal.call(other.app.state.oa_reimbursement_worker.run_once)
    with owner.app.state.database_session_factory() as database:
        saved = database.get(ReimbursementSubmission, submission_id)
        assert (saved.status, saved.attempt_count, saved.lease_token) == ("QUEUED", 0, None)


def test_submission_can_be_recovered_with_worker_disabled_without_mutation(
    client_factory,
) -> None:
    owner = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="owner-1",
        auth_mock_departments="100:测试部门",
        dingtalk_oa_worker_enabled=False,
    )
    login = mock_login(owner)
    draft_id, submission_id = _persist_submission_for_mock_user(owner)
    with owner.app.state.database_session_factory() as database:
        before = database.get(ReimbursementSubmission, submission_id)
        before_draft = database.get(ReimbursementDraft, draft_id)
        immutable_submission = (before.status, before.status_version, before.updated_at)
        immutable_draft = (
            before_draft.status,
            before_draft.revision,
            before_draft.locked_at,
            before_draft.updated_at,
        )

    replay = owner.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 999},
        headers={
            "X-CSRF-Token": login["csrfToken"],
            "Idempotency-Key": "11111111-1111-4111-8111-111111111111",
        },
    )
    recovered = owner.get(f"/api/oa/reimbursements/drafts/{draft_id}/submission")
    by_id = owner.get(f"/api/oa/reimbursements/submissions/{submission_id}")

    assert recovered.status_code == 200, recovered.text
    assert replay.status_code == 202, replay.text
    submission = ApiSuccess[SubmissionData].model_validate(replay.json()).data
    assert submission["submissionId"] == submission_id
    assert replay.json()["data"] == recovered.json()["data"]
    assert recovered.json()["data"] == by_id.json()["data"]
    assert recovered.json()["data"]["submissionId"] == submission_id
    with owner.app.state.database_session_factory() as database:
        after = database.get(ReimbursementSubmission, submission_id)
        after_draft = database.get(ReimbursementDraft, draft_id)
        assert (after.status, after.status_version, after.updated_at) == immutable_submission
        assert (
            after_draft.status,
            after_draft.revision,
            after_draft.locked_at,
            after_draft.updated_at,
        ) == immutable_draft

    # The recovery read is intentionally independent from the CSRF token.
    assert login["csrfToken"]


def test_submission_recovery_is_authenticated_and_identity_scoped(client_factory) -> None:
    owner = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="owner-1",
        auth_mock_departments="100:测试部门",
    )
    mock_login(owner)
    draft_id, _ = _persist_submission_for_mock_user(owner)

    anonymous = client_factory(auth_mock_enabled=True)
    assert anonymous.get(f"/api/oa/reimbursements/drafts/{draft_id}/submission").status_code == 401

    stranger = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="stranger-1",
        auth_mock_departments="100:测试部门",
    )
    mock_login(stranger)
    hidden_user = stranger.get(f"/api/oa/reimbursements/drafts/{draft_id}/submission")
    assert hidden_user.status_code == 404
    assert hidden_user.json()["error"]["code"] == "REIMBURSEMENT_SUBMISSION_NOT_FOUND"

    other_corp = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="owner-1",
        auth_mock_departments="100:测试部门",
        dingtalk_corp_id="corp-other",
    )
    mock_login(other_corp)
    hidden_corp = other_corp.get(f"/api/oa/reimbursements/drafts/{draft_id}/submission")
    assert hidden_corp.status_code == 404
    assert hidden_corp.json()["error"]["code"] == "REIMBURSEMENT_SUBMISSION_NOT_FOUND"


def test_submission_recovery_returns_stable_not_found_for_unsubmitted_draft(
    client_factory,
) -> None:
    client = client_factory(auth_mock_enabled=True)
    mock_login(client)

    missing = client.get(
        "/api/oa/reimbursements/drafts/00000000-0000-4000-8000-000000000000/submission"
    )

    assert missing.status_code == 404
    assert missing.json()["error"] == {
        "code": "REIMBURSEMENT_SUBMISSION_NOT_FOUND",
        "message": "提交记录不存在",
    }
