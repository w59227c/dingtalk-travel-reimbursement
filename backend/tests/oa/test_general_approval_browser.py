from __future__ import annotations

import asyncio
import io
import json
import logging
from dataclasses import replace

import httpx
import pytest

from app.core.errors import ApiError
from app.core.logging import JsonFormatter
from app.core.request_id import bind_request_id, reset_request_id
from app.integrations.dingtalk.client import DingTalkOpenAPIClient
from app.integrations.dingtalk.workflow import (
    DingTalkWorkflowClient,
    WorkflowInstanceIdPage,
    WorkflowTemplateDirectoryInterrupted,
    WorkflowVisibleTemplate,
    template_directory_limit_error,
)
from app.models.session import UserSession
from app.services.oa.general_approval_browser import GeneralApprovalBrowser
from app.services.oa.general_approvals import verify_general_approvals
from tests.conftest import mock_login
from tests.oa.test_general_approvals import SearchWorkflow
from tests.oa.test_general_approvals import search_options as broad_search_options


def search_options():
    return {**broad_search_options(), "process_code": "PROC-A"}


class CountingWorkflow(SearchWorkflow):
    def __init__(self):
        super().__init__()
        self.directory_reads = 0
        self.detail_reads = 0
        self.fail_details = False

    async def list_enterprise_templates(self):
        self.directory_reads += 1
        return await super().list_enterprise_templates()

    async def get_process_instance_summary(self, instance_id):
        self.detail_reads += 1
        if self.fail_details:
            raise ApiError("SYNTHETIC_FAILURE", "合成失败", 503)
        return await super().get_process_instance_summary(instance_id)


class BudgetWorkflow(CountingWorkflow):
    def __init__(self):
        super().__init__()
        self.templates = tuple(
            WorkflowVisibleTemplate(f"PROC-{i:02}", f"合成模板 {i}") for i in range(47)
        )
        self.employee = "synthetic-employee"
        self.title = "合成审批"

    async def list_process_instance_ids(self, **query):
        if query["process_code"] != "PROC-00":
            self.list_queries.append(query)
            return WorkflowInstanceIdPage((), None)
        return await SearchWorkflow.list_process_instance_ids(self, **query)

    async def get_process_instance_summary(self, instance_id):
        item = await super().get_process_instance_summary(instance_id)
        return replace(item, originator_user_id=self.employee, title=self.title)


async def scan(browser, workflow, options, **first_page_options):
    result = []
    page = await browser.find(workflow, **options, **first_page_options)
    while True:
        result.append(page)
        if "nextCursor" not in page:
            assert page["complete"] is True
            return result
        page = await browser.find(workflow, **options, cursor=page["nextCursor"])


@pytest.mark.asyncio
async def test_same_employee_new_session_reuses_only_directory_and_owned_summaries():
    workflow = BudgetWorkflow()
    browser = GeneralApprovalBrowser()
    options = {**search_options(), "process_code": "PROC-00"}
    first = await scan(browser, workflow, options)
    assert workflow.directory_reads + len(workflow.list_queries) + workflow.detail_reads == 129

    second = await scan(browser, workflow, {**options, "session_id": "another-session"})
    assert workflow.directory_reads == 1
    assert workflow.detail_reads == 121
    assert len(workflow.list_queries) == 14  # Only the selected template is searched.
    assert all(page["reused"] for page in second)
    assert [row for p in first for row in p["items"]] == [
        row for p in second for row in p["items"]
    ]
    with pytest.raises(ApiError) as error:
        await browser.find(
            workflow, **{**options, "session_id": "third-session"},
            cursor=first[0]["nextCursor"],
        )
    assert error.value.code == "GENERAL_APPROVAL_SEARCH_CURSOR_INVALID"
    await verify_general_approvals(
        workflow, user_id=options["user_id"], instance_ids=["synthetic-0"],
    )
    assert workflow.detail_reads == 122


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["user_id", "application_scope", "secret"])
async def test_shared_reads_preserve_employee_and_application_isolation(field):
    workflow = BudgetWorkflow()
    browser = GeneralApprovalBrowser()
    options = {**search_options(), "process_code": "PROC-00",
               "application_scope": "synthetic-application"}
    await scan(browser, workflow, options)
    options[field] += "changed"
    if field == "user_id":
        workflow.employee = options[field]
    await scan(browser, workflow, options)
    assert workflow.detail_reads == 242
    assert workflow.directory_reads == 2


@pytest.mark.asyncio
async def test_shared_summary_cannot_be_extended_by_a_new_session_page_cache():
    clock = [0.0]
    workflow = BudgetWorkflow()
    browser = GeneralApprovalBrowser(clock=lambda: clock[0])
    options = {**search_options(), "process_code": "PROC-00"}
    await scan(browser, workflow, options)
    clock[0] = 299
    second_session = {**options, "session_id": "second-session"}
    await scan(browser, workflow, second_session)
    assert workflow.detail_reads == 121
    clock[0] = 301
    workflow.title = "合成新内容"
    pages = await scan(browser, workflow, second_session)
    assert workflow.directory_reads == 2
    assert workflow.detail_reads == 242
    assert {row["title"] for page in pages for row in page["items"]} == {"合成新内容"}
    assert not any(page["reused"] for page in pages)


@pytest.mark.asyncio
async def test_refresh_bypasses_shared_data_for_all_pages_and_invalidates_other_session_pages():
    workflow = BudgetWorkflow()
    browser = GeneralApprovalBrowser()
    options = {**search_options(), "process_code": "PROC-00"}
    await scan(browser, workflow, options)
    workflow.title = "合成刷新内容"
    refreshed = await scan(
        browser, workflow, {**options, "session_id": "second-session"}, refresh=True,
    )
    assert workflow.directory_reads == 2
    assert workflow.detail_reads == 242
    assert not any(page["reused"] for page in refreshed)
    original_session = await scan(browser, workflow, options)
    assert workflow.detail_reads == 242
    assert all(page["reused"] for page in original_session)
    assert {row["title"] for page in original_session for row in page["items"]} == {"合成刷新内容"}


