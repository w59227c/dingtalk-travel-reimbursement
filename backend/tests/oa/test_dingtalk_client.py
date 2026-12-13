from __future__ import annotations

import asyncio
import io
import json
import logging
from time import monotonic

import httpx
import pytest

from app.core.logging import JsonFormatter
from app.core.request_id import bind_request_id, reset_request_id
from app.integrations.dingtalk.client import (
    DingTalkOpenAPIClient,
    DingTalkOpenAPIError,
    api_call_trigger,
)


@pytest.mark.asyncio
async def test_attempt_counts_include_token_and_retries_without_logging_request_data(
    settings_factory, caplog,
):
    attempts = 0

    def handler(request):
        nonlocal attempts
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "synthetic-private-token"})
        attempts += 1
        return httpx.Response(503 if attempts == 1 else 200, json={"result": {}})

    client = DingTalkOpenAPIClient(settings_factory(), transport=httpx.MockTransport(handler))
    token = api_call_trigger.set("approval_browse")
    try:
        with caplog.at_level(logging.INFO, logger="app.integrations.dingtalk.usage"):
            await client.request_openapi_json("GET", "/v1.0/workflow/processInstances", params={
                "processInstanceId": "synthetic-private-approval",
            })
        records = [
            record for record in caplog.records if record.name == "app.integrations.dingtalk.usage"
        ]
        assert [record.upstream_operation for record in records] == [
            "organization_token", "workflow_instance_read", "workflow_instance_read",
        ]
        assert [record.api_trigger for record in records] == ["approval_browse"] * 3
        assert [record.api_attempt_count for record in records] == [1, 1, 2]
        assert [record.transport_status for record in records] == [200, 503, 200]
        assert [record.upstream_api for record in records] == ["openapi"] * 3
        assert all(record.duration_ms >= 0 for record in records)
        rendered = [JsonFormatter().format(record) for record in records]
        assert json.loads(rendered[-1])["apiRetry"] is True
        assert all(
            "synthetic-private" not in record and "https://" not in record for record in rendered
        )
    finally:
        api_call_trigger.reset(token)
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "api,status,code",
    [
        ("openapi", 403, "Forbidden.AccessDenied.ApiCountLimitForOrg"),
        ("openapi", 200, "Forbidden.AccessDenied.ApiCountLimitForOrg"),
        ("oapi", 403, 90020),
        ("oapi", 200, 90020),
    ],
)
async def test_organization_quota_is_actionable_and_not_retried(
    settings_factory, api, status, code
):
    calls = []

    def handler(request):
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "synthetic-token"})
        calls.append(request.url.path)
        return httpx.Response(
            status,
            json={
                "code" if api == "openapi" else "errcode": code,
                "message": "private employee and token details",
            },
        )

    client = DingTalkOpenAPIClient(settings_factory(), transport=httpx.MockTransport(handler))
    try:
        with pytest.raises(DingTalkOpenAPIError) as caught:
            if api == "openapi":
                await client.request_openapi_json(
                    "GET",
                    "/v1.0/workflow/processes/userVisibilities/templates",
                    retry_transient=True,
                )
            else:
                await client.request_oapi_json("GET", "/synthetic/query", retry_transient=True)
        assert caught.value.code == "DINGTALK_API_QUOTA_EXCEEDED"
        assert caught.value.status_code == 503
        assert "额度" in caught.value.message and "管理员" in caught.value.message
        assert "private" not in caught.value.message
        assert len(calls) == 1
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "status,subcode,expected_code,expected_message",
    [
        (200, "60011", "DINGTALK_PERMISSION_MISSING", "权限不足"),
        (403, 60011, "DINGTALK_PERMISSION_MISSING", "权限不足"),
        (429, "60011", "DINGTALK_PERMISSION_MISSING", "权限不足"),
        (401, "60011", "DINGTALK_PERMISSION_MISSING", "权限不足"),
        (200, "60020", "DINGTALK_IP_NOT_ALLOWED", "白名单"),
        (403, "60020", "DINGTALK_IP_NOT_ALLOWED", "白名单"),
        (503, "60020", "DINGTALK_IP_NOT_ALLOWED", "白名单"),
        (401, "60020", "DINGTALK_IP_NOT_ALLOWED", "白名单"),
        (200, "90020", "DINGTALK_API_QUOTA_EXCEEDED", "额度"),
        (429, "90020", "DINGTALK_API_QUOTA_EXCEEDED", "额度"),
    ],
)
async def test_legacy_wrapped_diagnostics_classify_by_subcode_and_log_both_codes(
    settings_factory, caplog, status, subcode, expected_code, expected_message,
):
    calls = 0

    def handler(request):
        nonlocal calls
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "synthetic-token"})
        calls += 1
        return httpx.Response(status, json={
            "errcode": 88, "sub_code": subcode, "sub_msg": "synthetic private text",
        })

    client = DingTalkOpenAPIClient(settings_factory(), transport=httpx.MockTransport(handler))
    reference = bind_request_id("synthetic-legacy-diagnostic")
    try:
        with pytest.raises(DingTalkOpenAPIError) as caught:
            await client.request_oapi_json(
                "POST", "/topapi/v2/user/getuserinfo", retry_transient=True,
            )
        assert calls == 1
        assert caught.value.code == expected_code
        assert expected_message in caught.value.message
        assert "synthetic private" not in caught.value.message
        warning = next(record for record in caplog.records
                       if record.getMessage() == "DingTalk OpenAPI request failed")
        diagnostic = json.loads(JsonFormatter().format(warning))
        assert diagnostic["requestId"] == "synthetic-legacy-diagnostic"
        assert diagnostic["upstreamErrorCode"] == "88"
        assert diagnostic["upstreamSubcode"] == str(subcode)
        assert "synthetic private" not in json.dumps(diagnostic)
    finally:
        reset_request_id(reference)
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("subcode", [None, "40014", "90018"])
async def test_legacy_wrapped_transient_and_token_errors_keep_bounded_retries(
    settings_factory, subcode,
):
    token_calls = 0
    calls = 0

    def handler(request):
        nonlocal calls, token_calls
        if request.url.path.endswith("/token"):
            token_calls += 1
            return httpx.Response(200, json={"access_token": f"synthetic-token-{token_calls}"})
        calls += 1
        return httpx.Response(200, json={
            "errcode": 88, "sub_code": subcode,
        } if calls == 1 else {"errcode": 0, "result": {}})

    client = DingTalkOpenAPIClient(settings_factory(), transport=httpx.MockTransport(handler))
    try:
        result = await client.request_oapi_json(
            "POST", "/topapi/v2/user/get", retry_transient=True,
        )
        assert result["errcode"] == 0
        assert calls == 2
        assert token_calls == (2 if subcode == "40014" else 1)
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["invalidEndTime", "invalidInstanceListIdsStartTime"])
async def test_list_date_rejection_is_actionable_and_never_treated_as_an_outage(
    settings_factory, code
):
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "synthetic-token"})
        calls.append(request.url.path)
        return httpx.Response(400, json={"code": code, "message": "private diagnostic"})

    client = DingTalkOpenAPIClient(settings_factory(), transport=httpx.MockTransport(handler))
    try:
        with pytest.raises(DingTalkOpenAPIError) as caught:
            await client.request_openapi_json(
                "POST", "/v1.0/workflow/processes/instanceIds/query", retry_transient=True
            )
        assert caught.value.code == "DINGTALK_QUERY_TIME_INVALID"
        assert caught.value.status_code == 422
        assert caught.value.upstream_code == code
        assert "365 个自然日" in caught.value.message and "30 天" in caught.value.message
        assert "private" not in caught.value.message
        assert len(calls) == 1
    finally:
        await client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("method", "path", "expected_operation"),
    [
        (
            "POST",
            "/v1.0/workflow/processes/instanceIds/query",
            "workflow_instance_list",
        ),
        ("GET", "/v1.0/workflow/processInstances", "workflow_instance_read"),
    ],
)
async def test_openapi_permission_failure_logs_only_sanitized_diagnostics(
    settings_factory,
    method: str,
    path: str,
    expected_operation: str,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "private-token"})
        return httpx.Response(
            403,
            json={
                "code": "Forbidden.AccessDenied.PermissionDenied",
                "message": "private upstream diagnostic for employee-1",
                "requestId": "private-upstream-request-id",
            },
        )

    log_output = io.StringIO()
    log_handler = logging.StreamHandler(log_output)
    log_handler.setFormatter(JsonFormatter())
    client_logger = logging.getLogger("app.integrations.dingtalk.client")
    client_logger.addHandler(log_handler)
    request_id_token = bind_request_id("local-request-123")
    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(DingTalkOpenAPIError):
            await client.request_openapi_json(method, path)
    finally:
        await client.close()
        reset_request_id(request_id_token)
        client_logger.removeHandler(log_handler)
        log_handler.close()

    log_body = json.loads(log_output.getvalue())
    assert log_body == {
        "timestamp": log_body["timestamp"],
        "level": "WARNING",
        "logger": "app.integrations.dingtalk.client",
        "message": "DingTalk OpenAPI request failed",
        "requestId": "local-request-123",
        "errorCode": "DINGTALK_PERMISSION_MISSING",
        "upstream": "dingtalk",
        "upstreamApi": "openapi",
        "upstreamOperation": expected_operation,
        "upstreamHttpStatus": 403,
        "upstreamErrorCode": "Forbidden.AccessDenied.PermissionDenied",
    }
    assert "private-token" not in log_output.getvalue()
    assert "private upstream diagnostic" not in log_output.getvalue()
    assert "employee-1" not in log_output.getvalue()
    assert "private-upstream-request-id" not in log_output.getvalue()


