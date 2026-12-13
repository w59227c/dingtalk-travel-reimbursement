from __future__ import annotations

import asyncio
import logging
import sqlite3
from time import time, tzset
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi import Depends, Request

from app.core.errors import ApiError
from app.core.ocr_stages import capture_ocr_stages, measure_ocr_stage
from app.core.request_diagnostics import (
    RequestDiagnostics,
    SystemIssue,
    diagnostic_scope,
    record_diagnostic,
)
from app.core.request_id import submission_request_id
from app.models.reimbursement import ReimbursementSubmissionStatus, utc_now
from app.models.setting import Setting
from app.services.application_settings import _admin_department_key, _admin_user_key
from app.services.dingtalk import DepartmentIdentity, DingTalkIdentity
from app.services.sessions import create_session, get_current_session
from app.services.submission.reimbursement_submission_leases import record_recovered_transition
from tests.conftest import mock_login

SEARCH = "/api/admin/diagnostics/request-logs/search"


@pytest.mark.parametrize("kind", ["relative", "uri", "escaped-uri"])
def test_diagnostics_follow_sqlite_database_location(client_factory, monkeypatch, tmp_path, kind):
    monkeypatch.chdir(tmp_path)
    name = "synthetic app.db" if kind == "escaped-uri" else "synthetic.db"
    database = tmp_path / name
    filename = f"./{name}" if kind == "relative" else f"{database.as_uri()}?uri=true"
    client = client_factory(
        auth_mock_enabled=True, admin_user_ids="mock-user", database_url=f"sqlite:///{filename}",
    )
    login = mock_login(client)
    sample = client.get("/api/settings")
    response = client.post(
        SEARCH, headers={"X-CSRF-Token": login["csrfToken"]},
        json={"requestId": sample.headers["X-Request-ID"]},
    )
    assert response.status_code == 200
    assert response.json()["data"]["latest"]["operation"] == "/api/settings"
    assert database.is_file()
    assert (tmp_path / f"{name}.request-diagnostics.db").is_file()


def test_login_timeout_is_queryable_without_recording_the_login_code(client_factory, monkeypatch):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    monkeypatch.setattr(client.app.state.dingtalk_service, "get_identity", AsyncMock(
        side_effect=ApiError("DINGTALK_REQUEST_TIMEOUT", "fixture response timeout", 504),
    ))
    failed = client.post("/api/auth/dingtalk", json={"authCode": "fixture-do-not-log"})
    assert failed.status_code == 504
    request_id = failed.json()["requestId"]
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    lookup = client.post(SEARCH, headers=csrf, json={"requestId": request_id})
    latest = lookup.json()["data"]["latest"]
    assert latest["operation"] == "/api/auth/dingtalk"
    assert (latest["status"], latest["errorCode"]) == (504, "DINGTALK_REQUEST_TIMEOUT")
    assert "fixture-do-not-log" not in lookup.text


def test_force_cancelled_ocr_is_indexed_without_an_http_status(client_factory):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    request_id = "fixture-force-cancelled-ocr"

    async def cancel_ocr() -> None:
        started = asyncio.Event()

        @client.app.get("/api/fixture/ocr", dependencies=[Depends(get_current_session)])
        async def run_ocr(request: Request):
            with capture_ocr_stages() as stages, measure_ocr_stage("model"):
                request.state.ocr_stages = stages
                started.set()
                await asyncio.Event().wait()

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=client.app),
            base_url="http://testserver",
            cookies=dict(client.cookies),
        ) as browser:
            pending = asyncio.create_task(browser.get(
                "/api/fixture/ocr", headers={"X-Request-ID": request_id},
            ))
            ready = asyncio.create_task(started.wait())
            done, _ = await asyncio.wait(
                {pending, ready}, timeout=5, return_when=asyncio.FIRST_COMPLETED,
            )
            if pending in done:
                ready.cancel()
                pytest.fail(f"OCR returned before cancellation: {pending.result().status_code}")
            assert ready in done
            pending.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pending

    asyncio.run(cancel_ocr())
    lookup = client.post(SEARCH, headers=csrf, json={"requestId": request_id})
    latest = lookup.json()["data"]["latest"]
    assert latest["errorCode"] == "OCR_CANCELLED"
    assert "status" not in latest
    stage, = latest["ocrStages"]
    assert stage["stage"] == "model" and stage["outcome"] == "cancelled"


def test_calendar_save_failure_is_an_abnormal_request_even_while_the_lease_is_active(
    client_factory, monkeypatch,
):
    from app.services.calendar import attendance_calendar_sync

    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    request_id = "fixture-calendar-storage-failure"
    fetch = AsyncMock(return_value="fixture")
    monkeypatch.setattr(attendance_calendar_sync, "fetch_holiday_cn", fetch)
    monkeypatch.setattr(client.app.state.attendance_calendar_sync, "_finish", Mock(
        side_effect=sqlite3.OperationalError("fixture write contention"),
    ))
    response = client.post(
        "/api/admin/attendance-calendars/sync", headers={**csrf, "X-Request-ID": request_id},
        json={"year": 2099},
    )
    assert response.status_code == 200
    assert response.json()["data"]["attempt"] == {
        "year": 2099, "outcome": "failed", "requestId": request_id,
        "errorCode": "CALENDAR_SYNC_STORAGE",
        "message": "保存节假日安排失败，可稍后重试或手动录入。",
    }
    assert next(item for item in response.json()["data"]["items"] if item["year"] == 2099)[
        "status"
    ] == "running"
    listed = client.post(
        "/api/admin/diagnostics/request-logs/list", headers=csrf, json={"outcome": "abnormal"},
    ).json()["data"]["items"]
    item = next(row for row in listed if row["requestId"] == request_id)
    assert (item["outcome"], item["status"], item["errorCode"]) == (
        "failure", 200, "CALENDAR_SYNC_STORAGE",
    )
    repeated_id = "fixture-calendar-repeated"
    repeated = client.post(
        "/api/admin/attendance-calendars/sync",
        headers={**csrf, "X-Request-ID": repeated_id},
        json={"year": 2099},
    )
    assert repeated.status_code == 202
    assert repeated.json()["data"]["attempt"] == {"year": 2099, "outcome": "deferred"}
    fetch.assert_awaited_once_with(2099)
    processing = client.post(
        "/api/admin/diagnostics/request-logs/list", headers=csrf, json={"outcome": "processing"},
    ).json()["data"]["items"]
    skipped = next(row for row in processing if row["requestId"] == repeated_id)
    assert skipped["status"] == 202
    assert "errorCode" not in skipped
    events = client.post(
        "/api/admin/diagnostics/request-logs/system-events", headers=csrf, json={},
    ).json()["data"]["items"]
    assert any(event["year"] == 2099 and event["reason"] == "storage" for event in events)


