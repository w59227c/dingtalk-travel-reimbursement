from __future__ import annotations

import asyncio
import logging
import re
from collections import Counter
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from time import monotonic, perf_counter
from typing import Any

import httpx

from app.core.config import Settings
from app.core.errors import ApiError
from app.domain.approval_dates import APPROVAL_HISTORY_DAYS, APPROVAL_QUERY_DAYS

_IDEMPOTENT_METHODS = frozenset({"GET", "HEAD", "OPTIONS", "PUT", "DELETE"})
_SAFE_UPSTREAM_CODE = re.compile(r"[A-Za-z0-9_.:-]{1,256}")
_SAFE_UPSTREAM_REQUEST_ID = re.compile(
    r"[a-fA-F0-9]{32}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}"
)
_PAYLOAD_CODE_FIELDS = ("code", "errcode", "errorCode", "errorcode")
_SUCCESS_PAYLOAD_CODES = {"0", "ok", "success"}
MAX_WORKFLOW_IDENTIFIER_LENGTH = 512
MAX_OA_PROCESS_INSTANCE_ID_LENGTH = 128
DINGTALK_ACCESS_CONFIGURATION_ERRORS = frozenset({
    "DINGTALK_PERMISSION_MISSING", "DINGTALK_IP_NOT_ALLOWED",
})
_TOKEN_INVALID_CODES = frozenset({"40014", "42001"})
_API_QUOTA_CODES = frozenset({"forbidden.accessdenied.apicountlimitfororg", "90020"})
_OPENAPI_PERMISSION_CODES = frozenset(
    {
        "Forbidden.AccessDenied.AccessTokenPermissionDenied",
        "Forbidden.AccessDenied.PermissionDenied",
        "Forbidden.Private",
        "noPermission",
        "43007",
        "60011",
    }
)
_OPENAPI_RATE_LIMIT_CODES = frozenset(
    {
        "forbidden.accessdenied.qpslimitforappkeyandapi",
        "forbidden.accessdenied.qpslimitforapi",
        "forbidden.accessdenied.qpmlimitforappkeyandapi",
        "forbidden.accessdenied.qpslimitforsuitekeyandorgandapi",
        "forbidden.accessdenied.qpmlimitforsuitekeyandorgandapi",
        "throttling.ratelimit",
        "90002", "90005", "90006", "90018",
    }
)
_OPENAPI_OPERATIONS = {
    ("POST", "/topapi/v2/user/getuserinfo"): "login_identity_read",
    ("POST", "/topapi/v2/user/get"): "employee_read",
    ("POST", "/topapi/v2/department/get"): "department_read",
    ("POST", "/topapi/v2/department/listsub"): "department_children_read",
    ("POST", "/v1.0/contact/users/search"): "employee_search",
    ("GET", "/v1.0/workflow/processes/userVisibilities/templates"): "workflow_template_list",
    ("GET", "/v1.0/workflow/forms/schemas/processCodes"): "workflow_form_schema_read",
    (
        "POST",
        "/v1.0/workflow/processes/instanceIds/query",
    ): "workflow_instance_list",
    ("GET", "/v1.0/workflow/processInstances"): "workflow_instance_read",
    ("POST", "/v1.0/workflow/processInstances"): "workflow_instance_create",
    (
        "POST",
        "/v1.0/workflow/processInstances/spaces/infos/query",
    ): "workflow_approval_space_read",
}
_STORAGE_UPLOAD_INFO_PATH = re.compile(r"/v1\.0/storage/spaces/[^/]+/files/uploadInfos/query")
_STORAGE_COMMIT_PATH = re.compile(r"/v1\.0/storage/spaces/[^/]+/files/commit")
_STORAGE_DENTRY_QUERY_PATH = re.compile(r"/v1\.0/storage/spaces/[^/]+/dentries/[^/]+/query")
_STORAGE_DENTRY_PATH = re.compile(r"/v1\.0/storage/spaces/[^/]+/dentries/[^/]+")