@pytest.mark.asyncio
async def test_new_dates_reuse_summaries_but_explicit_refresh_keeps_failures_real():
    workflow = BudgetWorkflow()
    browser = GeneralApprovalBrowser()
    options = {**search_options(), "process_code": "PROC-00"}
    await scan(browser, workflow, options)
    options["date_range"] = (options["date_range"][0].replace(day=20), options["date_range"][1])
    await scan(browser, workflow, options)
    assert workflow.detail_reads == 121
    workflow.fail_details = True
    failed = await browser.find(workflow, **options, refresh=True)
    assert failed["items"] == []
    assert failed["complete"] is False
    assert "detail" in failed["incompleteReasons"]
    assert failed["reused"] is False


@pytest.mark.asyncio
async def test_foreign_and_mismatched_summaries_are_not_cached_for_employee():
    workflow = BudgetWorkflow()
    workflow.employee = "another-employee"
    browser = GeneralApprovalBrowser()
    options = {**search_options(), "process_code": "PROC-00"}
    pages = await scan(browser, workflow, options)
    assert not any(page["items"] for page in pages)
    workflow.employee = options["user_id"]
    recovered = await scan(browser, workflow, {**options, "session_id": "second-session"})
    assert sum(len(page["items"]) for page in recovered) == 121
    assert workflow.detail_reads == 242


@pytest.mark.asyncio
async def test_incomplete_directory_is_read_again_without_hiding_its_failure():
    class PartialDirectoryWorkflow(BudgetWorkflow):
        complete = False

        async def list_enterprise_templates(self):
            self.directory_reads += 1
            return self.templates, self.complete

    workflow = PartialDirectoryWorkflow()
    browser = GeneralApprovalBrowser()
    options = {**search_options(), "process_code": "PROC-00"}
    failed = await browser.find(workflow, **options)
    assert "directory" in failed["incompleteReasons"]
    assert failed["complete"] is False
    workflow.complete = True
    recovered = await scan(browser, workflow, {**options, "session_id": "second-session"})
    assert not any(page["incompleteReasons"] for page in recovered)
    assert workflow.directory_reads == 2
    assert workflow.detail_reads == 121


@pytest.mark.asyncio
async def test_capped_directory_continues_with_known_category_without_rereading_directory():
    class CappedDirectoryWorkflow(BudgetWorkflow):
        async def list_enterprise_templates(self):
            self.directory_reads += 1
            raise WorkflowTemplateDirectoryInterrupted(
                self.templates[:1], template_directory_limit_error(),
            )

    workflow = CappedDirectoryWorkflow()
    browser = GeneralApprovalBrowser()
    options = {**search_options(), "process_code": "PROC-00"}
    directory = await browser.find(workflow, **{**options, "process_code": ""})
    assert directory["templates"] == [{"processCode": "PROC-00", "name": "合成模板 0"}]
    assert directory["batchIncompleteReasons"] == ["directoryLimit"]
    assert directory["complete"] is False
    first = await browser.find(workflow, **options)
    assert first["batchIncompleteReasons"] == ["directoryLimit"]
    last = await browser.find(workflow, **options, cursor=first["nextCursor"])
    assert last["incompleteReasons"] == ["directoryLimit"]
    assert last["batchIncompleteReasons"] == []
    assert last["complete"] is False
    assert "nextCursor" not in last
    assert len(first["items"]) + len(last["items"]) == 121
    assert workflow.directory_reads == 2  # Initial discovery and the selected scan.


@pytest.mark.asyncio
async def test_expired_cursor_from_capped_directory_can_restart_the_same_category():
    class CappedDirectoryWorkflow(BudgetWorkflow):
        async def list_enterprise_templates(self):
            self.directory_reads += 1
            raise WorkflowTemplateDirectoryInterrupted(
                self.templates[:1], template_directory_limit_error(),
            )

    clock = [0.0]
    workflow = CappedDirectoryWorkflow()
    browser = GeneralApprovalBrowser(clock=lambda: clock[0], cursor_clock=lambda: clock[0])
    options = {**search_options(), "process_code": "PROC-00"}
    first = await browser.find(workflow, **options)
    assert len(first["items"]) == 120
    list_reads = len(workflow.list_queries)
    clock[0] = 301
    with pytest.raises(ApiError) as caught:
        await browser.find(workflow, **options, cursor=first["nextCursor"])
    assert caught.value.code == "GENERAL_APPROVAL_SEARCH_CURSOR_EXPIRED"
    assert workflow.directory_reads == 1
    assert len(workflow.list_queries) == list_reads
    restarted = await browser.find(workflow, **options)
    assert restarted["items"] == first["items"]
    assert restarted["nextCursor"] != first["nextCursor"]
    assert workflow.directory_reads == 2


@pytest.mark.asyncio
async def test_incomplete_directory_missing_selected_category_is_temporary_on_refresh():
    class MissingCategoryWorkflow(CountingWorkflow):
        incomplete = False

        async def list_enterprise_templates(self):
            return ((), False) if self.incomplete else (self.templates, True)

    workflow = MissingCategoryWorkflow()
    browser = GeneralApprovalBrowser()
    options = search_options()
    assert (await browser.find(workflow, **options))["items"]
    baseline = len(workflow.list_queries)
    workflow.incomplete = True
    with pytest.raises(ApiError) as failure:
        await browser.find(workflow, **options, refresh=True)
    assert failure.value.status_code == 503
    assert failure.value.code == "GENERAL_APPROVAL_SEARCH_DIRECTORY_UNAVAILABLE"
    assert len(workflow.list_queries) == baseline
    workflow.incomplete = False
    assert (await browser.find(workflow, **options, refresh=True))["items"]