def test_oa_recovery_transition_treats_naive_database_times_as_utc(monkeypatch):
    logs = RequestDiagnostics(None)
    submission = SimpleNamespace(
        id="fixture-recovery", corp_id="fixture-corp",
        operator_user_id=None, originator_user_id="fixture-user",
    )
    request_id = submission_request_id(submission.id)
    logs.enqueue(submission.corp_id, request_id, {
        "kind": "oa", "phase": "MANUAL_REVIEW",
    }, observed_at=time() - 60)
    try:
        with monkeypatch.context() as patch:
            patch.setenv("TZ", "Asia/Shanghai")
            tzset()
            record_recovered_transition(
                logs, submission, ReimbursementSubmissionStatus.VERIFYING, observed_at=utc_now(),
            )
    finally:
        tzset()
    found = logs.search(submission.corp_id, "fixture-admin", request_id, None)
    assert [event["phase"] for event in found["events"]] == ["MANUAL_REVIEW", "VERIFYING"]
    assert found["latest"]["phase"] == "VERIFYING"


def test_approval_diagnostic_timeout_is_indexed_even_when_http_returns_200(
    client_factory, monkeypatch,
):
    from app.api import approval_diagnostics

    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    monkeypatch.setattr(approval_diagnostics, "diagnose_travel_approval", AsyncMock(
        return_value={"error": {"code": "DIAGNOSIS_TIMEOUT", "message": "fixture body"}},
    ))
    failed = client.post(
        "/api/admin/oa/travel-approvals/diagnose",
        json={"userId": "fixture-user", "identifier": "fixture-approval"},
        headers={**csrf, "X-Request-ID": "fixture-approval-timeout"},
    )
    assert failed.status_code == 200, failed.text
    result = client.post(SEARCH, headers=csrf, json={"requestId": "fixture-approval-timeout"})
    latest = result.json()["data"]["latest"]
    assert (latest["status"], latest["errorCode"]) == (200, "DIAGNOSIS_TIMEOUT")
    assert "fixture body" not in result.text and "fixture-approval\"" not in result.text
    listed = client.post(
        "/api/admin/diagnostics/request-logs/list", headers=csrf, json={"category": "approvals"},
    ).json()["data"]["items"]
    assert [(event["requestId"], event["outcome"]) for event in listed] == [
        ("fixture-approval-timeout", "failure"),
    ]


def test_request_errors_keep_safe_dingtalk_metadata_for_the_caller(client_factory):
    from fastapi import Depends

    from app.integrations.dingtalk.client import DingTalkOpenAPIError
    from app.services.sessions import get_current_session

    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    upstream_id = "1234567890abcdef1234567890abcdef"

    @client.app.get("/api/fixture/shared-upstream", dependencies=[Depends(get_current_session)])
    async def shared_failure():
        raise DingTalkOpenAPIError(
            http_status=504, upstream_code="Fixture.Timeout", upstream_subcode="Fixture.Read",
            upstream_request_id=upstream_id, failure_kind="timeout",
        )

    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    failed = client.get(
        "/api/fixture/shared-upstream", headers={"X-Request-ID": "fixture-dingtalk-caller"},
    )
    assert failed.status_code >= 400
    lookup = client.post(SEARCH, headers=csrf, json={"requestId": "fixture-dingtalk-caller"})
    event = lookup.json()["data"]["latest"]
    assert event["upstreamErrorCode"] == "Fixture.Timeout"
    assert event["upstreamSubcode"] == "Fixture.Read"
    assert event["upstreamRequestId"] == upstream_id
    assert event["failureKind"] == "timeout"


def test_repeated_success_can_restore_a_recovery_evicted_from_the_queue(monkeypatch):
    from app.core import request_diagnostics

    monkeypatch.setattr(request_diagnostics, "_MAX_PENDING", 1)
    logs = RequestDiagnostics(None)
    logs.observe_system(SystemIssue.SERVICE_READINESS, failed=True)
    logs.flush()
    logs.observe_system(SystemIssue.SERVICE_READINESS, failed=False)
    logs.observe_system(SystemIssue.OA_WORKER_POLL, failed=True)
    logs.flush()
    logs.observe_system(SystemIssue.SERVICE_READINESS, failed=False)
    events = logs.list_system("fixture", "admin", hours=1, before_id=None)["items"]
    readiness = next(event for event in events if event["code"] == "SERVICE_READINESS")
    assert readiness["resolvedAt"] is not None