ACTIONABLE_DINGTALK_READ_ERRORS = frozenset({
    "DINGTALK_API_QUOTA_EXCEEDED", "DINGTALK_RATE_LIMITED", "DINGTALK_PERMISSION_MISSING",
    "DINGTALK_REQUEST_TIMEOUT", "DINGTALK_CONNECTION_FAILED", "DINGTALK_IP_NOT_ALLOWED",
    "DINGTALK_APP_TOKEN_INVALID", "DINGTALK_APP_CREDENTIALS_UNAVAILABLE", "DINGTALK_UPSTREAM_BUSY",
})

logger = logging.getLogger(__name__)
usage_logger = logging.getLogger("app.integrations.dingtalk.usage")
api_call_trigger: ContextVar[str] = ContextVar("dingtalk_api_call_trigger", default="background")
_send_guard: ContextVar[Callable[[], None] | None] = ContextVar("dingtalk_send_guard", default=None)


@contextmanager
def guard_dingtalk_sends(check: Callable[[], None]) -> Iterator[None]:
    """Check every send in this operation, including retries and credential reads."""

    token = _send_guard.set(check)
    try:
        yield
    finally:
        _send_guard.reset(token)


class DingTalkOpenAPIError(ApiError):
    """Sanitized DingTalk failure with machine-readable upstream classification."""

    __slots__ = (
        "http_status", "upstream_code", "upstream_subcode", "upstream_request_id", "failure_kind",
        "mutation_resource_reported", "reported_instance_id",
    )

    def __init__(
        self,
        *,
        http_status: int | None,
        upstream_code: object = None,
        upstream_subcode: object = None,
        upstream_request_id: object = None,
        failure_kind: str | None = None,
        mutation_resource_reported: bool = False,
        reported_instance_id: str | None = None,
    ) -> None:
        self.http_status = (
            http_status
            if isinstance(http_status, int)
            and not isinstance(http_status, bool)
            and 100 <= http_status <= 599
            else None
        )
        self.upstream_code = _sanitized_upstream_code(upstream_code)
        self.upstream_subcode = _sanitized_upstream_code(upstream_subcode)
        self.upstream_request_id = (
            upstream_request_id
            if isinstance(upstream_request_id, str)
            and _SAFE_UPSTREAM_REQUEST_ID.fullmatch(upstream_request_id)
            else None
        )
        self.failure_kind = failure_kind if failure_kind in {"timeout", "transport"} else None
        self.mutation_resource_reported = mutation_resource_reported
        self.reported_instance_id = reported_instance_id
        super().__init__(
            "DINGTALK_OPENAPI_FAILED",
            "钉钉服务暂时不可用，请稍后重试",
            502,
        )
        if self.failure_kind == "timeout" or self.http_status == 504:
            self.code = "DINGTALK_REQUEST_TIMEOUT"
            self.message = "等待钉钉响应超时，请稍后重试"
        elif self.failure_kind == "transport":
            self.code = "DINGTALK_CONNECTION_FAILED"
            self.message = "暂时无法连接钉钉，请稍后重试；持续失败请联系管理员"

    @classmethod
    def _permission_denied(
        cls,
        *,
        http_status: int | None,
        upstream_code: object = None,
    ) -> DingTalkOpenAPIError:
        error = cls(http_status=http_status, upstream_code=upstream_code)
        error.code = "DINGTALK_PERMISSION_MISSING"
        error.message = "钉钉应用权限不足，请联系管理员"
        return error

    @classmethod
    def _rate_limited(
        cls,
        *,
        http_status: int | None,
        upstream_code: object = None,
    ) -> DingTalkOpenAPIError:
        error = cls(http_status=http_status, upstream_code=upstream_code)
        error.code = "DINGTALK_RATE_LIMITED"
        error.message = "钉钉接口请求繁忙，请稍后重试"
        error.status_code = 503
        return error

    @classmethod
    def _quota_exceeded(
        cls, *, http_status: int | None, upstream_code: object = None
    ) -> DingTalkOpenAPIError:
        error = cls(http_status=http_status, upstream_code=upstream_code)
        error.code = "DINGTALK_API_QUOTA_EXCEEDED"
        error.message = "钉钉企业 API 调用额度已达上限，请管理员核对调用量与额度，额度恢复后再重试"
        error.status_code = 503
        return error

    @classmethod
    def _query_time_invalid(
        cls, *, http_status: int | None, upstream_code: object
    ) -> DingTalkOpenAPIError:
        error = cls(http_status=http_status, upstream_code=upstream_code)
        error.code = "DINGTALK_QUERY_TIME_INVALID"
        error.message = (
            f"钉钉拒绝当前查询日期，请选择最近 {APPROVAL_HISTORY_DAYS} 个自然日内、"
            f"不超过 {APPROVAL_QUERY_DAYS} 天的范围后重新查询"
        )
        error.status_code = 422
        return error


