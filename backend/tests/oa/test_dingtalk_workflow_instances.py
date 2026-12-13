from __future__ import annotations

import json
from datetime import date

import httpx
import pytest

from app.core.errors import ApiError
from app.integrations.dingtalk import workflow as workflow_module
from app.integrations.dingtalk.client import DingTalkOpenAPIClient, DingTalkOpenAPIError
from app.integrations.dingtalk.workflow import (
    CreateProcessInstanceCommand,
    CreateWorkflowFormValue,
    DingTalkProcessInstanceCreateOutcomeUnknown,
    DingTalkProcessInstanceCreateRejected,
    DingTalkWorkflowClient,
    WorkflowTemplateDirectoryInterrupted,
    normalize_process_instance,
    normalize_process_instance_summary,
)
from app.services.oa.general_approvals import find_general_approvals, verify_general_approvals

LIST_PATH = "/v1.0/workflow/processes/instanceIds/query"
INSTANCE_PATH = "/v1.0/workflow/processInstances"
SIGNED_INT64_MAX = 9_223_372_036_854_775_807
MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000


def workflow_client(settings_factory, handler):
    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    return client, DingTalkWorkflowClient(client)


def token_response() -> httpx.Response:
    return httpx.Response(
        200,
        json={"access_token": "private-access-token", "expires_in": 7200},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("employee", [None, "synthetic-employee"])
async def test_workflow_template_directory_uses_the_requested_visibility_scope(
    settings_factory, employee,
):
    pages = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        if request.url.path == "/topapi/process/listbyuserid":
            return httpx.Response(200, json={"errcode": 88, "errmsg": "合成接口权限不足"})
        assert request.method == "GET"
        assert request.url.path == "/v1.0/workflow/processes/userVisibilities/templates"
        assert request.headers["x-acs-dingtalk-access-token"] == "private-access-token"
        employee_params = {"userId": employee} if employee else {}
        assert dict(request.url.params) == {
            "nextToken": request.url.params["nextToken"], "maxResults": "100", **employee_params,
        }
        assert request.url.params["maxResults"] == "100"
        cursor = int(request.url.params["nextToken"])
        pages.append(cursor)
        return httpx.Response(200, json={"result": {
            "processList": [{"processCode": f"PROC-SYNTHETIC-{cursor}",
                             "name": f"合成类型{cursor}"}],
            **({"nextToken": 100} if cursor == 0 else {}),
        }})

    client, workflow = workflow_client(settings_factory, handler)
    try:
        templates, complete = await (
            workflow.list_visible_templates(employee) if employee is not None
            else workflow.list_enterprise_templates()
        )
        assert pages == [0, 100]
        assert [(entry.process_code, entry.name) for entry in templates] == [
            ("PROC-SYNTHETIC-0", "合成类型0"), ("PROC-SYNTHETIC-100", "合成类型100"),
        ]
        assert complete is True
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("employee", [None, "synthetic-employee"])
@pytest.mark.parametrize("last_token", [0, 3, "9" * 50])
async def test_template_directory_returns_known_rows_at_the_page_limit(
    settings_factory, monkeypatch, employee, last_token,
):
    monkeypatch.setattr(workflow_module, "_MAX_TEMPLATE_DIRECTORY_PAGES", 3)
    cursors = []
    last_page_index = 1 if isinstance(last_token, str) else 2

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        cursor = int(request.url.params["nextToken"])
        cursors.append(cursor)
        next_token = last_token if cursor == last_page_index else cursor + 1
        return httpx.Response(200, json={"result": {
            "processList": [{"processCode": "PROC-SYNTHETIC-REPEATED", "name": "合成重复模板"}],
            "nextToken": next_token,
        }})

    client, workflow = workflow_client(settings_factory, handler)
    try:
        read = (
            workflow.list_visible_templates(employee) if employee is not None
            else workflow.list_enterprise_templates()
        )
        if last_token == 3:
            with pytest.raises(WorkflowTemplateDirectoryInterrupted) as caught:
                await read
            templates, complete = caught.value.templates, False
            assert caught.value.code == "GENERAL_APPROVAL_TEMPLATE_DIRECTORY_LIMIT"
        else:
            templates, complete = await read
        assert cursors == list(range(last_page_index + 1))
        assert [template.process_code for template in templates] == ["PROC-SYNTHETIC-REPEATED"]
        assert complete is (last_token == 0)
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["directory", "directory_next_page", "list", "detail"])
async def test_general_search_explains_quota_and_stops_further_reads(settings_factory, stage):
    detail_calls = []

    def quota():
        return httpx.Response(403, json={"code": "Forbidden.AccessDenied.ApiCountLimitForOrg"})

    def handler(request):
        if request.url.path.endswith("/token"):
            return token_response()
        if request.url.path.endswith("/userVisibilities/templates"):
            if stage == "directory" or (
                stage == "directory_next_page" and request.url.params["nextToken"] != "0"
            ):
                return quota()
            return httpx.Response(
                200,
                json={
                    "result": {
                        "processList": [{"processCode": "PROC-SYNTHETIC", "name": "合成审批"}],
                        **({"nextToken": 100} if stage == "directory_next_page" else {}),
                    }
                },
            )
        if request.url.path == LIST_PATH:
            if stage == "list":
                return quota()
            return httpx.Response(
                200,
                json={
                    "success": True,
                    "result": {
                        "list": ["instance-1", *[f"synthetic-{index}" for index in range(12)]],
                    },
                },
            )
        assert request.url.path == INSTANCE_PATH
        instance_id = request.url.params["processInstanceId"]
        detail_calls.append(instance_id)
        if instance_id != "instance-1":
            return quota()
        return httpx.Response(200, json=process_instance_payload())

    client, workflow = workflow_client(settings_factory, handler)
    try:
        options = dict(
            workflow=workflow,
            user_id="employee-1",
            date_range=(date(2026, 9, 1), date(2026, 9, 1)),
            keyword="",
            session_id="synthetic-session",
            secret="synthetic-secret",
        )
        if stage.startswith("directory"):
            with pytest.raises(ApiError) as caught:
                await find_general_approvals(**options)
            assert caught.value.code == "DINGTALK_API_QUOTA_EXCEEDED"
            assert "额度" in caught.value.message
        else:
            page = await find_general_approvals(**options)
            assert page["complete"] is False
            assert "quota" in page["incompleteReasons"]
            assert "nextCursor" not in page
            if stage == "detail":
                assert [item["processInstanceId"] for item in page["items"]] == ["instance-1"]
                assert len(detail_calls) <= 5
            else:
                assert detail_calls == []
    finally:
        await client.close()