@pytest.mark.asyncio
async def test_shared_normalized_detail_failure_links_follower_to_raw_error(settings_factory):
    detail_started = asyncio.Event()
    release_detail = asyncio.Event()
    list_calls = 0
    detail_calls = 0

    async def handler(request):
        nonlocal detail_calls
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "synthetic-token"})
        detail_calls += 1
        detail_started.set()
        await release_detail.wait()
        return httpx.Response(200, json={"success": False, "code": "SyntheticBusinessFailure"})

    class SharedWorkflow(DingTalkWorkflowClient):
        async def list_visible_templates(self, user_id):
            return (WorkflowVisibleTemplate("PROC-A", "合成审批"),), True

        async def list_process_instance_ids(self, **query):
            nonlocal list_calls
            list_calls += 1
            return WorkflowInstanceIdPage(("synthetic-detail",), None)

    client = DingTalkOpenAPIClient(settings_factory(), transport=httpx.MockTransport(handler))
    workflow = SharedWorkflow(client)
    browser = GeneralApprovalBrowser()
    output = io.StringIO()
    capture = logging.StreamHandler(output)
    capture.setFormatter(JsonFormatter())
    logger = logging.getLogger("app")
    logger.addHandler(capture)

    async def read(request_id):
        token = bind_request_id(request_id)
        try:
            return await browser.find(workflow, **{**search_options(), "session_id": request_id})
        finally:
            reset_request_id(token)

    leader = asyncio.create_task(read("synthetic-leader"))
    follower = None
    try:
        await asyncio.wait_for(detail_started.wait(), 2)
        follower = asyncio.create_task(read("synthetic-follower"))
        for _ in range(20):
            await asyncio.sleep(0)
        assert list_calls == 2
        release_detail.set()
        results = await asyncio.gather(leader, follower)
        assert all(result["incompleteReasons"] == ["detail"] for result in results)
        assert detail_calls == 1
        messages = [json.loads(line) for line in output.getvalue().splitlines()]
        assert any(message.get("requestId") == "synthetic-leader"
                   and message.get("upstreamErrorCode") == "SyntheticBusinessFailure"
                   for message in messages)
        assert any(message.get("requestId") == "synthetic-follower"
                   and message.get("sourceRequestId") == "synthetic-leader"
                   for message in messages)
    finally:
        release_detail.set()
        await asyncio.gather(*(task for task in (leader, follower) if task), return_exceptions=True)
        logger.removeHandler(capture)
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("refresh", [False, True])
@pytest.mark.parametrize("expired", [False, True])
async def test_partial_retry_reuses_only_still_valid_successes(refresh, expired):
    class OneFailureWorkflow(BudgetWorkflow):
        fail_one = True

        async def list_process_instance_ids(self, **query):
            page = await super().list_process_instance_ids(**query)
            if query["next_token"] == 100:
                return WorkflowInstanceIdPage(page.instance_ids, None)
            return page

        async def get_process_instance_summary(self, instance_id):
            if self.fail_one and instance_id == "synthetic-0":
                self.detail_reads += 1
                raise ApiError("SYNTHETIC_FAILURE", "合成读取失败", 503)
            return await super().get_process_instance_summary(instance_id)

    workflow = OneFailureWorkflow()
    clock = [0.0]
    browser = GeneralApprovalBrowser(clock=lambda: clock[0])
    options = {**search_options(), "process_code": "PROC-00"}
    failed = await browser.find(workflow, **options, refresh=refresh)
    assert "detail" in failed["incompleteReasons"]
    assert (workflow.directory_reads, len(workflow.list_queries), workflow.detail_reads) == (
        1, 6, 120,
    )
    workflow.fail_one = False
    if expired:
        clock[0] = 301.0
    recovered = await browser.find(workflow, **options)
    assert recovered["incompleteReasons"] == []
    assert len(recovered["items"]) == 120
    assert (workflow.directory_reads, len(workflow.list_queries), workflow.detail_reads) == (
        (2, 12, 240) if expired else (1, 6, 121)
    )
    assert recovered["reused"] is not expired
    explicitly_refreshed = await browser.find(workflow, **options, refresh=True)
    assert explicitly_refreshed["complete"]
    assert not explicitly_refreshed["reused"]
    assert (workflow.directory_reads, len(workflow.list_queries), workflow.detail_reads) == (
        (3, 18, 360) if expired else (2, 12, 241)
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["request", "pagination"])
async def test_retry_after_list_failure_reloads_ids_from_the_start(failure):
    class FailingIdPageWorkflow(CountingWorkflow):
        async def list_process_instance_ids(self, **query):
            self.list_queries.append(query)
            start = query["next_token"]
            end = start + query["max_results"]
            ids = tuple(self.ids[start:end])
            if start == 20 and self.fail_page:
                if failure == "request":
                    raise ApiError("SYNTHETIC_FAILURE", "合成读取失败", 503)
                return WorkflowInstanceIdPage(ids, start)
            return WorkflowInstanceIdPage(ids, end if end < len(self.ids) else None)

    workflow = FailingIdPageWorkflow()
    workflow.ids = [f"synthetic-{index}" for index in range(60)]
    workflow.fail_page = True
    browser = GeneralApprovalBrowser()
    options = search_options()
    failed = await browser.find(workflow, **options)
    assert failed["incompleteReasons"] == ["list" if failure == "request" else "pagination"]
    assert [query["next_token"] for query in workflow.list_queries] == [0, 20]

    workflow.fail_page = False
    workflow.ids.insert(0, "synthetic-new")
    recovered = await browser.find(workflow, **options)
    assert recovered["complete"]
    assert {row["processInstanceId"] for row in recovered["items"]} == set(workflow.ids)
    assert [query["next_token"] for query in workflow.list_queries] == [0, 20, 0, 20, 40, 60]
    assert workflow.detail_reads == 61


@pytest.mark.asyncio
async def test_retry_after_detail_quota_pause_does_not_reuse_an_unfinished_id_scan():
    class QuotaWorkflow(CountingWorkflow):
        fail_detail = True

        async def get_process_instance_summary(self, instance_id):
            if self.fail_detail and instance_id == "synthetic-0":
                raise ApiError("DINGTALK_API_QUOTA_EXCEEDED", "合成额度不足", 503)
            return await super().get_process_instance_summary(instance_id)

    workflow = QuotaWorkflow()
    browser = GeneralApprovalBrowser()
    options = search_options()
    failed = await browser.find(workflow, **options)
    assert failed["incompleteReasons"] == ["detail", "quota"]
    assert "nextCursor" not in failed
    assert len(workflow.list_queries) == 6

    workflow.fail_detail = False
    pages = await scan(browser, workflow, options)
    assert sum(len(page["items"]) for page in pages) == 121
    assert len(workflow.list_queries) == 13