def test_delayed_failure_does_not_reopen_a_recovered_incident(tmp_path):
    filename = str(tmp_path / "fixture.db")
    first, second = RequestDiagnostics(filename), RequestDiagnostics(filename)
    at = time() - 20
    first.observe_system(SystemIssue.CALENDAR_FETCH, failed=True, subject=2027, observed_at=at)
    first.observe_system(SystemIssue.CALENDAR_FETCH, failed=False, subject=2027, observed_at=at + 5)
    first.flush()
    second.observe_system(SystemIssue.CALENDAR_FETCH, failed=True, subject=2027, observed_at=at + 3)
    events = second.list_system("fixture", "admin", hours=1, before_id=None)["items"]
    assert len(events) == 1 and events[0]["resolvedAt"] is not None


def test_repeated_healthy_check_resolves_failure_from_another_process(tmp_path):
    filename = str(tmp_path / "fixture.db")
    first, second = RequestDiagnostics(filename), RequestDiagnostics(filename)
    at = time() - 20
    first.observe_system(SystemIssue.OA_WORKER_POLL, failed=False, observed_at=at)
    first.flush()
    second.observe_system(SystemIssue.OA_WORKER_POLL, failed=True, observed_at=at + 5)
    second.flush()
    first.observe_system(SystemIssue.OA_WORKER_POLL, failed=False, observed_at=at + 3)
    events = first.list_system("fixture", "admin", hours=1, before_id=None)["items"]
    assert len(events) == 1 and events[0]["resolvedAt"] is None
    first.observe_system(SystemIssue.OA_WORKER_POLL, failed=False, observed_at=at + 7)
    events = first.list_system("fixture", "admin", hours=1, before_id=None)["items"]
    assert len(events) == 1 and events[0]["resolvedAt"] > events[0]["lastAt"]


def test_legacy_signed_redirect_is_abnormal_and_appears_in_earlier_issues():
    logs = RequestDiagnostics(None)
    try:
        logs.enqueue("fixture", "signed-redirect", {
            "kind": "dingtalk", "operation": "storage_file_put",
            "apiFamily": "signed_upload", "transportStatus": 307,
        })
        listing = logs.list_requests(
            "fixture", "admin", hours=1, category="all", outcome="abnormal", cursor=None,
        )
        assert listing["items"][0]["outcome"] == "failure"
        logs.enqueue("fixture", "signed-redirect", {"kind": "oa", "phase": "FAILED_RETRYABLE"})
        page = logs.search("fixture", "admin", "signed-redirect", None)
        assert page["earlierIssue"]["transportStatus"] == 307
    finally:
        logs.close()


def test_request_log_search_is_admin_scoped_and_includes_early_rejections(client_factory):
    client = client_factory(
        auth_mock_enabled=True, auth_mock_user_id="admin-fixture", admin_user_ids="admin-fixture",
    )
    assert client.post(SEARCH, json={"requestId": "fixture-upload"}).status_code == 401
    login = mock_login(client)
    csrf = {"X-CSRF-Token": login["csrfToken"]}
    assert client.post(SEARCH, json={"requestId": "fixture-upload"}).status_code == 403

    state = client.app.state
    scope = state.settings.dingtalk_corp_id
    rejection = client.post(
        "/api/reimbursements/drafts/fixture-private-draft/files",
        headers={
            **csrf, "X-Request-ID": "fixture-upload",
            "Content-Length": str(state.settings.upload_max_request_bytes + 1),
        },
    )
    assert rejection.status_code == 413
    assert rejection.json()["requestId"] == "fixture-upload"
    state.request_diagnostics.enqueue("different-corp", "fixture-upload", {
        "kind": "http", "errorCode": "FOREIGN_PRIVATE_EVENT",
    })
    assert client.post(
        SEARCH, headers=csrf, json={"requestId": "fixture-upload\n"},
    ).status_code == 422
    response = client.post(SEARCH, headers=csrf, json={"requestId": "fixture-upload"})
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert "fixture-private-draft" not in response.text
    assert "FOREIGN_PRIVATE_EVENT" not in response.text
    page = response.json()["data"]
    assert page["events"] == [page["latest"]]
    assert page["latest"]["operation"] == "/api/reimbursements/drafts/{draft_id}/files"
    assert page["latest"]["errorCode"] == "REQUEST_TOO_LARGE"
    assert page["latest"]["status"] == 413
    path = state.database_engine.url.database + ".request-diagnostics.db"
    with sqlite3.connect(path) as database:
        assert database.execute(
            "SELECT corp_id, request_id, matches FROM request_search_audit"
        ).fetchall() == [(scope, "fixture-upload", 1)]


def test_non_admin_cannot_search_diagnostics(client_factory):
    client = client_factory(auth_mock_enabled=True, auth_mock_user_id="employee-fixture")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    response = client.post(SEARCH, headers=csrf, json={"requestId": "fixture-request"})
    assert response.status_code == 403


@pytest.mark.parametrize("grant", ["configured", "employee", "department"])
def test_existing_administrators_can_query_logs_without_additional_grants(
    client_factory, monkeypatch, grant,
):
    employee = "synthetic-admin"
    client = client_factory(
        auth_mock_enabled=True, auth_mock_user_id=employee,
        admin_user_ids=employee if grant == "configured" else "other-admin",
    )
    state = client.app.state
    settings = state.settings
    with state.database_session_factory() as database:
        database.merge(Setting(
            key=_admin_department_key(settings.dingtalk_corp_id), value='["100"]',
        ))
        if grant == "employee":
            database.merge(Setting(
                key=_admin_user_key(settings.dingtalk_corp_id), value='["synthetic-admin"]',
            ))
        database.commit()
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    identity = DingTalkIdentity(
        user_id=employee, union_id=f"mock-union-id:{employee}", name="合成员工",
        departments=(DepartmentIdentity("100", "合成部门"),),
    )

    async def verify_directory(*_args, **_kwargs):
        record_diagnostic("dingtalk", operation="employee_read", status=200)
        return identity

    directory = AsyncMock(side_effect=verify_directory)
    monkeypatch.setattr(state.dingtalk_service, "get_employee_identity", directory)
    response = client.post(
        LIST, headers={**csrf, "X-Request-ID": "synthetic-log-self-check"}, json={},
    )
    assert response.status_code == 200
    assert directory.await_count == (1 if grant == "department" else 0)
    events = state.request_diagnostics.search(
        settings.dingtalk_corp_id, "audit", "synthetic-log-self-check", None,
    )
    assert events["events"] == []


