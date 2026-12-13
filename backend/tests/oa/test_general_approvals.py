from __future__ import annotations

import asyncio
import json
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

import pytest

from app.core.errors import ApiError
from app.integrations.dingtalk.client import DingTalkOpenAPIError
from app.integrations.dingtalk.workflow import (
    WorkflowApprovalSummary,
    WorkflowInstanceIdPage,
    WorkflowVisibleTemplate,
)
from app.services.oa import general_approvals
from app.services.oa.general_approvals import find_general_approvals
from tests.conftest import mock_login


def test_signed_cursor_with_accumulated_failures_fits_route_limit():
    position = general_approvals.ApprovalSearchPosition(
        window_index=3,
        page_token=2**63 - 1,
        partial=True,
        incomplete_reasons=(
            "busy", "connection", "detail", "directory", "directoryLimit",
            "list", "pagination", "timeout",
        ),
        expires_at=1_999_999_999,
        list_pages_read=1999,
        id_snapshot="b" * 32,
    )
    cursor = position.encode("synthetic-scope", "synthetic-secret")
    assert len(cursor) <= 320
    assert general_approvals.ApprovalSearchPosition.decode(
        cursor, "synthetic-scope", "synthetic-secret",
    ) == position


@pytest.mark.parametrize(
    ("filters", "expected_from", "expected_to", "error_code"),
    [
        ({}, "2026-10-28", "2026-11-26", None),
        ({"from": "2025-11-27", "to": "2025-12-26"}, "2025-11-27", "2025-12-26", None),
        ({"days": 30}, "2026-10-28", "2026-11-26", None),
        ({"days": 31}, None, None, "VALIDATION_ERROR"),
        ({"from": "2025-11-27", "to": "2025-12-27"}, None, None,
         "GENERAL_APPROVAL_QUERY_WINDOW_INVALID"),
        ({"from": "2025-11-26", "to": "2025-11-27"}, None, None,
         "GENERAL_APPROVAL_QUERY_WINDOW_INVALID"),
        ({"from": "2026-11-26", "to": "2026-11-27"}, None, None,
         "GENERAL_APPROVAL_QUERY_WINDOW_INVALID"),
        ({"from": "2026-11-01"}, None, None, "GENERAL_APPROVAL_QUERY_WINDOW_INVALID"),
    ],
)
def test_general_query_defaults_to_and_limits_each_search_to_30_calendar_days(
    client_factory, monkeypatch, filters, expected_from, expected_to, error_code,
):
    # UTC is still on the previous date: the default must include Shanghai today.
    class ShanghaiClock(datetime):
        @classmethod
        def now(cls, tz=None):
            fixed = datetime(2026, 11, 25, 16, 30, tzinfo=UTC)
            return fixed.astimezone(tz) if tz else fixed.replace(tzinfo=None)

    class EmptyWorkflow(SearchWorkflow):
        async def list_process_instance_ids(self, **query):
            self.list_queries.append(query)
            return WorkflowInstanceIdPage((), None)

    monkeypatch.setattr(general_approvals, "datetime", ShanghaiClock)
    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    workflow = EmptyWorkflow()
    client.app.state.dingtalk_workflow = workflow
    response = client.get("/api/oa/general-approvals", params={"processCode": "PROC-A", **filters})
    if error_code:
        assert response.status_code == 422, response.text
        assert response.json()["error"]["code"] == error_code
        assert workflow.list_queries == []
        return
    assert response.status_code == 200, response.text
    assert response.json()["data"]["complete"] is True
    shanghai = ZoneInfo("Asia/Shanghai")
    start = datetime.combine(date.fromisoformat(expected_from), time.min, shanghai)
    end = datetime.combine(date.fromisoformat(expected_to) + timedelta(days=1), time.min, shanghai)
    (query,) = workflow.list_queries
    assert query["start_time"] == int(start.timestamp() * 1000)
    assert query["end_time"] == int(end.timestamp() * 1000) - 1