@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure", ["request", "result", "row", "missingCode", "rowType", "name", "cursor", "boolean"],
)
async def test_enterprise_templates_keep_successful_pages_when_incomplete(
    settings_factory, failure,
):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        if request.url.params["nextToken"] == "0":
            return httpx.Response(200, json={"result": {
                "processList": [{"processCode": "PROC-SYNTHETIC-FIRST", "name": "合成类型"}],
                "nextToken": 100,
            }})
        if failure == "request":
            return httpx.Response(502, json={"code": "UnexpectedGatewayError"})
        if failure == "result":
            return httpx.Response(200, json={"result": {}})
        if failure == "row":
            row = {"processCode": []}
        elif failure == "missingCode":
            row = {}
        elif failure == "rowType":
            row = []
        else:
            row = {
                "processCode": "PROC-SYNTHETIC-SECOND",
                "name": {} if failure == "name" else "合成第二类型",
            }
        return httpx.Response(200, json={"result": {
            "processList": [row], "nextToken": True if failure == "boolean" else 100,
        }})

    client, workflow = workflow_client(settings_factory, handler)
    try:
        templates, complete = await workflow.list_enterprise_templates()
        assert templates[0].process_code == "PROC-SYNTHETIC-FIRST"
        assert complete is False
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_enterprise_directory_keeps_permission_failure_on_later_page(settings_factory):
    def handler(request):
        if request.url.path.endswith("/token"):
            return token_response()
        if request.url.params["nextToken"] == "0":
            return httpx.Response(200, json={"result": {
                "processList": [{"processCode": "PROC-SYNTHETIC-FIRST", "name": "合成类型"}],
                "nextToken": 100,
            }})
        return httpx.Response(403, json={"code": "Forbidden.AccessDenied.PermissionDenied"})

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(DingTalkOpenAPIError) as caught:
            await workflow.list_enterprise_templates()
        assert caught.value.code == "DINGTALK_PERMISSION_MISSING"
        assert caught.value.upstream_code == "Forbidden.AccessDenied.PermissionDenied"
    finally:
        await client.close()


def create_command() -> CreateProcessInstanceCommand:
    return CreateProcessInstanceCommand(
        process_code="PROC-REIMBURSEMENT",
        originator_user_id="employee-1",
        department_id=100,
        microapp_agent_id=1_234_567_890,
        form_values=(CreateWorkflowFormValue(name="字段", value="值"),),
    )


def process_instance_payload(**overrides: object) -> dict[str, object]:
    result: dict[str, object] = {
        "title": "测试员工提交的境内出差申请",
        "businessId": "202609040001",
        "originatorUserId": "employee-1",
        "originatorDeptId": "100",
        "status": "COMPLETED",
        "result": "agree",
        "createTime": "2026-09-01T01:02Z",
        "finishTime": "2026-09-02T03:04Z",
        "formComponentValues": [
            {
                "id": "start-date-id",
                "name": "开始时间",
                "componentType": "DDDateField",
                "value": "2026-09-01",
                "extValue": "2026年9月1日",
                "bizAlias": "tripStart",
            },
            {
                "id": "budget-id",
                "name": "预算代码",
                "componentType": "DDSelectField",
                "value": "DEMO-001 项目",
            },
        ],
    }
    result.update(overrides)
    return {"success": True, "result": result}