@pytest.mark.parametrize("level", ["WARNING", "ERROR", "CRITICAL"])
def test_diagnostics_ignore_console_threshold(client_factory, capsys, level):
    client = client_factory(
        auth_mock_enabled=True, auth_mock_user_id="admin-fixture", admin_user_ids="admin-fixture",
        log_level=level,
    )
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    state = client.app.state
    with diagnostic_scope(
        state.request_diagnostics, "oa-level-fixture", corp_id=state.settings.dingtalk_corp_id,
    ):
        logging.getLogger("app.integrations.dingtalk.usage").info(
            "fixture attempt",
            extra={
                "upstream_operation": "workflow_instance_read", "api_retry": True,
                "upstream_api": "openapi", "duration_ms": 16.5, "transport_status": 200,
                "api_trigger": "approval_browse", "body": "fixture-private-body",
            },
        )
        logging.getLogger("app.integrations.dingtalk.client").warning(
            "fixture warning", extra={"upstream_error_code": "Fixture.Timeout"},
        )
        logging.getLogger("app.services.oa.general_approval_browser").warning(
            "fixture source", extra={
                "source_request_id": "fixture-origin", "cache_outcome": "list_hit",
            },
        )
    console = capsys.readouterr().err
    assert "fixture attempt" not in console
    assert ("fixture warning" in console) is (level == "WARNING")
    result = client.post(SEARCH, headers=csrf, json={"requestId": "oa-level-fixture"})
    events = result.json()["data"]["events"]
    assert [event["kind"] for event in events] == ["dingtalk", "dingtalk", "source", "cache"]
    assert events[0]["retry"] is True
    assert events[0]["durationMs"] == 16.5
    assert events[0]["transportStatus"] == 200
    assert events[0]["apiFamily"] == "openapi"
    assert events[0]["trigger"] == "approval_browse"
    assert "fixture-private-body" not in result.text
    assert events[1]["upstreamErrorCode"] == "Fixture.Timeout"
    assert events[2]["sourceRequestId"] == "fixture-origin"
    assert events[3]["cacheOutcome"] == "list_hit"


def test_request_log_paginates_persisted_events_without_forwarding_raw_messages(client_factory):
    client = client_factory(
        auth_mock_enabled=True, auth_mock_user_id="admin-fixture", admin_user_ids="admin-fixture",
    )
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    diagnostics = client.app.state.request_diagnostics
    corp = client.app.state.settings.dingtalk_corp_id
    request_id = "oa-fixture-worker"
    diagnostic = {"requestId": request_id}
    with diagnostic_scope(diagnostics, request_id, corp_id=corp):
        for _ in range(51):
            record_diagnostic("oa", operation="worker_attempt", phase="RECONCILING")
        record_diagnostic("dingtalk", operation="workflow_instance_read", retry=False)
        record_diagnostic("dingtalk", operation="workflow_instance_read", retry=True)
        logging.getLogger("app.integrations.dingtalk.client").warning(
            "fixture-private-body",
            extra={
                "upstream_operation": "workflow_instance_read",
                "upstream_http_status": 503,
                "upstream_error_code": "Fixture.Code",
                "upstream_request_id": "fixture-upstream-id",
            },
        )
        record_diagnostic("oa", operation="worker_transition", phase="RECONCILING")
    with diagnostic_scope(diagnostics, request_id, corp_id="foreign-fixture"):
        record_diagnostic("dingtalk", retry=True, errorCode="FOREIGN_FIXTURE")
    response = client.post(SEARCH, headers=csrf, json=diagnostic)
    assert response.status_code == 200
    assert "fixture-private-body" not in response.text
    page = response.json()["data"]
    assert len(page["events"]) == 50
    assert page["latest"]["operation"] == "worker_transition"
    assert page["earlierIssue"]["upstreamErrorCode"] == "Fixture.Code"
    assert page["earlierIssue"]["upstreamRequestId"] == "fixture-upstream-id"
    assert page["activity"] == {
        "events": 55, "dingtalkAttempts": 2, "dingtalkRetries": 1, "oaAttempts": 51,
    }
    assert client.post(
        SEARCH, headers=csrf,
        json={"requestId": "different-fixture", "afterId": page["nextAfterId"]},
    ).status_code == 409

    # A new store opened on the same file can continue the exact request timeline.
    restarted = RequestDiagnostics(client.app.state.database_engine.url.database)
    more = restarted.search(corp, "fixture-actor", request_id, page["nextAfterId"])
    assert len(more["events"]) == 5
    assert more["events"][-1] == page["latest"]
    assert more["activity"] == page["activity"]
    assert more["earlierIssue"] == page["earlierIssue"]
    assert more["nextAfterId"] is None
    none = client.post(SEARCH, headers=csrf, json={"requestId": "fixture-absent"})
    assert none.json()["data"]["events"] == []


LIST = "/api/admin/diagnostics/request-logs/list"
SYSTEM = "/api/admin/diagnostics/request-logs/system-events"
EMPLOYEES = "/api/admin/diagnostics/request-logs/employees"
EXPORT = "/api/admin/diagnostics/request-logs/export"