class SearchWorkflow:
    """Synthetic upstream with enough records to require a signed continuation."""

    def __init__(self):
        self.templates = (WorkflowVisibleTemplate("PROC-A", "合成采购审批"),)
        self.list_queries = []
        self.active_details = 0
        self.peak_details = 0
        self.details_started = asyncio.Event()
        self.detail_gate = None

    async def list_enterprise_templates(self):
        return self.templates, True

    async def list_visible_templates(self, user_id):
        return await self.list_enterprise_templates()

    async def list_process_instance_ids(self, **query):
        self.list_queries.append(query)
        end = min(query["next_token"] + query["max_results"], 121)
        return WorkflowInstanceIdPage(
            tuple(f"synthetic-{index}" for index in range(query["next_token"], end)),
            end if end < 121 else None,
        )

    async def get_process_instance_summary(self, instance_id):
        self.active_details += 1
        self.peak_details = max(self.peak_details, self.active_details)
        if self.active_details == 4:
            self.details_started.set()
        try:
            if self.detail_gate is not None:
                await self.detail_gate.wait()
            else:
                await asyncio.sleep(0)
            return WorkflowApprovalSummary(
                instance_id=instance_id,
                title="合成采购审批",
                business_id=f"business-{instance_id}",
                originator_user_id="synthetic-employee",
                status="RUNNING",
                result=None,
                created_at="2026-11-25T10:00:00+08:00",
            )
        finally:
            self.active_details -= 1


def search_options():
    return {
        "user_id": "synthetic-employee",
        "date_range": (date(2026, 11, 25), date(2026, 11, 25)),
        "keyword": "",
        "session_id": "synthetic-session",
        "secret": "synthetic-secret",
    }


@pytest.mark.parametrize(("error_code", "reason"), [
    ("DINGTALK_RATE_LIMITED", "rate"),
    ("DINGTALK_PERMISSION_MISSING", "permission"),
    ("DINGTALK_QUERY_TIME_INVALID", "date"),
])
def test_browse_preserves_specific_failure_and_support_reference(
    client_factory, capsys, error_code, reason,
):
    class FailingWorkflow(SearchWorkflow):
        async def list_process_instance_ids(self, **query):
            self.list_queries.append(query)
            error = DingTalkOpenAPIError(http_status=403, upstream_code="SyntheticUpstreamCode")
            error.code = error_code
            raise error

    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    workflow = FailingWorkflow()
    client.app.state.dingtalk_workflow = workflow
    response = client.get(
        "/api/oa/general-approvals", params={"processCode": "PROC-A"},
        headers={"X-Request-ID": "synthetic-browse-reference"},
    )

    assert response.status_code == 200, response.text
    page = response.json()["data"]
    assert page["incompleteReasons"] == sorted(["list", reason])
    assert page["complete"] is False
    assert page["requestId"] == response.headers["X-Request-ID"] == "synthetic-browse-reference"
    assert not page.get("nextCursor")
    assert len(workflow.list_queries) == 1
    assert "SyntheticUpstreamCode" not in response.text
    logs = [json.loads(line) for line in capsys.readouterr().err.splitlines()
            if line.startswith("{")]
    assert any(
        log.get("requestId") == page["requestId"]
        and log.get("upstreamErrorCode") == "SyntheticUpstreamCode"
        for log in logs
    )


def test_browse_numbers_only_failures_from_the_current_batch(client_factory):
    class PagedFailures(SearchWorkflow):
        async def list_process_instance_ids(self, **query):
            token = query["next_token"]
            if token == 240:
                raise DingTalkOpenAPIError._quota_exceeded(
                    http_status=403, upstream_code="Forbidden.AccessDenied.ApiCountLimitForOrg",
                )
            end = token + query["max_results"]
            return WorkflowInstanceIdPage(tuple(f"synthetic-{i}" for i in range(token, end)), end)

        async def get_process_instance_summary(self, instance_id):
            if instance_id == "synthetic-0":
                raise DingTalkOpenAPIError(http_status=504, failure_kind="timeout")
            return await super().get_process_instance_summary(instance_id)

    client = client_factory(auth_mock_enabled=True, auth_mock_user_id="synthetic-employee")
    mock_login(client)
    client.app.state.dingtalk_workflow = PagedFailures()

    def read(request_id, cursor=None):
        params = {"processCode": "PROC-A"}
        if cursor:
            params["cursor"] = cursor
        response = client.get("/api/oa/general-approvals", params=params,
                              headers={"X-Request-ID": request_id})
        assert response.status_code == 200, response.text
        return response.json()["data"]

    first = read("synthetic-timeout")
    assert first["requestId"] == "synthetic-timeout"
    assert first["batchIncompleteReasons"] == ["detail", "timeout"]
    second = read("synthetic-healthy", first["nextCursor"])
    assert second["items"]
    assert second["incompleteReasons"] == ["detail", "timeout"]
    assert second["batchIncompleteReasons"] == []
    assert "requestId" not in second
    third = read("synthetic-quota", second["nextCursor"])
    assert third["requestId"] == "synthetic-quota"
    assert third["incompleteReasons"] == ["detail", "list", "quota", "timeout"]
    assert third["batchIncompleteReasons"] == ["list", "quota"]
    assert "nextCursor" not in third