@pytest.mark.asyncio
async def test_openapi_permission_code_in_success_response_is_logged(
    settings_factory,
) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "private-token"})
        return httpx.Response(
            200,
            json={
                "code": "Forbidden.AccessDenied.AccessTokenPermissionDenied",
                "message": "private upstream diagnostic",
            },
        )

    log_output = io.StringIO()
    log_handler = logging.StreamHandler(log_output)
    log_handler.setFormatter(JsonFormatter())
    client_logger = logging.getLogger("app.integrations.dingtalk.client")
    client_logger.addHandler(log_handler)
    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(DingTalkOpenAPIError):
            await client.request_openapi_json(
                "POST",
                "/v1.0/workflow/processes/instanceIds/query",
            )
    finally:
        await client.close()
        client_logger.removeHandler(log_handler)
        log_handler.close()

    log_body = json.loads(log_output.getvalue())
    assert log_body["upstreamHttpStatus"] == 200
    assert log_body["upstreamErrorCode"] == "Forbidden.AccessDenied.AccessTokenPermissionDenied"
    assert log_body["upstreamOperation"] == "workflow_instance_list"
    assert "private upstream diagnostic" not in log_output.getvalue()


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [400, 401])
async def test_recovered_invalid_token_does_not_log_an_upstream_failure(
    settings_factory, status,
) -> None:
    calls = {"token": 0, "query": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return httpx.Response(
                200,
                json={"access_token": f"private-token-{calls['token']}"},
            )
        calls["query"] += 1
        if calls["query"] == 1:
            return httpx.Response(status, json={"code": "InvalidAuthentication"})
        return httpx.Response(200, json={"success": True})

    log_output = io.StringIO()
    log_handler = logging.StreamHandler(log_output)
    log_handler.setFormatter(JsonFormatter())
    client_logger = logging.getLogger("app.integrations.dingtalk.client")
    client_logger.addHandler(log_handler)
    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    try:
        result = await client.request_openapi_json(
            "POST",
            "/v1.0/workflow/processes/instanceIds/query",
        )
    finally:
        await client.close()
        client_logger.removeHandler(log_handler)
        log_handler.close()

    assert result == {"success": True}
    assert calls == {"token": 2, "query": 2}
    assert log_output.getvalue() == ""


@pytest.mark.asyncio
@pytest.mark.parametrize(("api", "status", "code"), [
    ("openapi", 429, "Throttling.RateLimit"),
    ("openapi", 403, "Forbidden.AccessDenied.QpsLimitForApi"),
    ("openapi", 403, "Forbidden.AccessDenied.QpmLimitForAppkeyAndApi"),
    ("oapi", 200, 90018),
])
async def test_idempotent_get_retries_rate_limit_with_sanitized_error(
    settings_factory, api, status, code,
) -> None:
    calls = {"token": 0, "openapi": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return httpx.Response(200, json={"access_token": "private-token"})
        calls["openapi"] += 1
        return httpx.Response(
            status,
            json={
                "code" if api == "openapi" else "errcode": code,
                "message": "private upstream diagnostic",
            },
        )

    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(DingTalkOpenAPIError) as caught:
            if api == "openapi":
                await client.request_openapi_json("GET", "/v1.0/example")
            else:
                await client.request_oapi_json("GET", "/synthetic/example")
    finally:
        await client.close()

    error = caught.value
    assert calls == {"token": 1, "openapi": 3}
    assert error.status_code == 503
    assert error.code == "DINGTALK_RATE_LIMITED"
    assert error.message == "钉钉接口请求繁忙，请稍后重试"
    assert error.http_status == status
    assert error.upstream_code == str(code)
    assert "private" not in str(error)
    assert "private" not in repr(error)


@pytest.mark.asyncio
async def test_idempotent_get_retries_qps_limit_returned_as_403(
    settings_factory,
) -> None:
    calls = {"token": 0, "openapi": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return httpx.Response(200, json={"access_token": "private-token"})
        calls["openapi"] += 1
        if calls["openapi"] < 3:
            return httpx.Response(
                403,
                json={
                    "code": "Forbidden.AccessDenied.QpsLimitForAppkeyAndApi",
                    "message": "private upstream diagnostic",
                },
            )
        return httpx.Response(200, json={"success": True})

    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    try:
        result = await client.request_openapi_json(
            "GET",
            "/v1.0/workflow/processInstances",
        )
    finally:
        await client.close()

    assert result == {"success": True}
    assert calls == {"token": 1, "openapi": 3}


@pytest.mark.asyncio
async def test_exhausted_qps_limit_is_not_reported_as_permission_failure(
    settings_factory,
) -> None:
    calls = {"token": 0, "openapi": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return httpx.Response(200, json={"access_token": "private-token"})
        calls["openapi"] += 1
        return httpx.Response(
            403,
            json={"code": "Forbidden.AccessDenied.QpsLimitForAppkeyAndApi"},
        )

    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(DingTalkOpenAPIError) as caught:
            await client.request_openapi_json(
                "GET",
                "/v1.0/workflow/processInstances",
            )
    finally:
        await client.close()

    assert calls == {"token": 1, "openapi": 3}
    assert caught.value.code == "DINGTALK_RATE_LIMITED"
    assert caught.value.status_code == 503
    assert caught.value.message == "钉钉接口请求繁忙，请稍后重试"
    assert caught.value.http_status == 403


@pytest.mark.asyncio
async def test_workflow_instance_reads_are_paced_across_concurrent_callers(
    settings_factory,
) -> None:
    starts: list[float] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "private-token"})
        starts.append(monotonic())
        return httpx.Response(200, json={"success": True})

    client = DingTalkOpenAPIClient(
        settings_factory(
            dingtalk_workflow_instance_read_min_interval_seconds=0.03,
        ),
        transport=httpx.MockTransport(handler),
    )
    try:
        await asyncio.gather(
            *(
                client.request_openapi_json(
                    "GET",
                    "/v1.0/workflow/processInstances",
                    params={"processInstanceId": f"synthetic-{index}"},
                )
                for index in range(3)
            )
        )
    finally:
        await client.close()

    assert len(starts) == 3
    assert all(
        current - previous >= 0.02 for previous, current in zip(starts, starts[1:], strict=False)
    )


@pytest.mark.asyncio
async def test_qps_limit_defers_other_workflow_instance_read_callers(
    settings_factory,
) -> None:
    starts: list[float] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "private-token"})
        starts.append(monotonic())
        if len(starts) == 1:
            return httpx.Response(
                403,
                json={"code": "Forbidden.AccessDenied.QpsLimitForAppkeyAndApi"},
            )
        return httpx.Response(200, json={"success": True})

    client = DingTalkOpenAPIClient(
        settings_factory(
            dingtalk_workflow_instance_read_min_interval_seconds=0.03,
        ),
        transport=httpx.MockTransport(handler),
    )
    try:
        results = await asyncio.gather(
            *(
                client.request_openapi_json(
                    "GET",
                    "/v1.0/workflow/processInstances",
                    params={"processInstanceId": f"synthetic-{index}"},
                )
                for index in range(2)
            )
        )
    finally:
        await client.close()

    assert results == [{"success": True}, {"success": True}]
    assert len(starts) == 3
    assert starts[1] - starts[0] >= 0.45