@pytest.mark.parametrize("path,body", [
    (LIST, {}), (SYSTEM, {}), (EMPLOYEES, {"query": "员工"}),
    (EXPORT, {"scope": "requests"}),
])
def test_log_lists_require_admin_and_csrf(client_factory, path, body):
    client = client_factory(auth_mock_enabled=True, auth_mock_user_id="employee-fixture")
    assert client.post(path, json=body).status_code == 401
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    assert client.post(path, headers=csrf, json=body).status_code == 403
    admin = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    mock_login(admin)
    assert admin.post(path, json=body).status_code == 403


def test_exports_filtered_requests_with_all_retained_timeline_pages(client_factory):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    state = client.app.state
    logs = state.request_diagnostics
    corp = state.settings.dingtalk_corp_id
    now = time()
    for index in range(52):
        logs.enqueue(corp, "fixture-export-ocr", {
            "kind": "dingtalk", "status": 200, "durationMs": index,
        }, observed_at=now - 2 * 3600 + index, employee_id="fixture-employee")
    logs.enqueue(corp, "fixture-export-ocr", {
        "kind": "ocr", "errorCode": "OCR_TIMEOUT", "sourceRequestId": "fixture-source",
        "ocrStages": [{"stage": "model", "durationMs": 3000, "outcome": "failed"}],
    }, employee_id="fixture-employee")
    logs.enqueue(corp, "fixture-other-employee", {
        "kind": "ocr", "errorCode": "OCR_TIMEOUT",
    }, employee_id="fixture-other")
    logs.enqueue("other-corp", "fixture-export-ocr", {
        "kind": "http", "errorCode": "FIXTURE_FOREIGN", "status": 500,
    }, employee_id="fixture-employee")
    logs.enqueue("other-corp", "fixture-only-foreign", {"kind": "http", "status": 500})

    filters = {
        "hours": 1, "category": "ocr", "outcome": "failure", "employeeId": "fixture-employee",
    }
    response = client.post(EXPORT, headers=csrf, json={"scope": "requests", **filters})
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    report = response.json()["data"]
    assert report["version"] == 1
    assert report["filters"] == {
        "hours": 1, "category": "ocr", "outcome": "failure", "employeeFiltered": True,
    }
    record, = report["requests"]
    assert record["requestId"] == "fixture-export-ocr"
    assert record["summary"]["category"] == "ocr"
    assert len(record["events"]) == 53
    assert [event["durationMs"] for event in record["events"][:-1]] == list(range(52))
    assert record["events"][-1]["ocrStages"][0]["durationMs"] == 3000
    assert record["events"][-1]["sourceRequestId"] == "fixture-source"
    assert "_employeeKey" not in response.text
    assert "fixture-employee" not in response.text
    assert "FIXTURE_FOREIGN" not in response.text
    assert not report["eventLimitReached"] and not report["requestLimitReached"]

    exact = client.post(EXPORT, headers=csrf, json={
        "scope": "request", "requestId": "fixture-export-ocr",
    }).json()["data"]
    assert exact["requests"] == [{
        "requestId": "fixture-export-ocr", "events": record["events"],
    }]
    foreign = client.post(EXPORT, headers=csrf, json={
        "scope": "request", "requestId": "fixture-only-foreign",
    }).json()["data"]
    assert foreign["requests"] == []
    invalid = client.post(EXPORT, headers=csrf, json={
        "scope": "request", "requestId": "invalid / request",
    })
    assert invalid.status_code == 422
    paged = client.post(EXPORT, headers=csrf, json={"scope": "requests", "cursor": {}})
    assert paged.status_code == 422


def test_export_marks_limits_and_keeps_system_recovery_and_audit(client_factory, monkeypatch):
    from app.core import request_diagnostics

    monkeypatch.setattr(request_diagnostics, "_EXPORT_REQUESTS", 2)
    monkeypatch.setattr(request_diagnostics, "_EXPORT_EVENTS", 3)
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    state = client.app.state
    logs = state.request_diagnostics
    corp = state.settings.dingtalk_corp_id
    now = time()
    for group in range(4):
        for event in range(2):
            logs.enqueue(corp, f"fixture-export-{group}", {"kind": "http", "status": 500},
                         observed_at=now - 80 + 2 * group + event)
    report = client.post(EXPORT, headers=csrf, json={"scope": "requests"}).json()["data"]
    assert report["requestLimitReached"] and report["eventLimitReached"]
    assert [item["requestId"] for item in report["requests"]] == [
        "fixture-export-3", "fixture-export-2",
    ]
    assert [len(item["events"]) for item in report["requests"]] == [2, 1]

    logs.observe_system(SystemIssue.OA_WORKER_POLL, failed=True, observed_at=now - 40)
    for year in range(2097, 2100):
        logs.observe_system(
            SystemIssue.CALENDAR_FETCH, subject=year, failed=True, reason="network",
            observed_at=now - 25,
        )
        logs.observe_system(
            SystemIssue.CALENDAR_FETCH, subject=year, failed=False, observed_at=now - 10,
        )
    system = client.post(EXPORT, headers=csrf, json={"scope": "system", "hours": 1})
    assert system.status_code == 200, system.text
    report = system.json()["data"]
    assert report["eventLimitReached"]
    assert len(report["systemEvents"]) == 3
    assert report["systemEvents"][0]["reason"] == "network"
    assert report["systemEvents"][0]["resolvedAt"]
    with logs._database_lock, logs._database() as database:
        rows = database.execute(
            "SELECT view, matches FROM diagnostic_browse_audit WHERE view LIKE 'export_%' "
            "ORDER BY id",
        ).fetchall()
    assert rows == [("export_requests", 3), ("export_system", 3)]