@pytest.mark.asyncio
async def test_list_process_instance_ids_uses_read_query_contract_and_normalizes_page(
    settings_factory,
) -> None:
    calls = {"token": 0, "list": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return token_response()
        calls["list"] += 1
        assert request.method == "POST"
        assert request.url.path == LIST_PATH
        assert request.headers["x-acs-dingtalk-access-token"] == "private-access-token"
        assert json.loads(request.content) == {
            "processCode": "PROC-TRAVEL",
            "startTime": 1_777_500_000_000,
            "endTime": 1_777_586_399_999,
            "nextToken": 0,
            "maxResults": 20,
            "userIds": ["employee-1"],
            "statuses": ["COMPLETED"],
        }
        return httpx.Response(
            200,
            json={
                "success": True,
                "result": {"list": ["instance-1", "instance-2"], "nextToken": "20"},
            },
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        page = await workflow.list_process_instance_ids(
            process_code="PROC-TRAVEL",
            start_time=1_777_500_000_000,
            end_time=1_777_586_399_999,
            next_token=0,
            max_results=20,
            user_ids=("employee-1",),
            statuses=("COMPLETED",),
        )
    finally:
        await client.close()

    assert page.instance_ids == ("instance-1", "instance-2")
    assert page.next_token == 20
    assert calls == {"token": 1, "list": 1}


@pytest.mark.asyncio
async def test_list_process_instance_ids_missing_next_token_means_last_page(
    settings_factory,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        return httpx.Response(
            200,
            json={"success": True, "result": {"list": []}},
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        page = await workflow.list_process_instance_ids(
            process_code="PROC-TRAVEL",
            start_time=1,
            end_time=2,
            next_token=0,
            max_results=20,
            user_ids=("employee-1",),
            statuses=("COMPLETED",),
        )
    finally:
        await client.close()

    assert page.instance_ids == ()
    assert page.next_token is None


@pytest.mark.asyncio
async def test_instance_list_rejects_more_ids_than_requested(settings_factory):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        return httpx.Response(
            200, json={"success": True, "result": {"list": ["instance-1", "instance-2"]}},
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(ApiError) as caught:
            await workflow.list_process_instance_ids(
                process_code="PROC-TRAVEL", start_time=1, end_time=2, next_token=0,
                max_results=1, user_ids=("employee-1",), statuses=("COMPLETED",),
            )
        assert caught.value.code == "DINGTALK_WORKFLOW_LIST_INVALID"
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure_type", ["rate_limit", "server", "timeout"])
async def test_list_process_instance_ids_retries_transient_read_post(
    settings_factory,
    failure_type: str,
) -> None:
    calls = {"list": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        calls["list"] += 1
        if calls["list"] < 3:
            if failure_type == "timeout":
                raise httpx.ReadTimeout("private timeout", request=request)
            if failure_type == "rate_limit":
                return httpx.Response(429, json={"code": "Throttling.RateLimit"})
            return httpx.Response(503, json={"code": "ServiceUnavailable"})
        return httpx.Response(
            200,
            json={"success": True, "result": {"list": ["instance-1"]}},
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        page = await workflow.list_process_instance_ids(
            process_code="PROC-TRAVEL",
            start_time=1,
            end_time=2,
            next_token=0,
            max_results=20,
            user_ids=("employee-1",),
            statuses=("COMPLETED",),
        )
    finally:
        await client.close()

    assert page.instance_ids == ("instance-1",)
    assert calls["list"] == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("http_status", [400, 200])
async def test_list_process_instance_ids_maps_only_exact_invalid_process_code(
    settings_factory,
    http_status: int,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        return httpx.Response(
            http_status,
            json={"success": False, "code": "invalidProcessCode"},
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(ApiError) as caught:
            await workflow.list_process_instance_ids(
                process_code="PROC-TRAVEL",
                start_time=1,
                end_time=2,
                next_token=0,
                max_results=20,
                user_ids=("employee-1",),
                statuses=("COMPLETED",),
            )
    finally:
        await client.close()

    assert caught.value.code == "OA_TEMPLATE_PROCESS_CODE_INVALID"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("http_status", "expected_code"),
    [
        (400, "DINGTALK_OPENAPI_FAILED"),
        (200, "DINGTALK_WORKFLOW_LIST_INVALID"),
    ],
)
async def test_list_process_instance_ids_does_not_overmatch_invalid_parameter_codes(
    settings_factory,
    http_status: int,
    expected_code: str,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        return httpx.Response(
            http_status,
            json={"success": False, "code": "invalidParameter.processCode"},
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(ApiError) as caught:
            await workflow.list_process_instance_ids(
                process_code="PROC-TRAVEL",
                start_time=1,
                end_time=2,
                next_token=0,
                max_results=20,
                user_ids=("employee-1",),
                statuses=("COMPLETED",),
            )
    finally:
        await client.close()

    assert caught.value.code == expected_code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload",
    [
        {"success": False, "result": {"list": []}},
        {"success": True, "result": None},
        {"success": True, "result": {"list": "instance-1"}},
        {"success": True, "result": {"list": ["instance-1", "instance-1"]}},
        {"success": True, "result": {"list": [""]}},
        {"success": True, "result": {"list": ["x" * 512 + " "]}},
        {"success": True, "result": {"list": ["instance-1\r"]}},
        {"success": True, "result": {"list": [], "nextToken": 20}},
        {"success": True, "result": {"list": [], "nextToken": "0"}},
        {"success": True, "result": {"list": [], "nextToken": "not-a-number"}},
        {
            "success": True,
            "result": {"list": [], "nextToken": str(SIGNED_INT64_MAX + 1)},
        },
    ],
)
async def test_list_process_instance_ids_rejects_malformed_upstream_payload(
    settings_factory,
    payload: dict[str, object],
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        return httpx.Response(200, json=payload)

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(ApiError) as caught:
            await workflow.list_process_instance_ids(
                process_code="PROC-TRAVEL",
                start_time=1,
                end_time=2,
                next_token=0,
                max_results=20,
                user_ids=("employee-1",),
                statuses=("COMPLETED",),
            )
    finally:
        await client.close()

    assert caught.value.code == "DINGTALK_WORKFLOW_LIST_INVALID"
    assert caught.value.status_code == 502


@pytest.mark.parametrize(
    "overrides",
    [
        {"componentType": "DDSelectField"},
        {"componentType": "UnknownField"},
        {"value": "unlabeled business value"},
        {"value": 3},
        {"extValue": "unlabeled business evidence"},
        {"extValue": 3},
        {"bizAlias": {"invalid": "alias"}},
        {"id": "budget-id"},
        {"name": "x" * 256},
    ],
)
def test_empty_text_note_compatibility_keeps_business_and_shape_validation(overrides):
    note = {
        "id": "note-id",
        "componentType": "TextNote",
        "name": None,
        "value": None,
        "extValue": None,
        **overrides,
    }
    with pytest.raises(ApiError) as caught:
        normalize_process_instance(
            "instance-1",
            process_instance_payload(
                formComponentValues=[
                    note,
                    {"id": "budget-id", "name": "预算代码", "value": "SYNTHETIC-001"},
                ]
            ),
        )
    assert caught.value.code == "DINGTALK_WORKFLOW_INSTANCE_INVALID"


def test_named_text_note_content_remains_in_strict_instance_readback():
    instance = normalize_process_instance(
        "instance-1",
        process_instance_payload(
            formComponentValues=[
                {
                    "id": "note-id",
                    "componentType": "TextNote",
                    "name": "合成说明",
                    "value": "保留的合成说明",
                    "extValue": "合成附加信息",
                },
            ]
        ),
    )
    assert instance.form_values[0].name == "合成说明"
    assert instance.form_values[0].value == "保留的合成说明"
    assert instance.form_values[0].ext_value == "合成附加信息"


@pytest.mark.asyncio
@pytest.mark.parametrize("returned_next_token", ["20", "19"])
async def test_list_process_instance_ids_rejects_nonadvancing_cursor(
    settings_factory,
    returned_next_token: str,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        return httpx.Response(
            200,
            json={
                "success": True,
                "result": {"list": ["instance-1"], "nextToken": returned_next_token},
            },
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(ApiError) as caught:
            await workflow.list_process_instance_ids(
                process_code="PROC-TRAVEL",
                start_time=1,
                end_time=2,
                next_token=20,
                max_results=20,
                user_ids=("employee-1",),
                statuses=("COMPLETED",),
            )
    finally:
        await client.close()

    assert caught.value.code == "DINGTALK_WORKFLOW_LIST_INVALID"


@pytest.mark.asyncio
async def test_get_process_instance_uses_query_and_normalizes_documented_fields(
    settings_factory,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        assert request.method == "GET"
        assert request.url.path == INSTANCE_PATH
        assert dict(request.url.params) == {"processInstanceId": "instance-1"}
        return httpx.Response(200, json=process_instance_payload())

    client, workflow = workflow_client(settings_factory, handler)
    try:
        instance = await workflow.get_process_instance("instance-1")
    finally:
        await client.close()

    assert instance.instance_id == "instance-1"
    assert instance.title == "测试员工提交的境内出差申请"
    assert instance.business_id == "202609040001"
    assert instance.originator_user_id == "employee-1"
    assert instance.originator_department_id == "100"
    assert instance.status == "COMPLETED"
    assert instance.result == "agree"
    assert instance.created_at == "2026-09-01T01:02Z"
    assert instance.finished_at == "2026-09-02T03:04Z"
    assert instance.form_values[0].component_id == "start-date-id"
    assert instance.form_values[0].value == "2026-09-01"
    assert instance.form_values[0].ext_value == "2026年9月1日"
    assert instance.executed_cc_user_ids is None
    assert not hasattr(instance, "process_code")


@pytest.mark.parametrize(
    ("records", "expected"),
    [
        (
            [
                {"type": "START_PROCESS", "userId": "employee-1", "ccUserIds": ["ignored"]},
                {"type": "PROCESS_CC", "ccUserIds": ["hr-2", "hr-1"]},
                {"type": "PROCESS_CC", "ccUserIds": ["hr-1"]},
            ],
            ("hr-1", "hr-2"),
        ),
        ([{"type": "FINISH_PROCESS", "ccUserIds": ["hr-1"]}], ()),
        (None, None),
        ({"type": "PROCESS_CC", "ccUserIds": ["hr-1"]}, None),
        ([{"type": "PROCESS_CC"}], None),
        ([{"type": "PROCESS_CC", "ccUserIds": "hr-1"}], None),
        ([{"type": "PROCESS_CC", "ccUserIds": ["hr-1", 15]}], None),
        ([{"type": "PROCESS_CC", "ccUserIds": [" hr-1 "]}], None),
    ],
)
def test_process_instance_uses_only_executed_cc_operations_as_recipient_evidence(
    records: object,
    expected: tuple[str, ...] | None,
) -> None:
    instance = normalize_process_instance(
        "instance-1",
        process_instance_payload(operationRecords=records, ccUserIds=["top-level-only"]),
    )

    assert instance.executed_cc_user_ids == expected
    assert instance.originator_user_id == "employee-1"


def test_matching_instance_id_echoes_are_accepted_in_summary_and_detail():
    payload = process_instance_payload(processInstanceId="instance-1", instanceId="instance-1")
    assert normalize_process_instance_summary("instance-1", payload).instance_id == "instance-1"
    assert normalize_process_instance("instance-1", payload).instance_id == "instance-1"


@pytest.mark.parametrize("raw", ["x" * 128 + " ", " " + "x" * 128, "x" * 512])
def test_read_preserves_unstorable_approval_ids_for_reconciliation(raw):
    page = workflow_module.normalize_instance_id_page(
        {"success": True, "result": {"list": [raw]}},
        requested_next_token=0, requested_max_results=1,
    )
    assert page.instance_ids == (raw,)
    payload = process_instance_payload(
        processInstanceId=raw, instanceId=raw, businessId=raw,
        originatorUserId="u" * 511 + " ",
    )
    for read in (normalize_process_instance_summary, normalize_process_instance):
        result = read(page.instance_ids[0], payload)
        assert result.instance_id == result.business_id == raw
        assert result.originator_user_id == "u" * 511


@pytest.mark.parametrize("key", ["processInstanceId", "instanceId"])
def test_overlong_padded_echo_cannot_match_an_id_at_the_storage_limit(key):
    identifier = "x" * 128
    payload = process_instance_payload(**{key: identifier + " "})
    for read in (normalize_process_instance_summary, normalize_process_instance):
        with pytest.raises(ApiError) as caught:
            read(identifier, payload)
        assert caught.value.code == "DINGTALK_WORKFLOW_INSTANCE_INVALID"


def test_approval_ids_at_wire_limit_keep_existing_whitespace_normalization():
    raw = "x" * 127 + " "
    payload = process_instance_payload(processInstanceId=raw, businessId=raw)
    result = normalize_process_instance(raw, payload)
    assert result.instance_id == result.business_id == "x" * 127


@pytest.mark.asyncio
@pytest.mark.parametrize("summary", [False, True])
@pytest.mark.parametrize(
    "echo",
    [
        {"instanceId": "other"},
        {"processInstanceId": "other"},
        {"processInstanceId": "instance-1", "instanceId": "other"},
        {"instanceId": 1},
        {"processInstanceId": None},
        {"processInstanceId": " "},
        {"processInstanceId": "\tinstance-1"},
        {"instanceId": "instance-1\r\n"},
        {"processInstanceId": "instance-1", "instanceId": "instance-1\u0085"},
    ],
)
async def test_detail_rejects_inconsistent_echoed_instance_ids(settings_factory, summary, echo):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        return httpx.Response(200, json=process_instance_payload(**echo))

    client, workflow = workflow_client(settings_factory, handler)
    try:
        read = workflow.get_process_instance_summary if summary else workflow.get_process_instance
        with pytest.raises(ApiError) as caught:
            await read("instance-1")
        assert caught.value.code == "DINGTALK_WORKFLOW_INSTANCE_INVALID"
        assert caught.value.status_code == 502
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload",
    [
        {"success": False, "result": {}},
        {"success": True, "result": None},
        process_instance_payload(title=""),
        process_instance_payload(originatorUserId=None),
        process_instance_payload(formComponentValues="bad"),
        process_instance_payload(
            formComponentValues=[
                {"id": "same-id", "name": "字段1", "value": "1"},
                {"id": "same-id", "name": "字段2", "value": "2"},
            ]
        ),
        process_instance_payload(formComponentValues=[{"name": "字段", "value": 3}]),
    ],
)
async def test_get_process_instance_rejects_malformed_upstream_payload(
    settings_factory,
    payload: dict[str, object],
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        return httpx.Response(200, json=payload)

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(ApiError) as caught:
            await workflow.get_process_instance("instance-1")
    finally:
        await client.close()

    assert caught.value.code == "DINGTALK_WORKFLOW_INSTANCE_INVALID"
    assert caught.value.status_code == 502


@pytest.mark.asyncio
@pytest.mark.parametrize("name", [None, "", "   "])
async def test_general_approval_search_accepts_empty_unnamed_text_notes(settings_factory, name):
    values = [
        {
            "id": "note-id",
            "componentType": "TextNote",
            "bizAlias": "synthetic-note",
            "name": name,
            "value": None,
            "extValue": None,
        },
        {
            "id": "budget-id",
            "componentType": "DDSelectField",
            "name": "预算代码",
            "value": "SYNTHETIC-001 合成项目",
        },
    ]

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        if request.url.path == "/v1.0/workflow/processes/userVisibilities/templates":
            return httpx.Response(
                200,
                json={
                    "result": {
                        "processList": [
                            {"processCode": "PROC-SYNTHETIC"},
                        ]
                    }
                },
            )
        if request.url.path == LIST_PATH:
            return httpx.Response(200, json={"success": True, "result": {"list": ["instance-1"]}})
        assert request.url.path == INSTANCE_PATH
        return httpx.Response(200, json=process_instance_payload(formComponentValues=values))

    client, workflow = workflow_client(settings_factory, handler)
    try:
        page = await find_general_approvals(
            workflow,
            user_id="employee-1",
            date_range=(date(2026, 9, 1), date(2026, 9, 1)),
            keyword="",
            session_id="synthetic-session",
            secret="synthetic-secret",
        )
        assert page["complete"] is True
        assert page["incompleteReasons"] == []
        assert [item["processInstanceId"] for item in page["items"]] == ["instance-1"]
        approved = await verify_general_approvals(
            workflow,
            user_id="employee-1",
            instance_ids=["instance-1"],
        )
        assert approved[0].title == "测试员工提交的境内出差申请"
        instance = await workflow.get_process_instance("instance-1")
        assert len(instance.form_values) == 1
        assert instance.form_values[0].value == "SYNTHETIC-001 合成项目"
        with pytest.raises(ApiError, match="只能关联本人发起的审批"):
            await verify_general_approvals(
                workflow, user_id="other-user", instance_ids=["instance-1"]
            )
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "form_values",
    [
        None,
        {"syntheticFutureLayout": []},
        [None],
        [{"componentType": "SyntheticFutureLayout", "name": None, "value": {"nested": []}}],
    ],
)
async def test_approval_summary_uses_metadata_without_relaxing_full_readback(
    settings_factory, form_values
):
    payload = process_instance_payload(formComponentValues=form_values, originatorDeptId=None)

    def handler(request: httpx.Request) -> httpx.Response:
        return (
            token_response()
            if request.url.path.endswith("/token")
            else httpx.Response(200, json=payload)
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        summary = await workflow.get_process_instance_summary("instance-1")
        assert summary.instance_id == "instance-1"
        assert summary.originator_user_id == "employee-1"
        assert summary.status == "COMPLETED"
        assert summary.result == "agree"
        assert not hasattr(summary, "form_values")
        assert not hasattr(summary, "originator_department_id")
        with pytest.raises(ApiError) as caught:
            await workflow.get_process_instance("instance-1")
        assert caught.value.code == "DINGTALK_WORKFLOW_INSTANCE_INVALID"
        await verify_general_approvals(workflow, user_id="employee-1", instance_ids=["instance-1"])
    finally:
        await client.close()


@pytest.mark.parametrize(
    "overrides",
    [
        {"title": ""},
        {"businessId": None},
        {"originatorUserId": None},
        {"status": None},
        {"createTime": ""},
    ],
)
def test_approval_summary_rejects_missing_required_metadata(overrides):
    with pytest.raises(ApiError) as caught:
        normalize_process_instance_summary("instance-1", process_instance_payload(**overrides))
    assert caught.value.code == "DINGTALK_WORKFLOW_INSTANCE_INVALID"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "result"),
    [
        ("RUNNING", "agree"),
        ("TERMINATED", "agree"),
        ("COMPLETED", "refuse"),
        ("COMPLETED", None),
    ],
)
async def test_summary_reads_allow_general_associations_in_all_states(
    settings_factory, status, result
):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        return httpx.Response(
            200,
            json=process_instance_payload(
                status=status,
                result=result,
                formComponentValues=None,
            ),
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        (instance,) = await verify_general_approvals(
            workflow, user_id="employee-1", instance_ids=["instance-1"]
        )
        assert instance.status == status
        assert instance.result == result
        with pytest.raises(ApiError, match="只能关联本人发起的审批"):
            await verify_general_approvals(
                workflow, user_id="other-user", instance_ids=["instance-1"]
            )
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_create_process_instance_sends_only_template_driven_request_fields(
    settings_factory,
) -> None:
    calls = {"create": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        calls["create"] += 1
        assert request.method == "POST"
        assert request.url.path == INSTANCE_PATH
        body = json.loads(request.content)
        assert body == {
            "processCode": "PROC-REIMBURSEMENT",
            "originatorUserId": "employee-1",
            "deptId": 100,
            "microappAgentId": 1_234_567_890,
            "formComponentValues": [
                {
                    "id": "company-id",
                    "componentType": "DDSelectField",
                    "name": "所属公司",
                    "value": "北京",
                },
                {
                    "name": "关联审批单",
                    "value": '["travel-instance-1"]',
                },
            ],
        }
        assert not {"approvers", "ccList", "ccPosition", "targetSelectActioners"} & set(body)
        return httpx.Response(200, json={"instanceId": "created-instance-1"})

    client, workflow = workflow_client(settings_factory, handler)
    command = CreateProcessInstanceCommand(
        process_code="PROC-REIMBURSEMENT",
        originator_user_id="employee-1",
        department_id=100,
        microapp_agent_id=1_234_567_890,
        form_values=(
            CreateWorkflowFormValue(
                component_id="company-id",
                component_type="DDSelectField",
                name="所属公司",
                value="北京",
            ),
            CreateWorkflowFormValue(
                name="关联审批单",
                value='["travel-instance-1"]',
            ),
        ),
    )
    try:
        created = await workflow.create_process_instance(command)
    finally:
        await client.close()

    assert created.instance_id == "created-instance-1"
    assert calls["create"] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failure_type", "http_status"),
    [
        ("rate_limit", 429),
        ("server", 503),
        ("timeout", None),
        ("transport", None),
        ("invalid_success", 200),
    ],
)
async def test_create_process_instance_never_retries_unknown_outcome(
    settings_factory,
    failure_type: str,
    http_status: int | None,
) -> None:
    calls = {"create": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        calls["create"] += 1
        if failure_type == "timeout":
            raise httpx.ReadTimeout("private timeout", request=request)
        if failure_type == "transport":
            raise httpx.ConnectError("private transport error", request=request)
        if failure_type == "rate_limit":
            return httpx.Response(
                429,
                json={"code": "Throttling.RateLimit", "message": "private detail"},
            )
        if failure_type == "server":
            return httpx.Response(
                503,
                json={"code": "ServiceUnavailable", "message": "private detail"},
            )
        return httpx.Response(200, json={"unexpected": "private detail"})

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(DingTalkProcessInstanceCreateOutcomeUnknown) as caught:
            await workflow.create_process_instance(
                CreateProcessInstanceCommand(
                    process_code="PROC-REIMBURSEMENT",
                    originator_user_id="employee-1",
                    department_id=100,
                    microapp_agent_id=1_234_567_890,
                    form_values=(CreateWorkflowFormValue(name="字段", value="值"),),
                )
            )
    finally:
        await client.close()

    assert calls["create"] == 1
    assert caught.value.code == "OA_CREATE_OUTCOME_UNKNOWN"
    assert caught.value.http_status == http_status
    assert "private" not in str(caught.value)
    assert "private" not in repr(caught.value)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "upstream_code",
    [
        "targetSelectApproverScopeError",
        "targetSelectApproverMissing",
        "invalidParameter",
        "processInstanceInvalidParameter",
        "needAuth",
        "invalidAgentId",
        "processCodeError",
        "processSetupNoPermission",
        "formConverterError",
        "illegalComponent",
    ],
)
async def test_create_process_instance_maps_explicit_precondition_rejection_codes(
    settings_factory,
    upstream_code: str,
) -> None:
    calls = {"create": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        calls["create"] += 1
        return httpx.Response(
            400,
            json={"code": upstream_code, "message": "private rejection detail"},
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(DingTalkProcessInstanceCreateRejected) as caught:
            await workflow.create_process_instance(create_command())
    finally:
        await client.close()

    assert calls["create"] == 1
    if upstream_code in {"needAuth", "processSetupNoPermission"}:
        assert caught.value.code == "DINGTALK_PERMISSION_MISSING"
        assert "请联系管理员" in caught.value.message
    else:
        assert caught.value.code == "OA_CREATE_REJECTED"
    assert caught.value.http_status == 400
    assert caught.value.upstream_code == upstream_code
    assert "private" not in str(caught.value)
    assert "private" not in repr(caught.value)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "upstream_code",
    [
        "processGroupGetFailed",
        "processGetFailed",
        "processInstanceStartFailed",
        "sysErrror",
        "internalError",
        "unrecognizedCreateFailure",
        "invalidParameter.detail",
        None,
    ],
)
async def test_create_process_instance_treats_other_4xx_as_unknown_outcome(
    settings_factory,
    upstream_code: str | None,
) -> None:
    calls = {"create": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        calls["create"] += 1
        payload = {"message": "private failure detail"}
        if upstream_code is not None:
            payload["code"] = upstream_code
        return httpx.Response(400, json=payload)

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(DingTalkProcessInstanceCreateOutcomeUnknown) as caught:
            await workflow.create_process_instance(create_command())
    finally:
        await client.close()

    assert calls["create"] == 1
    assert caught.value.code == "OA_CREATE_OUTCOME_UNKNOWN"
    assert caught.value.http_status == 400
    assert caught.value.upstream_code == upstream_code
    assert "private" not in str(caught.value)
    assert "private" not in repr(caught.value)


@pytest.mark.asyncio
@pytest.mark.parametrize(("upstream_code", "expected_code"), [
    ("InvalidParameter", "OA_CREATE_REJECTED"),
    ("processSetupNoPermission", "DINGTALK_PERMISSION_MISSING"),
    ("needAuth", "DINGTALK_PERMISSION_MISSING"),
])
async def test_create_process_instance_maps_explicit_200_rejection_payload(
    settings_factory, upstream_code, expected_code,
) -> None:
    calls = {"create": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return token_response()
        calls["create"] += 1
        return httpx.Response(
            200,
            json={"success": False, "code": upstream_code},
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(DingTalkProcessInstanceCreateRejected) as caught:
            await workflow.create_process_instance(create_command())
    finally:
        await client.close()

    assert calls["create"] == 1
    assert caught.value.code == expected_code
    assert caught.value.http_status == 200
    assert caught.value.upstream_code == upstream_code


@pytest.mark.asyncio
@pytest.mark.parametrize("status,upstream_code,reason,instance_id", [
    (429, "Forbidden.AccessDenied.PermissionDenied", "钉钉应用权限不足", None),
    (503, "Forbidden.AccessDenied.PermissionDenied", "钉钉应用权限不足", None),
    (429, "Forbidden.AccessDenied.IpNotInWhiteList", "IP 不在钉钉应用白名单", None),
    (503, "Forbidden.AccessDenied.IpNotInWhiteList", "IP 不在钉钉应用白名单", None),
    (200, "Forbidden.AccessDenied.PermissionDenied", "钉钉应用权限不足", "private-instance\x00"),
    (403, "Forbidden.AccessDenied.PermissionDenied", "钉钉应用权限不足", "private-instance\x00"),
    (401, "InvalidAuthentication", "钉钉应用凭证已失效", "private-instance\x00"),
    (200, "processSetupNoPermission", "钉钉应用权限不足", "private-instance\x00"),
    (200, "needAuth", "钉钉应用权限不足", "private-instance\x00"),
    (200, "needAuth", "钉钉应用权限不足", 0),
    (200, "needAuth", "钉钉应用权限不足", "private-instance\r"),
    (403, "Forbidden.AccessDenied.PermissionDenied", "钉钉应用权限不足", "\tprivate-instance"),
    (200, "needAuth", "钉钉应用权限不足", "x" * 128 + " "),
    (200, "processSetupNoPermission", "钉钉应用权限不足", []),
    (403, "Forbidden.AccessDenied.PermissionDenied", "钉钉应用权限不足", False),
    (401, "InvalidAuthentication", "钉钉应用凭证已失效", {}),
    (403, "Forbidden.AccessDenied.PermissionDenied", "钉钉应用权限不足", "x" * 129),
    (200, "processSetupNoPermission", "钉钉应用权限不足", "x" * 129),
    (403, "Forbidden.AccessDenied.PermissionDenied", "钉钉应用权限不足", "x\ud800"),
])
async def test_create_with_conflicting_access_error_stays_uncertain(
    settings_factory, status, upstream_code, reason, instance_id,
):
    creates = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal creates
        if request.url.path.endswith("/token"):
            return token_response()
        creates += 1
        payload = {"code": upstream_code}
        if instance_id is not None:
            payload["instanceId"] = instance_id
        return httpx.Response(
            status, content=json.dumps(payload), headers={"Content-Type": "application/json"},
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(DingTalkProcessInstanceCreateOutcomeUnknown) as caught:
            await workflow.create_process_instance(create_command())
        assert creates == 1
        assert reason in caught.value.message
        assert "private-instance" not in str(caught.value)
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("status,upstream_code", [
    (200, "processSetupNoPermission"),
    (200, "needAuth"),
    (200, "Forbidden.AccessDenied.PermissionDenied"),
    (403, "Forbidden.AccessDenied.PermissionDenied"),
    (401, "InvalidAuthentication"),
    (503, "Forbidden.AccessDenied.IpNotInWhiteList"),
])
async def test_create_with_reported_valid_instance_returns_it_for_readback(
    settings_factory, status, upstream_code, caplog,
):
    calls = []
    instance_id = "synthetic-private-instance".ljust(128, "x")

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        if request.url.path.endswith("/token"):
            return token_response()
        return httpx.Response(status, json={
            "code": upstream_code, "instanceId": instance_id,
        })

    client, workflow = workflow_client(settings_factory, handler)
    try:
        created = await workflow.create_process_instance(create_command())
        assert created.instance_id == instance_id
        assert calls.count(INSTANCE_PATH) == 1
        assert "synthetic-private-instance" not in caplog.text
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_create_process_instance_preserves_401_and_never_replays_mutation(
    settings_factory,
) -> None:
    calls = {"token": 0, "create": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return token_response()
        calls["create"] += 1
        return httpx.Response(401, json={"code": "InvalidAuthentication"})

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(ApiError) as caught:
            await workflow.create_process_instance(create_command())
    finally:
        await client.close()

    assert calls == {"token": 1, "create": 1}
    assert caught.value.code == "DINGTALK_APP_TOKEN_INVALID"
    assert getattr(caught.value, "http_status", None) == 401


@pytest.mark.asyncio
@pytest.mark.parametrize(("status", "code", "cause"), [
    (400, "InvalidAuthentication", "钉钉应用凭证已失效"),
    (403, "Forbidden.AccessDenied.ApiCountLimitForOrg", "调用额度已用尽"),
])
async def test_create_explains_uncertainty_without_replaying(
    settings_factory, status, code, cause,
):
    calls = []

    def handler(request):
        if request.url.path.endswith("/token"):
            return token_response()
        calls.append(request.url.path)
        return httpx.Response(status, json={"code": code, "message": "synthetic-private-detail"})

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(DingTalkProcessInstanceCreateOutcomeUnknown) as caught:
            await workflow.create_process_instance(create_command())
        assert cause in caught.value.message
        assert "请勿重复提交" in caught.value.message
        assert "synthetic-private-detail" not in caught.value.message
        assert calls == [INSTANCE_PATH]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_create_process_instance_preserves_actionable_permission_error(
    settings_factory,
) -> None:
    calls = {"token": 0, "create": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return token_response()
        calls["create"] += 1
        return httpx.Response(
            403,
            json={"code": "Forbidden.AccessDenied.PermissionDenied"},
        )

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(ApiError) as caught:
            await workflow.create_process_instance(create_command())
    finally:
        await client.close()

    assert calls == {"token": 1, "create": 1}
    assert caught.value.code == "DINGTALK_PERMISSION_MISSING"


@pytest.mark.asyncio
async def test_workflow_instance_methods_validate_commands_before_network(
    settings_factory,
) -> None:
    calls = {"network": 0}

    def handler(_request: httpx.Request) -> httpx.Response:
        calls["network"] += 1
        return token_response()

    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(ValueError):
            await workflow.list_process_instance_ids(
                process_code="PROC-TRAVEL",
                start_time=2,
                end_time=1,
                next_token=0,
                max_results=20,
                user_ids=("employee-1",),
                statuses=("COMPLETED",),
            )
        with pytest.raises(ValueError):
            await workflow.get_process_instance(" ")
        with pytest.raises(ValueError):
            await workflow.create_process_instance(
                CreateProcessInstanceCommand(
                    process_code="PROC-REIMBURSEMENT",
                    originator_user_id="employee-1",
                    department_id=0,
                    microapp_agent_id=1_234_567_890,
                    form_values=(CreateWorkflowFormValue(name="字段", value="值"),),
                )
            )
    finally:
        await client.close()

    assert calls["network"] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "overrides",
    [
        {"start_time": 2, "end_time": 1},
        {"start_time": 0, "end_time": 120 * MILLISECONDS_PER_DAY + 1},
        {"start_time": SIGNED_INT64_MAX + 1, "end_time": SIGNED_INT64_MAX + 1},
        {"start_time": 0, "end_time": SIGNED_INT64_MAX + 1},
        {"next_token": SIGNED_INT64_MAX + 1},
    ],
)
async def test_list_process_instance_ids_rejects_invalid_bounds_before_network(
    settings_factory,
    overrides: dict[str, int],
) -> None:
    calls = {"network": 0}

    def handler(_request: httpx.Request) -> httpx.Response:
        calls["network"] += 1
        return token_response()

    arguments = {
        "process_code": "PROC-TRAVEL",
        "start_time": 1,
        "end_time": 2,
        "next_token": 0,
        "max_results": 20,
        "user_ids": ("employee-1",),
        "statuses": ("COMPLETED",),
    }
    arguments.update(overrides)
    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(ValueError):
            await workflow.list_process_instance_ids(**arguments)
    finally:
        await client.close()

    assert calls["network"] == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("field_name", ["department_id", "microapp_agent_id"])
async def test_create_process_instance_rejects_signed_int64_overflow_before_network(
    settings_factory,
    field_name: str,
) -> None:
    calls = {"network": 0}

    def handler(_request: httpx.Request) -> httpx.Response:
        calls["network"] += 1
        return token_response()

    command_values = {
        "process_code": "PROC-REIMBURSEMENT",
        "originator_user_id": "employee-1",
        "department_id": 100,
        "microapp_agent_id": 1_234_567_890,
        "form_values": (CreateWorkflowFormValue(name="字段", value="值"),),
    }
    command_values[field_name] = SIGNED_INT64_MAX + 1
    client, workflow = workflow_client(settings_factory, handler)
    try:
        with pytest.raises(ValueError):
            await workflow.create_process_instance(CreateProcessInstanceCommand(**command_values))
    finally:
        await client.close()

    assert calls["network"] == 0