@pytest.mark.asyncio
@pytest.mark.parametrize("failed_id", ["synthetic-0", "synthetic-120"])
async def test_detail_retry_reuses_successful_id_pages_across_all_result_batches(failed_id):
    class FailingDetailWorkflow(CountingWorkflow):
        fail_detail = True

        async def get_process_instance_summary(self, instance_id):
            if instance_id == failed_id and self.fail_detail:
                self.detail_reads += 1
                raise ApiError("SYNTHETIC_FAILURE", "合成读取失败", 503)
            return await super().get_process_instance_summary(instance_id)

    workflow = FailingDetailWorkflow()
    browser = GeneralApprovalBrowser()
    options = search_options()
    first = await browser.find(workflow, **options)
    second = await browser.find(workflow, **options, cursor=first["nextCursor"])
    assert second["incompleteReasons"] == ["detail"]
    assert len(first["items"]) + len(second["items"]) == 120
    assert (len(workflow.list_queries), workflow.detail_reads) == (7, 121)

    workflow.fail_detail = False
    pages = await scan(browser, workflow, options)
    assert sum(len(page["items"]) for page in pages) == 121
    assert (len(workflow.list_queries), workflow.detail_reads) == (7, 122)


@pytest.mark.asyncio
async def test_concurrent_sessions_share_inflight_summaries_and_one_cancellation_is_independent():
    workflow = BudgetWorkflow()
    workflow.detail_gate = asyncio.Event()
    browser = GeneralApprovalBrowser()
    options = {**search_options(), "process_code": "PROC-00"}
    first = asyncio.create_task(browser.find(workflow, **options))
    await asyncio.wait_for(workflow.details_started.wait(), 2)
    second = asyncio.create_task(browser.find(workflow, **{**options, "session_id": "second"}))
    # Let the second reader join the same four upstream detail reads.
    for _ in range(10):
        await asyncio.sleep(0)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    assert workflow.active_details == 4
    workflow.detail_gate.set()
    result = await second
    assert len(result["items"]) == 120
    assert workflow.detail_reads == 120
    assert workflow.active_details == 0


@pytest.mark.asyncio
async def test_shared_entry_count_is_bounded_and_evicted_summaries_are_read_again():
    workflow = BudgetWorkflow()
    browser = GeneralApprovalBrowser(max_shared_reads=2)
    options = {**search_options(), "process_code": "PROC-00"}
    await scan(browser, workflow, options)
    before = workflow.detail_reads
    await scan(browser, workflow, {**options, "session_id": "second"})
    assert workflow.detail_reads > before
    assert len(browser._shared) <= 2


def test_api_login_rotation_reuses_employee_summaries_but_rejects_old_cursor_and_anonymous_reads(
    client_factory,
):
    client = client_factory(auth_mock_enabled=True, auth_mock_user_id="synthetic-employee")
    workflow = BudgetWorkflow()
    client.app.state.dingtalk_workflow = workflow
    mock_login(client)

    def scan_api():
        pages = []
        cursor = None
        while True:
            response = client.get(
                "/api/oa/general-approvals",
                params={"processCode": "PROC-00", **({"cursor": cursor} if cursor else {})},
            )
            assert response.status_code == 200, response.text
            pages.append(response.json()["data"])
            cursor = pages[-1].get("nextCursor")
            if not cursor:
                assert pages[-1]["complete"] is True
                return pages

    original = scan_api()
    assert workflow.detail_reads == 121
    mock_login(client)
    rotated = scan_api()
    assert all(page["reused"] for page in rotated)
    assert workflow.detail_reads == 121
    assert workflow.directory_reads == 1
    old_cursor = client.get(
        "/api/oa/general-approvals",
        params={"processCode": "PROC-00", "cursor": original[0]["nextCursor"]},
    )
    assert old_cursor.status_code == 422
    client.cookies.clear()
    assert client.get("/api/oa/general-approvals").status_code == 401


@pytest.mark.parametrize(
    ("failure", "reason"),
    [("timeout", "timeout"), ("connection", "connection"), ("busy", "busy"),
     ("quota", None), ("permission", None)],
)
def test_employee_directory_later_page_failure_preserves_only_safe_partial_results(
    client_factory, failure, reason,
):
    list_calls = []
    page_attempts = 0
    fail = True

    def upstream(request):
        nonlocal page_attempts
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "synthetic-token"})
        if request.url.path.endswith("/instanceIds/query"):
            list_calls.append(json.loads(request.content)["processCode"])
            return httpx.Response(200, json={"success": True, "result": {"list": []}})
        assert request.url.path.endswith("/userVisibilities/templates")
        assert request.url.params["userId"] == "mock-user"
        token = request.url.params["nextToken"]
        if token == "0":
            return httpx.Response(200, json={"result": {
                "processList": [{"processCode": "PROC-A", "name": "合成类型甲"}],
                "nextToken": 100,
            }})
        page_attempts += 1
        if not fail:
            return httpx.Response(200, json={"result": {
                "processList": [{"processCode": "PROC-B", "name": "合成类型乙"}],
            }})
        if failure == "timeout":
            raise httpx.ReadTimeout("synthetic later-page timeout")
        if failure == "connection":
            raise httpx.ConnectError("synthetic later-page connection")
        if failure == "busy":
            return httpx.Response(200, json={"code": "-1"})
        code = ("Forbidden.AccessDenied.ApiCountLimitForOrg" if failure == "quota"
                else "Forbidden.AccessDenied.PermissionDenied")
        return httpx.Response(403, json={"code": code})

    client = client_factory(transport=httpx.MockTransport(upstream), auth_mock_enabled=True)
    mock_login(client)
    url = "/api/oa/general-approvals"
    directory = client.get(url)
    if reason is None:
        assert directory.status_code == 503
        assert directory.json()["error"]["code"] == (
            "DINGTALK_API_QUOTA_EXCEEDED" if failure == "quota"
            else "GENERAL_APPROVAL_DIRECTORY_PERMISSION_MISSING"
        )
        assert not list_calls and page_attempts == 1
        return

    assert directory.status_code == 200, directory.text
    partial = directory.json()["data"]
    assert partial["templates"] == [{"processCode": "PROC-A", "name": "合成类型甲"}]
    assert partial["complete"] is False and partial["items"] == []
    assert partial["batchIncompleteReasons"] == sorted(["directory", reason])
    assert partial["requestId"] == directory.headers["X-Request-ID"]
    assert not list_calls

    selected = client.get(url, params={"processCode": "PROC-A"})
    assert selected.status_code == 200, selected.text
    assert selected.json()["data"]["batchIncompleteReasons"] == sorted(["directory", reason])
    assert selected.json()["data"]["requestId"] == selected.headers["X-Request-ID"]
    assert selected.json()["data"]["complete"] is False
    assert list_calls == ["PROC-A"]

    missing = client.get(url, params={"processCode": "PROC-B"})
    assert missing.status_code >= 500, missing.text
    assert missing.json()["error"]["code"] == {
        "timeout": "DINGTALK_REQUEST_TIMEOUT",
        "connection": "DINGTALK_CONNECTION_FAILED",
        "busy": "DINGTALK_UPSTREAM_BUSY",
    }[reason]
    assert list_calls == ["PROC-A"]

    fail = False
    retry = client.get(url, params={"processCode": "PROC-A", "refresh": "true"})
    assert retry.status_code == 200, retry.text
    assert retry.json()["data"]["complete"] is True
    assert retry.json()["data"]["batchIncompleteReasons"] == []
    assert "requestId" not in retry.json()["data"]
    assert {row["processCode"] for row in retry.json()["data"]["templates"]} == {"PROC-A", "PROC-B"}
    assert list_calls == ["PROC-A", "PROC-A"]