def test_saved_general_approval_diagnostics_retain_only_safe_reasons(client_factory, monkeypatch):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    failures = [
        {"processInstanceId": f"sensitive-id-{i}", "code": code, "message": "sensitive-message"}
        for i, code in enumerate((
            "DINGTALK_REQUEST_TIMEOUT", "DINGTALK_API_QUOTA_EXCEEDED",
            "GENERAL_APPROVAL_DETAIL_READ_DEFERRED", "sensitive-unmapped-code",
        ))
    ]
    monkeypatch.setattr(
        "app.api.reimbursements.read_general_approval_summaries",
        AsyncMock(side_effect=[([{"title": "sensitive-title"}], failures), ([], [])]),
    )
    url = "/api/reimbursements/drafts/sensitive-draft/general-approvals"
    partial = client.get(url)
    assert partial.status_code == 200
    assert partial.json()["failures"] == failures
    complete = client.get(url)
    assert complete.status_code == 200
    result = client.post(
        LIST, headers=csrf, json={"category": "approvals", "outcome": "all"},
    )
    assert "sensitive-" not in result.text
    success, warning = result.json()["data"]["items"]
    assert success["requestId"] == complete.headers["X-Request-ID"]
    assert success["outcome"] == "success"
    assert "incompleteReasons" not in success
    assert warning["requestId"] == partial.json()["requestId"]
    assert warning["outcome"] == "warning"
    assert warning["incompleteReasons"] == ["detail", "quota", "timeout"]


@pytest.mark.parametrize("kind,category", [
    ("excel", "excel"), ("bundle", "files"), ("sensitive-unknown-kind", "other"),
])
def test_preview_diagnostics_use_only_known_kinds_and_keep_route_template(
    client_factory, kind, category,
):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    preview = client.post(
        f"/api/reimbursements/drafts/sensitive-draft/attachment-preview/{kind}",
        headers=csrf, json={"expectedRevision": 1},
    )
    assert preview.status_code >= 400
    result = client.post(
        EXPORT, headers=csrf,
        json={"scope": "requests", "category": category, "outcome": "failure"},
    )
    assert "sensitive-" not in result.text
    record, = result.json()["data"]["requests"]
    assert record["requestId"] == preview.headers["X-Request-ID"]
    summary = record["summary"]
    assert summary["category"] == category
    assert summary["operation"] == "/api/reimbursements/drafts/{draft_id}/attachment-preview/{kind}"
    assert "_previewKind" not in result.text


def test_lists_latest_request_outcomes_only_for_the_current_company(client_factory):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    state = client.app.state
    logs = state.request_diagnostics
    corp = state.settings.dingtalk_corp_id
    logs.enqueue("foreign-corp", "foreign-request", {"kind": "http", "status": 500})
    logs.enqueue(corp, "fixture-ocr", {"kind": "dingtalk", "status": 200})
    logs.enqueue(corp, "fixture-ocr", {
        "kind": "http", "operation": "/api/reimbursements/drafts/{draft_id}/files/{file_id}/ocr",
        "method": "POST", "status": 200, "errorCode": "OCR_TIMEOUT",
    })
    logs.enqueue(corp, "fixture-approval", {
        "kind": "http", "operation": "/api/oa/general-approvals",
        "status": 200, "incompleteReasons": ["detail", "timeout"],
    })
    logs.enqueue(corp, "oa-fixture-pending", {
        "kind": "oa", "operation": "worker_transition", "phase": "MANUAL_REVIEW",
    })
    logs.enqueue(corp, "fixture-success", {
        "kind": "http", "operation": "/api/admin/settings", "status": 200,
    })
    logs.enqueue(corp, "fixture-submit", {
        "kind": "http", "operation": "/api/oa/reimbursements/{draft_id}/submit", "status": 202,
    })
    logs.enqueue(corp, "fixture-diagnostic-browse", {
        "kind": "http", "operation": LIST, "status": 503,
    })
    logs.enqueue(corp, "fixture-diagnostic-browse", {
        "kind": "dingtalk", "operation": "employee_read", "status": 503,
    })
    response = client.post(LIST, headers=csrf, json={})
    assert response.headers["Cache-Control"] == "no-store"
    assert [(row["requestId"], row["outcome"]) for row in response.json()["data"]["items"]] == [
        ("oa-fixture-pending", "warning"),
        ("fixture-approval", "warning"),
        ("fixture-ocr", "failure"),
    ]
    filtered = client.post(LIST, headers=csrf, json={"category": "settings", "outcome": "all"})
    assert [row["requestId"] for row in filtered.json()["data"]["items"]] == ["fixture-success"]
    accepted = client.post(LIST, headers=csrf, json={"category": "oa", "outcome": "processing"})
    assert [row["requestId"] for row in accepted.json()["data"]["items"]] == ["fixture-submit"]
    assert client.post(LIST, headers=csrf, json={"hours": 999}).status_code == 422