class DingTalkEmptyWorkflowDetail(DingTalkOpenAPIError):
    """A successful instance GET carried no detail, distinct from a malformed instance."""


class _RequestPacer:
    """Space request starts across every caller sharing one application client."""

    def __init__(self, minimum_interval_seconds: float) -> None:
        self._minimum_interval_seconds = minimum_interval_seconds
        self._lock = asyncio.Lock()
        self._next_start_at = 0.0

    async def wait(self) -> None:
        while True:
            async with self._lock:
                now = monotonic()
                delay = self._next_start_at - now
                if delay <= 0:
                    self._next_start_at = now + self._minimum_interval_seconds
                    return
            await asyncio.sleep(delay)

    async def defer(self, delay_seconds: float) -> None:
        async with self._lock:
            self._next_start_at = max(
                self._next_start_at,
                monotonic() + delay_seconds,
            )


class DingTalkOpenAPIClient:
    """Shared organization-app token and HTTP boundary for DingTalk APIs."""

    def __init__(
        self,
        settings: Settings,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._settings = settings
        self._http = httpx.AsyncClient(
            timeout=httpx.Timeout(8.0, connect=3.0),
            transport=transport,
        )
        self._access_token: str | None = None
        self._access_token_expires_at = 0.0
        self._token_lock = asyncio.Lock()
        self._usage: Counter[tuple[str, str]] = Counter()

        self._workflow_instance_read_pacer = _RequestPacer(
            settings.dingtalk_workflow_instance_read_min_interval_seconds
        )

    async def close(self) -> None:
        await self._http.aclose()

    def evict_token(self) -> None:
        self._access_token = None
        self._access_token_expires_at = 0.0

    async def request_openapi_json(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json: dict[str, Any] | None = None,
        retry_invalid_token: bool = True,
        retry_transient: bool | None = None,
    ) -> dict[str, Any]:
        _validate_path(path)
        operation = _openapi_operation(method, path)
        pacer = (
            self._workflow_instance_read_pacer if operation == "workflow_instance_read" else None
        )
        for token_attempt in range(2):
            token = await self._get_access_token()
            error: DingTalkOpenAPIError | None = None
            try:
                payload = await self._request_json(
                    method,
                    f"https://api.dingtalk.com{path}",
                    params=params,
                    json=json,
                    headers={"x-acs-dingtalk-access-token": token},
                    retry_transient=_should_retry(method, retry_transient),
                    before_attempt=pacer.wait if pacer is not None else None,
                    on_rate_limit=pacer.defer if pacer is not None else None,
                    operation=operation,
                    token_retry=bool(token_attempt),
                )
            except DingTalkOpenAPIError as exc:
                error = exc

            if error is not None:
                if _invalid_app_token(error):
                    if self._access_token == token:
                        self.evict_token()
                    if retry_invalid_token and token_attempt == 0:
                        continue
                _classify_failure(error, operation)
                _log_call_failure("openapi", operation, error)
                raise error

            upstream_code = _sanitized_upstream_code(_payload_error_code(payload))
            if upstream_code:
                error = _classify_failure(
                    _payload_error(200, payload, operation=operation), operation,
                )
                _log_call_failure("openapi", operation, error)
                if _invalid_app_token(error):
                    if self._access_token == token:
                        self.evict_token()
                    if retry_invalid_token and token_attempt == 0:
                        continue
                    raise error
                if error.code != "DINGTALK_OPENAPI_FAILED":
                    raise error
                # Mutation adapters still interpret business-error payloads and decide
                # whether the outcome is known. Recording the cause does not replay them.
            return payload
        error = DingTalkOpenAPIError(http_status=401)
        _log_call_failure("openapi", operation, error)
        raise error

    async def request_oapi_json(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json: dict[str, Any] | None = None,
        retry_invalid_token: bool = True,
        retry_transient: bool | None = None,
    ) -> dict[str, Any]:
        """Call a legacy OAPI endpoint through the same token and HTTP policy."""

        _validate_path(path)
        operation = _openapi_operation(method, path)
        for token_attempt in range(2):
            token = await self._get_access_token()
            request_params = dict(params or {})
            request_params["access_token"] = token
            error: DingTalkOpenAPIError | None = None
            try:
                payload = await self._request_json(
                    method,
                    f"https://oapi.dingtalk.com{path}",
                    params=request_params,
                    json=json,
                    retry_transient=_should_retry(method, retry_transient),
                    retry_oapi_error=True,
                    operation=operation,
                    token_retry=bool(token_attempt),
                )
            except DingTalkOpenAPIError as exc:
                error = exc

            if error is not None:
                _classify_failure(error, operation)
                _log_call_failure("oapi", operation, error)
                if _invalid_app_token(error):
                    if self._access_token == token:
                        self.evict_token()
                    if retry_invalid_token and token_attempt == 0:
                        continue
                raise error

            error_code = _integer_error_code(payload)
            if error_code != 0:
                error = _classify_failure(_payload_error(200, payload, legacy=True), operation)
                _log_call_failure("oapi", operation, error)
                if _invalid_app_token(error):
                    if self._access_token == token:
                        self.evict_token()
                    if retry_invalid_token and token_attempt == 0:
                        continue
                    raise error
                if error.code != "DINGTALK_OPENAPI_FAILED":
                    raise error
            return payload
        raise DingTalkOpenAPIError(http_status=401)

    async def _request_json(
        self,
        method: str,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        json: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        retry_transient: bool,
        retry_oapi_error: bool = False,
        before_attempt: Callable[[], Awaitable[None]] | None = None,
        on_rate_limit: Callable[[float], Awaitable[None]] | None = None,
        operation: str = "openapi_request",
        token_retry: bool = False,
    ) -> dict[str, Any]:
        attempts = 3 if retry_transient else 1
        error: DingTalkOpenAPIError | None = None
        check_send = _send_guard.get()
        for attempt in range(attempts):
            if check_send is not None:
                check_send()
            if before_attempt is not None:
                await before_attempt()
                if check_send is not None:
                    check_send()
            trigger = api_call_trigger.get()
            self._usage[(operation, trigger)] += 1
            usage_count = self._usage[(operation, trigger)]
            started_at = perf_counter()
            response: httpx.Response | None = None
            transport_failure = None
            try:
                response = await self._http.request(
                    method.upper(),
                    url,
                    params=params,
                    json=json,
                    headers=headers,
                )
            except httpx.TimeoutException:
                transport_failure = "timeout"
                error = DingTalkOpenAPIError(http_status=None, failure_kind=transport_failure)
            except httpx.TransportError:
                transport_failure = "transport"
                error = DingTalkOpenAPIError(http_status=None, failure_kind=transport_failure)
            finally:
                usage_logger.info("DingTalk API attempt", extra={
                    "upstream_operation": operation, "api_trigger": trigger,
                    "upstream_api": "oapi" if retry_oapi_error else "openapi",
                    "api_retry": token_retry or attempt > 0,
                    "api_attempt_count": usage_count,
                    "duration_ms": round((perf_counter() - started_at) * 1000, 2),
                    "transport_status": response.status_code if response is not None else None,
                    "failure_kind": transport_failure,
                })

            if response is not None:
                if not 200 <= response.status_code < 300:
                    response_error = _response_error(
                        response, legacy=retry_oapi_error, operation=operation,
                    )
                    code = _classification_code(
                        response_error.upstream_code, response_error.upstream_subcode,
                    )
                    if _is_nonretryable_access_error(code):
                        raise response_error
                    if (
                        response.status_code == 429
                        or response.status_code >= 500
                        or _is_rate_limit_code(code)
                    ):
                        error = response_error
                    else:
                        raise response_error
                else:
                    if operation == "workflow_instance_read" and not response.content.strip():
                        raise DingTalkEmptyWorkflowDetail(http_status=response.status_code)
                    payload = _response_json(response)
                    subcode = _legacy_subcode(payload) if retry_oapi_error else None
                    upstream_code = _classification_code(
                        _sanitized_upstream_code(_payload_error_code(payload)),
                        _sanitized_upstream_code(subcode),
                    )
                    if _is_nonretryable_access_error(upstream_code):
                        raise _payload_error(
                            response.status_code, payload, legacy=retry_oapi_error,
                            operation=operation,
                        )
                    legacy_transient = retry_oapi_error and (
                        _legacy_timeout(payload) or _integer_error_code(payload) == -1
                    )
                    if _is_rate_limit_code(upstream_code) or legacy_transient:
                        error = _payload_error(
                            response.status_code, payload, legacy=retry_oapi_error,
                            operation=operation,
                        )
                    else:
                        return payload

            is_rate_limit = _is_rate_limit_error(error)
            retry_base_seconds = 0.5 if is_rate_limit else 0.2
            retry_delay_seconds = retry_base_seconds * (2**attempt)
            if is_rate_limit and on_rate_limit is not None:
                await on_rate_limit(retry_delay_seconds)
            if attempt + 1 < attempts:
                await asyncio.sleep(retry_delay_seconds)
                continue
            if error is not None:
                raise error

        raise DingTalkOpenAPIError(http_status=None)

    async def _get_access_token(self) -> str:
        if self._access_token and monotonic() < self._access_token_expires_at:
            return self._access_token

        async with self._token_lock:
            if self._access_token and monotonic() < self._access_token_expires_at:
                return self._access_token
            try:
                payload = await self._request_json(
                    "POST",
                    f"https://api.dingtalk.com/v1.0/oauth2/{self._settings.dingtalk_corp_id}/token",
                    json={
                        "client_id": self._settings.dingtalk_client_id,
                        "client_secret": self._settings.dingtalk_client_secret,
                        "grant_type": "client_credentials",
                    },
                    retry_transient=True,
                    operation="organization_token",
                )
                access_token = str(
                    payload.get("access_token") or payload.get("accessToken") or ""
                ).strip()
                if not access_token:
                    raise _payload_error(200, payload)
            except DingTalkOpenAPIError as error:
                _classify_failure(error, "organization_token")
                if error.code == "DINGTALK_OPENAPI_FAILED" and error.http_status in {
                    200, 400, 401, 403,
                }:
                    error.code = "DINGTALK_APP_CREDENTIALS_UNAVAILABLE"
                    error.message = "无法获取钉钉应用凭证，请联系管理员检查应用配置"
                _log_call_failure("openapi", "organization_token", error)
                raise
            expires_in = payload.get("expires_in", payload.get("expireIn", 7200))
            try:
                cache_seconds = max(1, int(expires_in) - 300)
            except (TypeError, ValueError):
                cache_seconds = 6900
            self._access_token = access_token
            self._access_token_expires_at = monotonic() + cache_seconds
            return access_token


def _response_json(response: httpx.Response) -> dict[str, Any]:
    invalid_json = False
    try:
        payload = response.json()
    except ValueError:
        invalid_json = True
        payload = None
    if invalid_json or not isinstance(payload, dict):
        raise DingTalkOpenAPIError(http_status=response.status_code)
    return payload


def _response_error(
    response: httpx.Response, *, legacy: bool, operation: str,
) -> DingTalkOpenAPIError:
    try:
        payload = response.json()
    except ValueError:
        payload = None
    return _payload_error(
        response.status_code, payload if isinstance(payload, dict) else {},
        legacy=legacy, operation=operation,
    )


def _payload_error(
    status: int, payload: dict[str, Any], *, legacy: bool = False, operation: str = "",
) -> DingTalkOpenAPIError:
    instance_id = payload.get("instanceId")
    return DingTalkOpenAPIError(
        http_status=status,
        upstream_code=_payload_error_code(payload),
        upstream_subcode=_legacy_subcode(payload) if legacy else None,
        upstream_request_id=(
            payload.get("requestId") or payload.get("requestid") or payload.get("request_id")
        ),
        failure_kind="timeout" if status == 504 or (legacy and _legacy_timeout(payload)) else None,
        mutation_resource_reported=(
            instance_id not in (None, "") or payload.get("dentry") not in (None, "")
        ),
        # Only OA creation can use this value for strict read-back. Log fields
        # and user-facing errors remain limited to sanitized diagnostics.
        reported_instance_id=(
            normalize_workflow_identifier(instance_id, max_length=MAX_OA_PROCESS_INSTANCE_ID_LENGTH)
            if operation == "workflow_instance_create" else None
        ),
    )


def normalize_workflow_identifier(
    value: object, *, max_length: int = MAX_WORKFLOW_IDENTIFIER_LENGTH,
) -> str | None:
    # Check the wire value first. strip() also removes tabs and line breaks,
    # which must never turn an invalid create response into a usable ID.
    if not isinstance(value, str) or not 1 <= len(value) <= max_length:
        return None
    if any(
        ord(char) < 32 or 127 <= ord(char) <= 159 or 0xD800 <= ord(char) <= 0xDFFF
        for char in value
    ):
        return None
    return value.strip() or None


def _legacy_timeout(payload: dict[str, Any]) -> bool:
    code = _integer_error_code(payload)
    subcode = _legacy_subcode(payload)
    return (code == 88 and not subcode) or (
        code == 15 and subcode == "isp.top-remote-connection-timeout"
    )


def _legacy_subcode(payload: dict[str, Any]) -> object:
    return payload.get("subCode") or payload.get("subcode") or payload.get("sub_code")


def _payload_error_code(payload: dict[str, Any]) -> object:
    malformed_code = None
    for field in _PAYLOAD_CODE_FIELDS:
        value = payload.get(field)
        if value is None or (isinstance(value, str) and not value.strip()):
            continue
        code = _sanitized_upstream_code(value)
        if code is None:
            malformed_code = value
        elif code.casefold() not in _SUCCESS_PAYLOAD_CODES:
            return code
    return malformed_code


def dingtalk_payload_reports_failure(payload: dict[str, Any]) -> bool:
    success = payload.get("success")
    return (success is not None and success is not True) or _payload_error_code(payload) is not None


def _integer_error_code(payload: dict[str, Any]) -> int:
    try:
        return int(payload.get("errcode", 0))
    except (TypeError, ValueError):
        return -2


def _should_retry(method: str, retry_transient: bool | None) -> bool:
    if retry_transient is not None:
        return retry_transient
    return method.upper() in _IDEMPOTENT_METHODS


def _validate_path(path: str) -> None:
    if not path.startswith("/") or path.startswith("//"):
        raise ValueError("DingTalk API paths must be absolute paths")


def _is_permission_code(code: str | None) -> bool:
    return bool(code and (code in _OPENAPI_PERMISSION_CODES or "PermissionDenied" in code))


def _is_rate_limit_code(code: str | None) -> bool:
    return bool(code and code.casefold() in _OPENAPI_RATE_LIMIT_CODES)


def _is_quota_code(code: str | None) -> bool:
    return bool(code and code.casefold() in _API_QUOTA_CODES)


def _is_ip_whitelist_code(code: str | None) -> bool:
    return code in {"Forbidden.AccessDenied.IpNotInWhiteList", "60020"}


def _is_nonretryable_access_error(code: str | None) -> bool:
    return _is_quota_code(code) or _is_permission_code(code) or _is_ip_whitelist_code(code)


def _classification_code(code: str | None, subcode: str | None) -> str | None:
    return subcode if code == "88" and subcode else code


def _is_rate_limit_error(error: DingTalkOpenAPIError | None) -> bool:
    if error is None:
        return False
    code = _classification_code(error.upstream_code, error.upstream_subcode)
    return not _is_nonretryable_access_error(code) and (
        error.http_status == 429 or _is_rate_limit_code(code)
    )


def _invalid_app_token(error: DingTalkOpenAPIError) -> bool:
    code = _classification_code(error.upstream_code, error.upstream_subcode)
    return not _is_nonretryable_access_error(code) and (
        error.http_status == 401 or code == "InvalidAuthentication"
        or code in _TOKEN_INVALID_CODES
    )


def _classify_failure(error: DingTalkOpenAPIError, operation: str) -> DingTalkOpenAPIError:
    code = _classification_code(error.upstream_code, error.upstream_subcode)
    classified = None
    if _is_quota_code(code):
        classified = DingTalkOpenAPIError._quota_exceeded(
            http_status=error.http_status, upstream_code=code,
        )
    elif _is_permission_code(code):
        classified = DingTalkOpenAPIError._permission_denied(
            http_status=error.http_status, upstream_code=code,
        )
    elif _is_ip_whitelist_code(code):
        error.code = "DINGTALK_IP_NOT_ALLOWED"
        error.message = "服务器出口 IP 不在钉钉应用白名单，请联系管理员检查配置"
    elif _is_rate_limit_error(error):
        classified = DingTalkOpenAPIError._rate_limited(
            http_status=error.http_status, upstream_code=code,
        )
    elif _invalid_app_token(error):
        error.code = "DINGTALK_APP_TOKEN_INVALID"
        error.message = "钉钉应用凭证已失效，请稍后重试；持续失败请联系管理员"
    elif code == "-1":
        error.code = "DINGTALK_UPSTREAM_BUSY"
        error.message = "钉钉服务繁忙，请稍后重试"
    elif operation == "workflow_instance_list" and code in {
        "invalidEndTime", "invalidInstanceListIdsStartTime",
    }:
        classified = DingTalkOpenAPIError._query_time_invalid(
            http_status=error.http_status, upstream_code=code,
        )
    if classified is not None:
        error.code, error.message, error.status_code = (
            classified.code, classified.message, classified.status_code,
        )
    return error


def dingtalk_failure_cause(error_code: str | None) -> str | None:
    """A cause without retry instructions, suitable for an uncertain mutation."""
    return {
        "DINGTALK_API_QUOTA_EXCEEDED": "钉钉企业 API 调用额度已用尽",
        "DINGTALK_RATE_LIMITED": "钉钉接口短时限流",
        "DINGTALK_UPSTREAM_BUSY": "钉钉服务繁忙",
        "DINGTALK_REQUEST_TIMEOUT": "等待钉钉响应超时",
        "DINGTALK_CONNECTION_FAILED": "连接钉钉失败",
        "DINGTALK_IP_NOT_ALLOWED": "服务器出口 IP 不在钉钉应用白名单",
        "DINGTALK_PERMISSION_MISSING": "钉钉应用权限不足",
        "DINGTALK_APP_TOKEN_INVALID": "钉钉应用凭证已失效",
        "DINGTALK_APP_CREDENTIALS_UNAVAILABLE": "无法获取钉钉应用凭证",
    }.get(error_code or "")


def _log_call_failure(
    api: str,
    operation: str,
    error: DingTalkOpenAPIError,
) -> None:
    logger.warning(
        "DingTalk OpenAPI request failed",
        extra={
            "error_code": error.code,
            "upstream": "dingtalk",
            "upstream_api": api,
            "upstream_operation": operation,
            "upstream_http_status": error.http_status,
            "upstream_error_code": error.upstream_code,
            **({"upstream_subcode": error.upstream_subcode} if error.upstream_subcode else {}),
            **(
                {"upstream_request_id": error.upstream_request_id}
                if error.upstream_request_id else {}
            ),
            **({"failure_kind": error.failure_kind} if error.failure_kind else {}),
        },
    )


def _openapi_operation(method: str, path: str) -> str:
    normalized_method = method.upper()
    exact = _OPENAPI_OPERATIONS.get((normalized_method, path))
    if exact is not None:
        return exact
    if normalized_method == "POST" and _STORAGE_UPLOAD_INFO_PATH.fullmatch(path):
        return "storage_upload_info_read"
    if normalized_method == "POST" and _STORAGE_COMMIT_PATH.fullmatch(path):
        return "storage_file_commit"
    if normalized_method == "POST" and _STORAGE_DENTRY_QUERY_PATH.fullmatch(path):
        return "storage_file_probe"
    if normalized_method == "DELETE" and _STORAGE_DENTRY_PATH.fullmatch(path):
        return "storage_file_recycle"
    return "openapi_request"


def _sanitized_upstream_code(value: object) -> str | None:
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        return None
    code = str(value).strip()
    return code if _SAFE_UPSTREAM_CODE.fullmatch(code) else None