@pytest.mark.parametrize("change", ["delete", "employee", "union", "corp", "expire"])
def test_api_rechecks_login_after_returning_shared_or_session_cached_results(
    client_factory, monkeypatch, change,
):
    from datetime import timedelta

    from sqlalchemy import select

    from app.models.session import utc_now

    client = client_factory(auth_mock_enabled=True, auth_mock_user_id="synthetic-employee")
    client.app.state.dingtalk_workflow = BudgetWorkflow()
    mock_login(client)
    assert client.get("/api/oa/general-approvals").status_code == 200
    browser = client.app.state.general_approval_browser
    original_find = browser.find

    async def invalidate_after_read(*args, **kwargs):
        result = await original_find(*args, **kwargs)
        assert result["reused"] is True
        with client.app.state.database_session_factory() as database:
            session = database.scalar(select(UserSession))
            if change == "delete":
                database.delete(session)
            elif change == "employee":
                session.dingtalk_user_id = "another-employee"
            elif change == "union":
                session.dingtalk_union_id = "another-union"
            elif change == "corp":
                session.corp_id = "another-corp"
            else:
                session.expires_at = utc_now() - timedelta(seconds=1)
            database.commit()
        return result

    monkeypatch.setattr(browser, "find", invalidate_after_read)
    assert client.get("/api/oa/general-approvals").status_code == 401


@pytest.mark.asyncio
async def test_pages_pin_directory_and_reopen_reuses_success_without_sharing_mutable_results():
    workflow = CountingWorkflow()
    browser = GeneralApprovalBrowser()
    options = search_options()
    first = await browser.find(workflow, **options)
    workflow.templates += (WorkflowVisibleTemplate("PROC-B", "合成新模板"),)
    last = await browser.find(workflow, **options, cursor=first["nextCursor"])
    assert last["complete"] is True
    assert workflow.directory_reads == 1
    assert workflow.detail_reads == 121
    queries = len(workflow.list_queries)
    first["items"].clear()
    again = await browser.find(workflow, **options)
    assert again["reused"] is True
    assert len(again["items"]) == 120
    assert len(workflow.list_queries) == queries
    assert (await browser.find(workflow, **options, cursor=again["nextCursor"]))["reused"] is True
    await verify_general_approvals(
        workflow, user_id=options["user_id"], instance_ids=["synthetic-0"]
    )
    assert workflow.detail_reads == 122  # Cached candidates are not verification evidence.


@pytest.mark.asyncio
async def test_manual_refresh_and_expiry_read_the_directory_and_records_again():
    clock = [0.0]
    browser = GeneralApprovalBrowser(clock=lambda: clock[0])
    workflow = CountingWorkflow()
    options = search_options()
    await browser.find(workflow, **options)
    assert (await browser.find(workflow, **options, refresh=True))["reused"] is False
    assert workflow.directory_reads == 2
    clock[0] = 300
    assert (await browser.find(workflow, **options))["reused"] is False
    assert workflow.directory_reads == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("cursor_source", ["live", "snapshot"])
async def test_expired_cursor_cannot_skip_records_inserted_at_the_head(cursor_source):
    class InsertingWorkflow(CountingWorkflow):
        new_record = False

        async def list_process_instance_ids(self, **query):
            self.list_queries.append(query)
            ids = [f"synthetic-{index}" for index in range(121)]
            if self.new_record:
                ids.insert(0, "synthetic-new")
            start = query["next_token"]
            end = start + query["max_results"]
            return WorkflowInstanceIdPage(tuple(ids[start:end]), end if end < len(ids) else None)

    clock = [0.0]
    browser = GeneralApprovalBrowser(clock=lambda: clock[0], cursor_clock=lambda: clock[0])
    workflow = InsertingWorkflow()
    options = search_options()
    first = await browser.find(workflow, **options)
    if cursor_source == "snapshot":
        await browser.find(workflow, **options, cursor=first["nextCursor"])
        clock[0] = 299
        first = await browser.find(workflow, **options)
        assert first["reused"]
    clock[0] = 301
    workflow.new_record = True
    listed = len(workflow.list_queries)
    with pytest.raises(ApiError, match="续查进度已过期") as error:
        await browser.find(workflow, **options, cursor=first["nextCursor"])
    assert error.value.code == "GENERAL_APPROVAL_SEARCH_CURSOR_EXPIRED"
    assert len(workflow.list_queries) == listed
    recovered = await scan(browser, workflow, options)
    found = {item["processInstanceId"] for page in recovered for item in page["items"]}
    assert len(found) == 122
    assert "synthetic-new" in found