def test_employee_filter_matches_the_authenticated_actor_and_excludes_legacy_and_foreign(
    client_factory,
):
    user = "fixture-authenticated-employee"
    client = client_factory(auth_mock_enabled=True, auth_mock_user_id=user, admin_user_ids=user)
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    assert client.get(
        "/api/admin/settings", headers={"X-Request-ID": "fixture-member-request"},
    ).status_code == 200
    state = client.app.state
    logs = state.request_diagnostics
    corp = state.settings.dingtalk_corp_id
    fields = {"kind": "oa", "operation": "worker_transition", "phase": "SUBMITTED"}
    logs.enqueue(corp, "fixture-member-oa", fields, employee_id=user)
    logs.enqueue(corp, "fixture-other-user", fields, employee_id="fixture-other-employee")
    logs.enqueue("foreign-corp", "fixture-foreign", fields, employee_id=user)
    logs.enqueue(corp, "fixture-legacy", fields)

    response = client.post(LIST, headers=csrf, json={"employeeId": user, "outcome": "all"})
    assert response.status_code == 200
    identifiers = {row["requestId"] for row in response.json()["data"]["items"]}
    assert {"fixture-member-request", "fixture-member-oa"} <= identifiers
    assert identifiers.isdisjoint({"fixture-other-user", "fixture-foreign", "fixture-legacy"})
    assert "_employeeKey" not in response.text and user not in response.text
    timeline = client.post(SEARCH, headers=csrf, json={"requestId": "fixture-member-oa"})
    assert timeline.json()["data"]["latest"]["phase"] == "SUBMITTED"
    assert "_employeeKey" not in timeline.text and user not in timeline.text
    assert client.post(LIST, headers=csrf, json={"employeeId": "  "}).status_code == 422
    with sqlite3.connect(state.database_engine.url.database + ".request-diagnostics.db") as db:
        payloads = " ".join(row[0] for row in db.execute("SELECT payload FROM request_events"))
        audit_rows = db.execute("SELECT filters FROM diagnostic_browse_audit")
        filters = " ".join(row[0] for row in audit_rows)
    assert user not in payloads and user not in filters
    assert "_employeeKey" in payloads


def test_local_employee_lookup_escapes_like_metacharacters(client_factory, monkeypatch):
    client = client_factory(
        auth_mock_enabled=True, admin_user_ids="mock-user", auth_mock_user_name="本地合成员工",
    )
    monkeypatch.setattr(
        client.app.state.dingtalk_service, "search_employee_entries", AsyncMock(return_value=[]),
    )
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    matched = client.post(EMPLOYEES, headers=csrf, json={"query": "合成员工"})
    assert matched.headers["Cache-Control"] == "no-store"
    assert matched.json()["data"]["items"] == [
        {"id": "mock-user", "name": "本地合成员工", "departmentNames": ["测试部门"]},
    ]
    absent = client.post(EMPLOYEES, headers=csrf, json={"query": "%_ nonexistent"})
    assert absent.json()["data"]["items"] == []


def test_employee_lookup_merges_directory_and_local_candidates(client_factory, monkeypatch):
    client = client_factory(
        auth_mock_enabled=True, admin_user_ids="mock-user", auth_mock_user_name="本地合成员工",
    )
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    directory = AsyncMock(return_value=[
        {
            "userId": "fixture-directory-only",
            "name": "合成员工甲",
            "departmentNames": ["合成工程组"],
        },
        {"userId": "mock-user", "name": "合成员工乙", "departmentNames": ["合成运营组"]},
    ])
    monkeypatch.setattr(client.app.state.dingtalk_service, "search_employee_entries", directory)

    response = client.post(EMPLOYEES, headers=csrf, json={"query": "合成员工"})

    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    directory.assert_awaited_once_with("合成员工")
    assert response.json()["data"] == {"items": [
        {"id": "fixture-directory-only", "name": "合成员工甲", "departmentNames": ["合成工程组"]},
        {"id": "mock-user", "name": "合成员工乙", "departmentNames": ["合成运营组"]},
    ]}


@pytest.mark.parametrize("failure", [
    ApiError("REIMBURSEMENT_EMPLOYEE_SEARCH_UNAVAILABLE", "fixture missing permission", 403),
    TimeoutError(),
])
def test_employee_lookup_keeps_local_results_when_directory_is_unavailable(
    client_factory, monkeypatch, failure,
):
    client = client_factory(
        auth_mock_enabled=True, admin_user_ids="mock-user", auth_mock_user_name="本地合成员工",
    )
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    directory = AsyncMock(side_effect=failure)
    monkeypatch.setattr(client.app.state.dingtalk_service, "search_employee_entries", directory)

    local = client.post(EMPLOYEES, headers=csrf, json={"query": "合成员工"})
    assert local.status_code == 200
    assert local.json()["data"] == {
        "items": [{"id": "mock-user", "name": "本地合成员工", "departmentNames": ["测试部门"]}],
        "warning": "暂时无法查询钉钉通讯录。当前显示本地候选。",
    }
    absent = client.post(EMPLOYEES, headers=csrf, json={"query": "合成未命中"})
    assert absent.status_code == 200
    assert absent.json()["data"]["items"] == []
    assert "完整 userId" in absent.json()["data"]["warning"]


def test_employee_lookup_rechecks_admin_after_directory_search(client_factory, monkeypatch):
    user_id = "fixture-granted-admin"
    client = client_factory(auth_mock_enabled=True, auth_mock_user_id=user_id, admin_user_ids="")
    state = client.app.state
    key = _admin_user_key(state.settings.dingtalk_corp_id)
    with state.database_session_factory() as database:
        database.merge(Setting(key=key, value='["fixture-granted-admin"]'))
        database.commit()
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}

    async def during_search(_query):
        with state.database_session_factory() as database:
            database.merge(Setting(key=key, value="[]"))
            database.commit()
        return [{"userId": "fixture-directory-only", "name": "合成员工", "departmentNames": []}]

    monkeypatch.setattr(state.dingtalk_service, "search_employee_entries", during_search)
    response = client.post(EMPLOYEES, headers=csrf, json={"query": "合成员工"})
    assert response.status_code == 403
    assert "fixture-directory-only" not in response.text