@pytest.mark.asyncio
async def test_search_continues_without_database_or_template_configuration():
    workflow = SearchWorkflow()
    first = await find_general_approvals(workflow, **search_options())
    assert first["complete"] is False
    assert len(first["items"]) == 120
    cursor = first["nextCursor"]
    second = await find_general_approvals(workflow, **search_options(), cursor=cursor)
    ids = [row["processInstanceId"] for row in first["items"] + second["items"]]
    assert len(ids) == len(set(ids)) == 121
    assert second["complete"] is True
    assert "nextCursor" not in second
    assert second["incompleteReasons"] == []
    assert second["templates"] == [{"processCode": "PROC-A", "name": "合成采购审批"}]
    assert workflow.list_queries[-1]["next_token"] == 120
    assert workflow.peak_details == 4
    assert all(query["user_ids"] == ("synthetic-employee",) for query in workflow.list_queries)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "changed",
    ["session", "employee", "dates", "keyword", "category", "directory", "secret", "signature"],
)
async def test_continuation_cannot_cross_its_original_scope(changed):
    workflow = SearchWorkflow()
    page = await find_general_approvals(workflow, **search_options())
    cursor = page["nextCursor"]
    options = search_options()
    if changed == "session":
        options["session_id"] = "another-session"
    elif changed == "employee":
        options["user_id"] = "another-employee"
    elif changed == "dates":
        options["date_range"] = (date(2026, 11, 24), date(2026, 11, 25))
    elif changed == "keyword":
        options["keyword"] = "采购"
    elif changed == "category":
        options["process_code"] = "PROC-A"
    elif changed == "directory":
        workflow.templates += (WorkflowVisibleTemplate("PROC-B", "合成外出审批"),)
    elif changed == "secret":
        options["secret"] = "another-secret"
    else:
        cursor += "tampered"
    previous_queries = len(workflow.list_queries)
    with pytest.raises(ApiError) as failure:
        await find_general_approvals(workflow, **options, cursor=cursor)
    assert failure.value.code == "GENERAL_APPROVAL_SEARCH_CURSOR_INVALID"
    assert len(workflow.list_queries) == previous_queries


@pytest.mark.asyncio
async def test_canceling_search_cancels_all_pending_detail_reads():
    workflow = SearchWorkflow()
    workflow.detail_gate = asyncio.Event()
    task = asyncio.create_task(find_general_approvals(workflow, **search_options()))
    try:
        await asyncio.wait_for(workflow.details_started.wait(), timeout=2)
        assert workflow.active_details == 4
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert workflow.active_details == 0
    assert workflow.peak_details == 4


@pytest.mark.asyncio
async def test_continuation_without_expiry_requires_a_restart():
    # Issued before cursor deadlines and refresh generations were signed.
    cursor = (
        "WzAsIDAsIDEyMCwgZmFsc2UsIFtdXQ."
        "71589cf8f5270ae2a645cf0afca5f4a3f5300cc0e23a567871e1b17c54a019dd"
    )
    workflow = SearchWorkflow()
    options = search_options()
    with pytest.raises(ApiError) as error:
        await find_general_approvals(workflow, **options, cursor=cursor)
    assert error.value.code == "GENERAL_APPROVAL_SEARCH_CURSOR_INVALID"
    assert not workflow.list_queries
    first = await find_general_approvals(workflow, **options)
    assert len(first["items"]) == 120
    assert workflow.list_queries[0]["next_token"] == 0
    last = await find_general_approvals(workflow, **options, cursor=first["nextCursor"])
    assert last["complete"] is True
    assert [item["processInstanceId"] for item in last["items"]] == ["synthetic-120"]