@pytest.mark.asyncio
async def test_snapshot_cursor_expires_when_its_query_is_evicted_or_replaced():
    workflow = CountingWorkflow()
    browser = GeneralApprovalBrowser(max_queries=1)
    options = search_options()
    await scan(browser, workflow, options)
    replay = await browser.find(workflow, **options)
    assert replay["reused"]

    await browser.find(workflow, **{**options, "session_id": "other-session"})
    for rebuild in [False, True]:
        if rebuild:
            await scan(browser, workflow, options)
        listed = len(workflow.list_queries)
        with pytest.raises(ApiError, match="续查进度已过期") as error:
            await browser.find(workflow, **options, cursor=replay["nextCursor"])
        assert error.value.code == "GENERAL_APPROVAL_SEARCH_CURSOR_EXPIRED"
        assert len(workflow.list_queries) == listed


@pytest.mark.asyncio
async def test_restarting_unfinished_id_scan_reads_the_current_first_page():
    class InsertingWorkflow(CountingWorkflow):
        ids = [f"synthetic-{index}" for index in range(121)]

        async def list_process_instance_ids(self, **query):
            self.list_queries.append(query)
            start = query["next_token"]
            end = start + query["max_results"]
            return WorkflowInstanceIdPage(
                tuple(self.ids[start:end]), end if end < len(self.ids) else None,
            )

    workflow = InsertingWorkflow()
    browser = GeneralApprovalBrowser()
    options = search_options()
    original = await browser.find(workflow, **options)
    workflow.ids.insert(0, "synthetic-new")
    pages = await scan(browser, workflow, options)
    assert {row["processInstanceId"] for page in pages for row in page["items"]} == set(
        workflow.ids
    )
    assert len(workflow.list_queries) == 13

    await browser.find(workflow, **options, cursor=original["nextCursor"])
    assert len(workflow.list_queries) == 14  # Live cursors never switch to a cached ID chain.


@pytest.mark.asyncio
async def test_old_live_list_failure_does_not_invalidate_a_newer_cached_scan():
    class FailingContinuationWorkflow(CountingWorkflow):
        fail_list = False

        async def list_process_instance_ids(self, **query):
            page = await super().list_process_instance_ids(**query)
            if self.fail_list:
                raise ApiError("SYNTHETIC_FAILURE", "合成列表失败", 503)
            return page

    workflow = FailingContinuationWorkflow()
    browser = GeneralApprovalBrowser()
    options = search_options()
    original = await browser.find(workflow, **options)
    await scan(browser, workflow, options)
    replay = await browser.find(workflow, **options)
    assert replay["reused"]

    workflow.fail_list = True
    failed = await browser.find(workflow, **options, cursor=original["nextCursor"])
    assert failed["incompleteReasons"] == ["list"]
    list_reads = len(workflow.list_queries)
    detail_reads = workflow.detail_reads
    continued = await browser.find(workflow, **options, cursor=replay["nextCursor"])
    assert continued["complete"] and continued["reused"]
    assert (len(workflow.list_queries), workflow.detail_reads) == (list_reads, detail_reads)


@pytest.mark.asyncio
async def test_cached_continuation_cannot_bypass_the_signed_expiry():
    clock = [0.0]
    browser = GeneralApprovalBrowser(clock=lambda: 0.0, cursor_clock=lambda: clock[0])
    workflow = CountingWorkflow()
    options = search_options()
    first = await browser.find(workflow, **options)
    cursor = first["nextCursor"]
    clock[0] = 290
    await browser.find(workflow, **options, cursor=cursor)
    assert (await browser.find(workflow, **options, cursor=cursor))["reused"]
    clock[0] = 301
    with pytest.raises(ApiError, match="续查进度已过期"):
        await browser.find(workflow, **options, cursor=cursor)


@pytest.mark.asyncio
@pytest.mark.parametrize("invalidation", ["refresh", "restart"])
async def test_obsolete_cursor_rejected_before_reading_id_list(invalidation):
    workflow = CountingWorkflow()
    browser = GeneralApprovalBrowser()
    options = search_options()
    first = await browser.find(workflow, **options)
    if invalidation == "refresh":
        await browser.find(
            workflow, **{**options, "session_id": "other-session"}, refresh=True,
        )
    else:
        browser = GeneralApprovalBrowser()
    calls_before = len(workflow.list_queries)
    with pytest.raises(ApiError) as error:
        await browser.find(workflow, **options, cursor=first["nextCursor"])
    assert error.value.code == "GENERAL_APPROVAL_SEARCH_CURSOR_INVALID"
    assert len(workflow.list_queries) == calls_before
    assert len((await browser.find(workflow, **options))["items"]) == 120


@pytest.mark.asyncio
async def test_waiting_for_another_page_cannot_extend_the_cache_lifetime():
    entered = asyncio.Event()
    gate = asyncio.Event()

    class SlowPageWorkflow(CountingWorkflow):
        async def list_process_instance_ids(self, **query):
            if query["next_token"] == 120:
                entered.set()
                await gate.wait()
            return await super().list_process_instance_ids(**query)

    clock = [0.0]
    browser = GeneralApprovalBrowser(clock=lambda: clock[0])
    workflow = SlowPageWorkflow()
    options = search_options()
    first = await browser.find(workflow, **options)
    other_page = asyncio.create_task(browser.find(workflow, **options, cursor=first["nextCursor"]))
    await asyncio.wait_for(entered.wait(), 2)
    clock[0] = 299
    waiter = asyncio.create_task(browser.find(workflow, **options))
    await asyncio.sleep(0)
    clock[0] = 301
    gate.set()
    last, reopened = await asyncio.gather(other_page, waiter)
    assert last["complete"] is True
    assert reopened["reused"] is False
    assert workflow.directory_reads == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "field", ["session_id", "user_id", "keyword", "date_range", "secret", "process_code"]
)
async def test_queries_do_not_cross_security_or_filter_scopes(field):
    browser = GeneralApprovalBrowser()
    workflow = CountingWorkflow()
    options = search_options()
    workflow.templates += (WorkflowVisibleTemplate("PROC-B", "合成另一个类别"),)
    first = await browser.find(workflow, **options)
    if field == "date_range":
        options[field] = (options[field][0].replace(day=24), options[field][1])
    elif field == "process_code":
        options[field] = "PROC-B"
    else:
        options[field] += "changed"
    with pytest.raises(ApiError) as error:
        await browser.find(workflow, **options, cursor=first["nextCursor"])
    assert error.value.code == "GENERAL_APPROVAL_SEARCH_CURSOR_INVALID"