def test_employee_lookup_uses_departments_from_latest_active_session(client_factory, monkeypatch):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    state = client.app.state
    directory = AsyncMock(return_value=[])
    monkeypatch.setattr(state.dingtalk_service, "search_employee_entries", directory)
    user_id = "fixture-multi-session-employee"
    with state.database_session_factory() as database:
        for departments in (
            (DepartmentIdentity("201", "旧部门"),),
            (
                DepartmentIdentity("202", "合成项目组"),
                DepartmentIdentity("203", "合成支持组"),
                DepartmentIdentity("204", "合成项目组"),
            ),
        ):
            create_session(
                database, state.settings,
                DingTalkIdentity(
                    user_id=user_id, union_id="fixture-union",
                    name="合成多会话员工", departments=departments,
                ),
                None,
            )

    response = client.post(EMPLOYEES, headers=csrf, json={"query": "多会话员工"})
    assert response.status_code == 200, response.text
    assert response.json()["data"]["items"] == [{
        "id": user_id, "name": "合成多会话员工",
        "departmentNames": ["合成项目组", "合成支持组"],
    }]


def test_exact_employee_id_finds_logs_without_an_active_session(client_factory, monkeypatch):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    state = client.app.state
    directory = AsyncMock(return_value=[])
    monkeypatch.setattr(state.dingtalk_service, "search_employee_entries", directory)
    logs = state.request_diagnostics
    corp = state.settings.dingtalk_corp_id
    fields = {"kind": "http", "status": 500}
    user_id = "fixture-signed-out"
    logs.enqueue(corp, "fixture-retained-request", fields, employee_id=user_id)
    logs.enqueue("foreign-corp", "fixture-foreign-request", fields, employee_id="fixture-foreign")
    logs.enqueue(corp, "fixture-expired-request", fields, employee_id="fixture-expired",
                 observed_at=time() - 15 * 24 * 3600)

    response = client.post(EMPLOYEES, headers=csrf, json={"query": f" {user_id} "})
    assert response.status_code == 200, response.text
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json()["data"]["items"] == [{
        "id": user_id, "name": user_id, "departmentNames": [],
    }]
    assert "_employeeKey" not in response.text
    directory.assert_not_awaited()

    for query in ["fixture-signed", "fixture-foreign", "fixture-expired", "啊"]:
        response = client.post(EMPLOYEES, headers=csrf, json={"query": query})
        assert response.status_code == 200, response.text
        assert response.json()["data"]["items"] == []
    requests = client.post(LIST, headers=csrf, json={"employeeId": user_id}).json()["data"]["items"]
    assert [request["requestId"] for request in requests] == ["fixture-retained-request"]


def test_local_employee_matches_survive_log_index_failure(client_factory, monkeypatch):
    client = client_factory(
        auth_mock_enabled=True, admin_user_ids="mock-user", auth_mock_user_name="本地合成员工",
    )
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    logs = client.app.state.request_diagnostics
    monkeypatch.setattr(
        client.app.state.dingtalk_service, "search_employee_entries", AsyncMock(return_value=[]),
    )
    monkeypatch.setattr(logs, "has_employee_logs", Mock(side_effect=sqlite3.OperationalError))
    found = client.post(EMPLOYEES, headers=csrf, json={"query": "合成员工"})
    assert found.status_code == 200
    assert found.json()["data"]["items"] == [
        {"id": "mock-user", "name": "本地合成员工", "departmentNames": ["测试部门"]},
    ]
    unavailable = client.post(EMPLOYEES, headers=csrf, json={"query": "fixture-signed-out"})
    assert unavailable.status_code == 503
    assert unavailable.json()["error"]["code"] == "REQUEST_LOG_EMPLOYEES_UNAVAILABLE"


def test_list_cursor_keeps_request_summaries_on_the_same_snapshot(client_factory):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    state = client.app.state
    logs = state.request_diagnostics
    corp = state.settings.dingtalk_corp_id
    for index in range(51):
        logs.enqueue(corp, f"oa-fixture-{index}", {
            "kind": "oa", "operation": "worker_transition", "phase": "MANUAL_REVIEW",
        })
    first = client.post(LIST, headers=csrf, json={}).json()["data"]
    assert len(first["items"]) == 50
    logs.enqueue(corp, "oa-fixture-0", {
        "kind": "oa", "operation": "worker_transition", "phase": "SUBMITTED",
    })
    second = client.post(LIST, headers=csrf, json={"cursor": first["nextCursor"]}).json()["data"]
    assert [row["requestId"] for row in second["items"]] == ["oa-fixture-0"]
    assert second["items"][0]["outcome"] == "warning"
    assert second["nextCursor"] is None


def test_system_events_merge_and_recover_across_restart_and_keep_browse_audit(client_factory):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    state = client.app.state
    logs = state.request_diagnostics
    logs.observe_system(SystemIssue.CALENDAR_FETCH, failed=True, subject=2027, reason="network")
    logs.observe_system(
        SystemIssue.CALENDAR_FETCH, failed=True, subject=2027, reason="rate_limited",
    )
    logs.observe_system(SystemIssue.CALENDAR_FETCH, failed=True, subject=2028, reason="network")
    logs.flush()
    restarted = RequestDiagnostics(state.database_engine.url.database)
    restarted.observe_system(SystemIssue.CALENDAR_FETCH, failed=False, subject=2027)
    restarted.flush()
    response = client.post(SYSTEM, headers=csrf, json={})
    assert response.headers["Cache-Control"] == "no-store"
    events = {event["year"]: event for event in response.json()["data"]["items"]}
    assert events[2028]["resolvedAt"] is None
    assert events[2027]["occurrences"] == 2
    assert events[2027]["reason"] == "rate_limited"
    assert events[2027]["firstAt"] <= events[2027]["lastAt"] <= events[2027]["resolvedAt"]
    path = state.database_engine.url.database + ".request-diagnostics.db"
    with sqlite3.connect(path) as database:
        assert database.execute(
            "SELECT corp_id, view, matches FROM diagnostic_browse_audit"
        ).fetchall() == [(state.settings.dingtalk_corp_id, "system", 2)]