@pytest.mark.asyncio
async def test_idempotent_get_retries_server_errors(settings_factory) -> None:
    calls = {"token": 0, "openapi": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return httpx.Response(200, json={"access_token": "private-token"})
        calls["openapi"] += 1
        return httpx.Response(
            503,
            json={"code": "ServiceUnavailable", "message": "private failure detail"},
        )

    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(DingTalkOpenAPIError) as caught:
            await client.request_openapi_json("GET", "/v1.0/example")
    finally:
        await client.close()

    assert calls == {"token": 1, "openapi": 3}
    assert caught.value.http_status == 503
    assert caught.value.upstream_code == "ServiceUnavailable"
    assert "private" not in str(caught.value)


@pytest.mark.asyncio
@pytest.mark.parametrize("failure_type", ["timeout", "transport"])
async def test_idempotent_get_retries_transport_failures_without_retaining_details(
    settings_factory,
    failure_type: str,
) -> None:
    calls = {"token": 0, "openapi": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return httpx.Response(200, json={"access_token": "private-token"})
        calls["openapi"] += 1
        if failure_type == "timeout":
            raise httpx.ReadTimeout("private timeout detail", request=request)
        raise httpx.ConnectError("private transport detail", request=request)

    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(DingTalkOpenAPIError) as caught:
            await client.request_openapi_json("GET", "/v1.0/example")
    finally:
        await client.close()

    assert calls == {"token": 1, "openapi": 3}
    assert caught.value.http_status is None
    assert caught.value.upstream_code is None
    assert "private" not in str(caught.value)
    assert "private" not in repr(caught.value)
    assert caught.value.__cause__ is None
    assert caught.value.__context__ is None


@pytest.mark.asyncio
async def test_success_status_with_non_json_body_is_a_sanitized_protocol_error(
    settings_factory,
) -> None:
    calls = {"token": 0, "openapi": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return httpx.Response(200, json={"access_token": "private-token"})
        calls["openapi"] += 1
        return httpx.Response(200, text="private non-json upstream body")

    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(DingTalkOpenAPIError) as caught:
            await client.request_openapi_json("GET", "/v1.0/example")
    finally:
        await client.close()

    assert calls == {"token": 1, "openapi": 1}
    assert caught.value.http_status == 200
    assert caught.value.upstream_code is None
    assert "private" not in str(caught.value)
    assert "private" not in repr(caught.value)
    assert caught.value.__cause__ is None
    assert caught.value.__context__ is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failure_type", "expected_status", "expected_code"),
    [
        ("rate_limit", 429, "Throttling.RateLimit"),
        ("server", 503, "ServiceUnavailable"),
        ("timeout", None, None),
        ("transport", None, None),
    ],
)
async def test_non_idempotent_post_does_not_retry_transient_failure(
    settings_factory,
    failure_type: str,
    expected_status: int | None,
    expected_code: str | None,
) -> None:
    calls = {"token": 0, "openapi": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return httpx.Response(200, json={"access_token": "private-token"})
        calls["openapi"] += 1
        if failure_type == "timeout":
            raise httpx.ReadTimeout("private timeout detail", request=request)
        if failure_type == "transport":
            raise httpx.ConnectError("private transport detail", request=request)
        if failure_type == "rate_limit":
            return httpx.Response(429, json={"code": "Throttling.RateLimit"})
        return httpx.Response(503, json={"code": "ServiceUnavailable"})

    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(DingTalkOpenAPIError) as caught:
            await client.request_openapi_json(
                "POST",
                "/v1.0/workflow/processInstances",
                json={"private": "request body"},
            )
    finally:
        await client.close()

    assert calls == {"token": 1, "openapi": 1}
    assert caught.value.http_status == expected_status
    assert caught.value.upstream_code == expected_code


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [400, 401])
async def test_non_replayed_invalid_token_evicts_cached_token_for_the_next_request(
    settings_factory, status,
) -> None:
    calls = {"token": 0, "mutation": 0, "query": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return httpx.Response(
                200,
                json={"access_token": f"private-token-{calls['token']}"},
            )
        if request.url.path.endswith("/mutation"):
            calls["mutation"] += 1
            assert request.headers["x-acs-dingtalk-access-token"] == "private-token-1"
            return httpx.Response(status, json={"code": "InvalidAuthentication"})
        calls["query"] += 1
        assert request.url.path.endswith("/query")
        assert request.headers["x-acs-dingtalk-access-token"] == "private-token-2"
        return httpx.Response(200, json={"success": True})

    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(DingTalkOpenAPIError) as caught:
            await client.request_openapi_json(
                "POST",
                "/v1.0/mutation",
                retry_invalid_token=False,
                retry_transient=False,
            )
        result = await client.request_openapi_json("GET", "/v1.0/query")
    finally:
        await client.close()

    assert caught.value.http_status == status
    assert result == {"success": True}
    assert calls == {"token": 2, "mutation": 1, "query": 1}


@pytest.mark.asyncio
async def test_non_replayed_oapi_401_evicts_cached_token_for_the_next_request(
    settings_factory,
) -> None:
    calls = {"token": 0, "mutation": 0, "query": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            calls["token"] += 1
            return httpx.Response(
                200,
                json={"access_token": f"private-token-{calls['token']}"},
            )
        if request.url.path.endswith("/mutation"):
            calls["mutation"] += 1
            assert request.url.params["access_token"] == "private-token-1"
            return httpx.Response(401, json={"errcode": 40014})
        calls["query"] += 1
        assert request.url.path.endswith("/query")
        assert request.url.params["access_token"] == "private-token-2"
        return httpx.Response(200, json={"errcode": 0})

    client = DingTalkOpenAPIClient(
        settings_factory(),
        transport=httpx.MockTransport(handler),
    )
    try:
        with pytest.raises(DingTalkOpenAPIError) as caught:
            await client.request_oapi_json(
                "POST",
                "/mutation",
                retry_invalid_token=False,
                retry_transient=False,
            )
        result = await client.request_oapi_json("GET", "/query")
    finally:
        await client.close()

    assert caught.value.http_status == 401
    assert result == {"errcode": 0}
    assert calls == {"token": 2, "mutation": 1, "query": 1}