@pytest.mark.asyncio
async def test_first_batch_with_details_failed_does_not_publish_an_unfinished_id_snapshot():
    workflow = CountingWorkflow()
    workflow.fail_details = True
    browser = GeneralApprovalBrowser()
    options = search_options()
    failed = await browser.find(workflow, **options)
    assert "detail" in failed["incompleteReasons"]
    workflow.fail_details = False
    recovered = await browser.find(workflow, **options)
    assert recovered["reused"] is False
    assert len(workflow.list_queries) == 12
    assert len(recovered["items"]) == 120
    assert recovered["incompleteReasons"] == []


@pytest.mark.asyncio
async def test_overlapping_readers_share_success_and_cancellation_leaves_no_detached_work():
    workflow = CountingWorkflow()
    workflow.detail_gate = asyncio.Event()
    browser = GeneralApprovalBrowser()
    options = search_options()
    first = asyncio.create_task(browser.find(workflow, **options))
    await asyncio.wait_for(workflow.details_started.wait(), 2)
    waiter = asyncio.create_task(browser.find(workflow, **options))
    workflow.detail_gate.set()
    one, two = await asyncio.gather(first, waiter)
    assert one["items"] == two["items"]
    assert two["reused"] is True
    assert workflow.detail_reads == 120

    workflow.detail_gate.clear()
    workflow.details_started.clear()
    owner = asyncio.create_task(browser.find(workflow, **options, refresh=True))
    await asyncio.wait_for(workflow.details_started.wait(), 2)
    owner.cancel()
    with pytest.raises(asyncio.CancelledError):
        await owner
    assert workflow.active_details == 0
    workflow.detail_gate.set()
    assert (await browser.find(workflow, **options))["reused"] is False


@pytest.mark.asyncio
async def test_cache_budget_eviction_falls_back_to_a_fresh_safe_read():
    browser = GeneralApprovalBrowser(max_queries=1, max_bytes=1)
    workflow = CountingWorkflow()
    options = search_options()
    await browser.find(workflow, **options)
    assert (await browser.find(workflow, **options))["reused"] is False
    assert workflow.directory_reads == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["invalid_cursor", "cancel"])
async def test_directory_budget_is_enforced_even_when_no_page_is_returned(outcome):
    workflow = CountingWorkflow()
    browser = GeneralApprovalBrowser(max_bytes=1)
    options = search_options()
    if outcome == "invalid_cursor":
        with pytest.raises(ApiError) as error:
            await browser.find(workflow, **options, cursor="invalid")
        assert error.value.code == "GENERAL_APPROVAL_SEARCH_CURSOR_INVALID"
    else:
        workflow.detail_gate = asyncio.Event()
        task = asyncio.create_task(browser.find(workflow, **options))
        await asyncio.wait_for(workflow.details_started.wait(), 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert workflow.active_details == 0
        workflow.detail_gate.set()
    assert (await browser.find(workflow, **options))["reused"] is False
    assert workflow.directory_reads == (1 if outcome == "invalid_cursor" else 2)


@pytest.mark.asyncio
@pytest.mark.parametrize("different_session", [False, True])
async def test_old_inflight_read_cannot_overwrite_a_manual_refresh(different_session):
    started = asyncio.Event()
    release = asyncio.Event()

    class ChangingWorkflow(CountingWorkflow):
        version = "old"

        async def get_process_instance_summary(self, instance_id):
            version = self.version
            if version == "old":
                started.set()
                await release.wait()
            item = await super().get_process_instance_summary(instance_id)
            return replace(item, title=version)

    workflow = ChangingWorkflow()
    browser = GeneralApprovalBrowser()
    options = search_options()
    old = asyncio.create_task(browser.find(workflow, **options))
    await asyncio.wait_for(started.wait(), 2)
    workflow.version = "new"
    refreshed_options = (
        {**options, "session_id": "another-session"} if different_session else options
    )
    fresh = await browser.find(workflow, **refreshed_options, refresh=True)
    release.set()
    await old
    again = await browser.find(workflow, **options)
    assert again["reused"] is True
    assert again["items"] == fresh["items"]
    assert {item["title"] for item in again["items"]} == {"new"}


@pytest.mark.asyncio
async def test_superseded_refresh_cannot_displace_the_current_shared_detail():
    first_list_started = asyncio.Event()
    release_first_list = asyncio.Event()

    class DelayedWorkflow(CountingWorkflow):
        async def list_process_instance_ids(self, **query):
            self.list_queries.append(query)
            if len(self.list_queries) == 1:
                first_list_started.set()
                await release_first_list.wait()
            return WorkflowInstanceIdPage(("synthetic-0",), None)

    workflow = DelayedWorkflow()
    browser = GeneralApprovalBrowser()
    options = search_options()
    first = asyncio.create_task(browser.find(workflow, **options, refresh=True))
    try:
        await asyncio.wait_for(first_list_started.wait(), 2)
        refreshed = await browser.find(
            workflow, **(options | {"session_id": "newer-session"}), refresh=True,
        )
    finally:
        release_first_list.set()
        await first
    reads = workflow.detail_reads
    followup = await browser.find(workflow, **(options | {"session_id": "third-session"}))
    assert followup["items"] == refreshed["items"]
    assert len(workflow.list_queries) == 3
    assert workflow.detail_reads == reads


@pytest.mark.asyncio
async def test_changing_upstream_adapter_does_not_reuse_previous_results():
    browser = GeneralApprovalBrowser()
    options = search_options()
    await browser.find(CountingWorkflow(), **options)
    replacement = CountingWorkflow()
    assert (await browser.find(replacement, **options))["reused"] is False
    assert replacement.directory_reads == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(("days", "windows"), [(30, 1), (31, 2), (120, 4)])
async def test_directory_and_category_only_scan_one_template_per_window(days, windows):
    from datetime import timedelta

    class EmptyWorkflow(CountingWorkflow):
        async def list_process_instance_ids(self, **query):
            self.list_queries.append(query)
            return WorkflowInstanceIdPage((), None)

    workflow = EmptyWorkflow()
    workflow.templates = tuple(WorkflowVisibleTemplate(f"PROC-{i}", "合成审批") for i in range(100))
    options = search_options()
    options["process_code"] = "PROC-0"
    options["date_range"] = (
        options["date_range"][1] - timedelta(days=days - 1),
        options["date_range"][1],
    )
    browser = GeneralApprovalBrowser()

    async def scan():
        cursor = None
        while True:
            page = await browser.find(workflow, **options, cursor=cursor)
            cursor = page.get("nextCursor")
            if not cursor:
                assert page["complete"] is True
                break

    directory = await browser.find(workflow, **{**options, "process_code": ""})
    assert len(directory["templates"]) == 100
    assert not workflow.list_queries and not workflow.detail_reads
    await scan()
    assert len(workflow.list_queries) == windows
    assert all(q["end_time"] - q["start_time"] < 30 * 86_400_000 for q in workflow.list_queries)
    assert workflow.directory_reads == 1
    await scan()
    assert len(workflow.list_queries) == windows
    assert workflow.directory_reads == 1


@pytest.mark.asyncio
async def test_refresh_rechecks_visibility_before_reusing_another_category():
    workflow = CountingWorkflow()
    workflow.templates += (
        WorkflowVisibleTemplate("PROC-B", "合成类别乙"),
        WorkflowVisibleTemplate("PROC-C", "合成类别丙"),
    )
    browser = GeneralApprovalBrowser()
    category_a = search_options()
    category_b = {**category_a, "process_code": "PROC-B", "session_id": "other-session"}
    first_b = await browser.find(workflow, **category_b)
    await browser.find(workflow, **category_b, cursor=first_b["nextCursor"])
    baseline = workflow.detail_reads
    workflow.templates = workflow.templates[:2]
    refreshed = await browser.find(workflow, **category_a, refresh=True)
    assert refreshed["reused"] is False
    list_calls = len(workflow.list_queries)

    reused = await browser.find(workflow, **category_b)
    assert reused["reused"] is True
    assert reused["items"] == first_b["items"]
    assert {row["processCode"] for row in reused["templates"]} == {"PROC-A", "PROC-B"}
    assert workflow.directory_reads == 2
    assert len(workflow.list_queries) == list_calls
    assert workflow.detail_reads == baseline + len(refreshed["items"])

    workflow.templates = workflow.templates[:1]
    await browser.find(workflow, **category_a, refresh=True)
    list_calls = len(workflow.list_queries)
    for continuation in ({}, {"cursor": first_b["nextCursor"]}):
        with pytest.raises(ApiError) as error:
            await browser.find(workflow, **category_b, **continuation)
        assert error.value.code == "GENERAL_APPROVAL_TEMPLATE_UNAVAILABLE"
    assert len(workflow.list_queries) == list_calls


@pytest.mark.asyncio
async def test_failed_directory_recheck_never_returns_the_retained_category_page():
    class DirectoryWorkflow(CountingWorkflow):
        denied = False

        async def list_enterprise_templates(self):
            if self.denied:
                raise ApiError("SYNTHETIC_DIRECTORY_DENIED", "合成读取失败", 503)
            return await super().list_enterprise_templates()

    workflow = DirectoryWorkflow()
    workflow.templates += (WorkflowVisibleTemplate("PROC-B", "合成类别乙"),)
    browser = GeneralApprovalBrowser()
    category_a = search_options()
    category_b = {**category_a, "process_code": "PROC-B"}
    await browser.find(workflow, **category_b)
    calls = len(workflow.list_queries)
    workflow.denied = True
    for options in ({**category_a, "refresh": True}, category_b, category_b):
        with pytest.raises(ApiError) as error:
            await browser.find(workflow, **options)
        assert error.value.code == "SYNTHETIC_DIRECTORY_DENIED"
    assert len(workflow.list_queries) == calls


@pytest.mark.asyncio
@pytest.mark.parametrize("continuation", [False, True])
async def test_retained_category_expiring_during_directory_recheck_reads_live_records(continuation):
    entered = asyncio.Event()
    released = asyncio.Event()
    clock = [0.0]

    class DelayedDirectory(CountingWorkflow):
        async def list_enterprise_templates(self):
            if clock[0] >= 299:
                entered.set()
                await released.wait()
            return await super().list_enterprise_templates()

    workflow = DelayedDirectory()
    workflow.templates += (WorkflowVisibleTemplate("PROC-B", "合成类别乙"),)
    browser = GeneralApprovalBrowser(clock=lambda: clock[0])
    category_a = search_options()
    category_b = {**category_a, "process_code": "PROC-B"}
    first = await browser.find(workflow, **category_b)
    cursor = first["nextCursor"] if continuation else None
    if cursor:
        await browser.find(workflow, **category_b, cursor=cursor)
    calls_before = sum(call["process_code"] == "PROC-B" for call in workflow.list_queries)

    clock[0] = 299
    refresh = asyncio.create_task(browser.find(workflow, **category_a, refresh=True))
    await asyncio.wait_for(entered.wait(), 1)
    returning = asyncio.create_task(browser.find(workflow, **category_b, cursor=cursor))
    await asyncio.sleep(0)
    clock[0] = 301
    released.set()
    _, result = await asyncio.gather(refresh, returning)
    assert result["items"]
    assert sum(call["process_code"] == "PROC-B" for call in workflow.list_queries) > calls_before
