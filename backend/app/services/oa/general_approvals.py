"""Employee approval discovery and verification, independent of reimbursement templates."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from functools import partial
from zoneinfo import ZoneInfo

from app.core.errors import ApiError
from app.core.security import token_hash, tokens_match
from app.domain.approval_dates import APPROVAL_HISTORY_DAYS, APPROVAL_QUERY_DAYS
from app.integrations.dingtalk.client import ACTIONABLE_DINGTALK_READ_ERRORS, DingTalkOpenAPIError
from app.integrations.dingtalk.workflow import (
    TEMPLATE_DIRECTORY_LIMIT_ERROR,
    DingTalkWorkflowClient,
    WorkflowApprovalSummary,
    WorkflowInstanceIdPage,
    WorkflowTemplateDirectoryInterrupted,
    WorkflowVisibleTemplate,
)

_SHANGHAI = ZoneInfo("Asia/Shanghai")
_CURSOR_IDLE_SECONDS = 300
_LIST_PAGES_PER_WINDOW = 500
_LIST_BATCH_PAGE_LIMIT = 32
logger = logging.getLogger(__name__)
_READ_FAILURE_REASONS = {
    "DINGTALK_API_QUOTA_EXCEEDED": "quota",
    "DINGTALK_RATE_LIMITED": "rate",
    "DINGTALK_PERMISSION_MISSING": "permission",
    "DINGTALK_QUERY_TIME_INVALID": "date",
    "DINGTALK_IP_NOT_ALLOWED": "ip",
    "DINGTALK_APP_TOKEN_INVALID": "credentials",
    "DINGTALK_APP_CREDENTIALS_UNAVAILABLE": "credentials",
    "DINGTALK_REQUEST_TIMEOUT": "timeout",
    "GENERAL_APPROVAL_DETAIL_READ_DEFERRED": "timeout",
    "DINGTALK_CONNECTION_FAILED": "connection",
    "DINGTALK_UPSTREAM_BUSY": "busy",
}
_PAUSE_REASONS = frozenset({"quota", "rate", "permission", "date", "ip", "credentials"})
ApprovalIdPageReader = Callable[[str, int, int, int], Awaitable[WorkflowInstanceIdPage]]


def _record_read_failure(error: ApiError, reasons: set[str], stage: str) -> bool:
    reasons.add(stage)
    reason = _READ_FAILURE_REASONS.get(error.code)
    if reason:
        reasons.add(reason)
    logger.warning(
        "General approval read failed",
        extra={
            "error_code": error.code,
            "upstream_operation": f"general_approval_{stage}",
            "upstream_error_code": getattr(error, "upstream_code", None),
            "upstream_subcode": getattr(error, "upstream_subcode", None),
            "upstream_http_status": getattr(error, "http_status", None),
            "upstream_request_id": getattr(error, "upstream_request_id", None),
            "failure_kind": getattr(error, "failure_kind", None),
        },
    )
    return reason in _PAUSE_REASONS


def saved_approval_incomplete_reasons(failures: list[dict[str, str]]) -> list[str]:
    """Expose only fixed categories for failed reads of saved approval details."""
    reasons = set()
    for failure in failures:
        reasons.add("detail")
        if reason := _READ_FAILURE_REASONS.get(failure["code"]):
            reasons.add(reason)
    return sorted(reasons)


def directory_incomplete_reasons(complete: bool, error: ApiError | None) -> set[str]:
    if complete:
        return set()
    if error is not None and error.code == TEMPLATE_DIRECTORY_LIMIT_ERROR:
        return {"directoryLimit"}
    reasons = {"directory"}
    if error is not None:
        _record_read_failure(error, reasons, "directory")
    return reasons


async def verify_general_approvals(
    workflow: DingTalkWorkflowClient,
    *,
    user_id: str,
    instance_ids: list[str],
) -> tuple[WorkflowApprovalSummary, ...]:
    verified = []
    for instance_id in instance_ids:
        instance = await workflow.get_process_instance_summary(instance_id)
        if instance.instance_id != instance_id or instance.originator_user_id != user_id:
            raise ApiError("OA_GENERAL_APPROVAL_NOT_OWNED", "只能关联本人发起的审批", 422)
        verified.append(instance)
    return tuple(verified)


# Up to 20 saved approvals are read in order under the shared DingTalk rate limiter.
_SUBMISSION_APPROVAL_READ_TIMEOUT_SECONDS = 180
GENERAL_PREFLIGHT_TIMEOUT_SECONDS = 195


@asynccontextmanager
async def general_submission_prewrite_deadline(finish_before: float) -> AsyncIterator[None]:
    if asyncio.get_running_loop().time() >= finish_before:
        raise ApiError("OA_GENERAL_APPROVAL_CHECK_TIMEOUT", "核对关联审批超时，请稍后重试", 504)
    deadline = asyncio.timeout_at(finish_before)
    try:
        async with deadline:
            yield
    except TimeoutError:
        if not deadline.expired():
            raise
        raise ApiError(
            "OA_GENERAL_APPROVAL_CHECK_TIMEOUT", "核对关联审批超时，请稍后重试", 504
        ) from None
    except DingTalkOpenAPIError as error:
        if error.code != "DINGTALK_REQUEST_TIMEOUT":
            raise
        raise ApiError(
            "OA_GENERAL_APPROVAL_CHECK_TIMEOUT", "核对关联审批超时，请稍后重试", 504
        ) from error


async def verify_general_submission_approvals(
    workflow: DingTalkWorkflowClient,
    *,
    user_id: str,
    instance_ids: list[str],
) -> None:
    read_deadline = asyncio.get_running_loop().time() + _SUBMISSION_APPROVAL_READ_TIMEOUT_SECONDS
    async with general_submission_prewrite_deadline(read_deadline):
        await verify_general_approvals(workflow, user_id=user_id, instance_ids=instance_ids)


def approval_summary(instance: WorkflowApprovalSummary) -> dict[str, object]:
    return {
        "processInstanceId": instance.instance_id,
        "title": instance.title,
        "businessId": instance.business_id,
        "status": instance.status,
        "result": instance.result,
        "createdAt": instance.created_at,
        **(
            {
                "summaryFields": [
                    {"label": field.label, "value": field.value}
                    for field in instance.summary_fields
                ]
            }
            if instance.summary_fields
            else {}
        ),
    }


def general_approval_date_range(
    from_date: date | None,
    to_date: date | None,
    *,
    days: int,
    today: date | None = None,
) -> tuple[date, date]:
    today = today or datetime.now(UTC).astimezone(_SHANGHAI).date()
    if from_date is None and to_date is None:
        return today - timedelta(days=days - 1), today
    if from_date is None or to_date is None or from_date > to_date:
        raise ApiError(
            "GENERAL_APPROVAL_QUERY_WINDOW_INVALID",
            "请选择有效的开始日期和结束日期",
            422,
        )
    earliest = today - timedelta(days=APPROVAL_HISTORY_DAYS - 1)
    if from_date < earliest or to_date > today:
        raise ApiError(
            "GENERAL_APPROVAL_QUERY_WINDOW_INVALID",
            f"审批发起日期须在 {earliest} 至 {today} 内（上海时间）",
            422,
        )
    if (to_date - from_date).days >= APPROVAL_QUERY_DAYS:
        raise ApiError(
            "GENERAL_APPROVAL_QUERY_WINDOW_INVALID",
            f"单次查询最多 {APPROVAL_QUERY_DAYS} 天，请缩小日期范围",
            422,
        )
    return from_date, to_date


def approval_windows(first: date, last: date) -> list[tuple[int, int]]:
    windows = []
    while last >= first:
        start = max(first, last - timedelta(days=APPROVAL_QUERY_DAYS - 1))
        windows.append(
            (
                int(datetime.combine(start, time.min, _SHANGHAI).timestamp() * 1000),
                int(
                    datetime.combine(last + timedelta(days=1), time.min, _SHANGHAI).timestamp()
                    * 1000
                )
                - 1,
            )
        )
        last = start - timedelta(days=1)
    return windows


@dataclass(frozen=True)
class ApprovalSearchPosition:
    window_index: int = 0
    template_index: int = 0
    page_token: int = 0
    partial: bool = False
    incomplete_reasons: tuple[str, ...] = ()
    expires_at: int | None = None
    list_pages_read: int = 0
    id_snapshot: str | None = None

    def encode(self, scope: str, secret: str) -> str:
        data = json.dumps(
            [
                self.window_index,
                self.template_index,
                self.page_token,
                self.partial,
                self.incomplete_reasons,
                self.expires_at,
                self.list_pages_read,
                self.id_snapshot,
            ],
            separators=(",", ":"),
        )
        value = base64.urlsafe_b64encode(data.encode()).decode().rstrip("=")
        return f"{value}.{token_hash(f'{scope}.{value}', secret)}"

    @classmethod
    def decode(cls, cursor: str, scope: str, secret: str) -> ApprovalSearchPosition:
        try:
            value, signature = cursor.split(".")
            if not tokens_match(f"{scope}.{value}", signature, secret):
                raise ValueError("invalid signature")
            decoded = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
            values = json.loads(decoded)
            if not isinstance(values, list) or len(values) != 8:
                raise ValueError("invalid cursor payload")
            if type(values[6]) is not int or values[6] < 0:
                raise ValueError("invalid page count")
            if values[7] is not None and not isinstance(values[7], str):
                raise ValueError("invalid snapshot ID")
            values[4] = tuple(values[4])
            return cls(*values)
        except (TypeError, ValueError):
            raise ApiError(
                "GENERAL_APPROVAL_SEARCH_CURSOR_INVALID",
                "查询条件或审批目录已变化，请重新查询",
                422,
            ) from None


def approval_search_scope(
    *,
    session_id: str,
    user_id: str,
    date_range: tuple[date, date],
    keyword: str,
    process_code: str,
    codes: tuple[str, ...],
    secret: str,
    generation: str = "",
) -> str:
    return token_hash(
        json.dumps([
            "general-approval-search-v9", session_id, user_id, approval_windows(*date_range),
            keyword, process_code, codes, generation,
        ]),
        secret,
    )


def read_approval_search_position(
    cursor: str, scope: str, secret: str, clock: Callable[[], float] | None,
) -> ApprovalSearchPosition:
    position = ApprovalSearchPosition.decode(cursor, scope, secret)
    if clock is not None and (position.expires_at is None or clock() >= position.expires_at):
        raise approval_search_cursor_expired()
    return position


def approval_search_cursor_expired() -> ApiError:
    return ApiError(
        "GENERAL_APPROVAL_SEARCH_CURSOR_EXPIRED", "审批续查进度已过期，请重试查询", 422,
    )


async def find_general_approvals(
    workflow: DingTalkWorkflowClient,
    *,
    user_id: str,
    date_range: tuple[date, date],
    keyword: str,
    session_id: str,
    secret: str,
    cursor: str | None = None,
    process_code: str = "",
    directory: tuple[tuple[WorkflowVisibleTemplate, ...], bool] | None = None,
    directory_error: ApiError | None = None,
    read_id_page: ApprovalIdPageReader | None = None,
    read_summary: Callable[[str], Awaitable[WorkflowApprovalSummary]] | None = None,
    excluded_codes: tuple[str, ...] = (),
    cursor_clock: Callable[[], float] | None = None,
    cursor_scope: str | None = None,
) -> dict[str, object]:
    if directory is None:
        try:
            directory = await read_general_approval_directory(workflow)
        except WorkflowTemplateDirectoryInterrupted as exc:
            directory = exc.templates, False
            directory_error = exc.error
    visible, directory_complete = directory
    return await _find_general_approval_page(
        user_id=user_id, date_range=date_range, keyword=keyword,
        session_id=session_id, secret=secret, cursor=cursor, process_code=process_code,
        visible=visible, directory_complete=directory_complete,
        directory_error=directory_error,
        read_id_page=read_id_page or partial(read_general_approval_id_page, workflow, user_id),
        read_summary=read_summary or workflow.get_process_instance_summary,
        excluded_codes=excluded_codes,
        cursor_clock=cursor_clock,
        cursor_scope=cursor_scope,
    )


async def read_general_approval_id_page(
    workflow: DingTalkWorkflowClient,
    user_id: str,
    process_code: str,
    start_time: int,
    end_time: int,
    next_token: int,
) -> WorkflowInstanceIdPage:
    return await workflow.list_process_instance_ids(
        process_code=process_code,
        start_time=start_time,
        end_time=end_time,
        next_token=next_token,
        max_results=20,
        user_ids=(user_id,),
        statuses=("COMPLETED", "RUNNING", "TERMINATED"),
    )


async def read_general_approval_directory(
    workflow: DingTalkWorkflowClient, *, user_id: str | None = None,
) -> tuple[tuple[WorkflowVisibleTemplate, ...], bool]:
    try:
        if user_id is None:
            return await workflow.list_enterprise_templates()
        return await workflow.list_visible_templates(user_id)
    except DingTalkOpenAPIError as exc:
        if exc.code == "DINGTALK_PERMISSION_MISSING":
            exc.code = "GENERAL_APPROVAL_DIRECTORY_PERMISSION_MISSING"
            exc.message = "钉钉应用缺少审批模板读取权限，请联系管理员开通后重试"
            exc.status_code = 503
            raise
        if exc.code in ACTIONABLE_DINGTALK_READ_ERRORS:
            raise
        return (), False


async def _find_general_approval_page(
    *,
    user_id: str,
    date_range: tuple[date, date],
    keyword: str,
    session_id: str,
    secret: str,
    cursor: str | None,
    process_code: str,
    visible: tuple[WorkflowVisibleTemplate, ...],
    directory_complete: bool,
    directory_error: ApiError | None,
    read_id_page: ApprovalIdPageReader,
    read_summary: Callable[[str], Awaitable[WorkflowApprovalSummary]],
    excluded_codes: tuple[str, ...],
    cursor_clock: Callable[[], float] | None,
    cursor_scope: str | None,
) -> dict[str, object]:
    if process_code and process_code in excluded_codes:
        raise ApiError(
            "GENERAL_APPROVAL_TEMPLATE_EXCLUDED",
            "所选审批类型已被管理员排除，请点击「查询审批」更新类别后重新选择",
            422,
        )
    names = {item.process_code: item.name for item in visible if item.name}
    available_codes = tuple(sorted({item.process_code for item in visible} - set(excluded_codes)))
    if process_code and process_code not in available_codes:
        if not directory_complete:
            if directory_error is not None:
                raise directory_error
            raise ApiError(
                "GENERAL_APPROVAL_SEARCH_DIRECTORY_UNAVAILABLE",
                "审批目录暂未读取完整，请稍后重试",
                503,
            )
        raise ApiError(
            "GENERAL_APPROVAL_TEMPLATE_UNAVAILABLE",
            "所选审批类别暂不可用，请重新加载类别后选择",
            422,
        )
    codes = (process_code,) if process_code else available_codes
    windows = approval_windows(*date_range)
    scope = cursor_scope or approval_search_scope(
        session_id=session_id, user_id=user_id, date_range=date_range, keyword=keyword,
        process_code=process_code, codes=codes, secret=secret,
    )
    position = ApprovalSearchPosition()
    if cursor:
        try:
            position = read_approval_search_position(cursor, scope, secret, cursor_clock)
        except ApiError as exc:
            if (
                cursor_scope is None and not directory_complete
                and exc.code == "GENERAL_APPROVAL_SEARCH_CURSOR_INVALID"
            ):
                raise ApiError(
                    "GENERAL_APPROVAL_SEARCH_DIRECTORY_UNAVAILABLE",
                    "审批目录暂不可用，已保留查询进度，请稍后重试",
                    503,
                ) from None
            raise
    window_index, template_index, page_token = (
        position.window_index,
        position.template_index,
        position.page_token,
    )
    batch_reasons = directory_incomplete_reasons(directory_complete, directory_error)
    ids: dict[str, str] = {}
    requests = 0
    list_pages_read = position.list_pages_read
    list_page_limit = len(windows) * _LIST_PAGES_PER_WINDOW
    paused = False
    # Bound each request while retaining the exact upstream position for the next batch.
    while (
        codes and window_index < len(windows) and requests < _LIST_BATCH_PAGE_LIMIT
        and list_pages_read < list_page_limit and len(ids) < 120
    ):
        first, last = windows[window_index]
        requests += 1
        list_pages_read += 1
        try:
            batch = await read_id_page(codes[template_index], first, last, page_token)
        except ApiError as exc:
            paused = _record_read_failure(exc, batch_reasons, "list")
            if paused:
                break
        else:
            for instance_id in batch.instance_ids:
                ids.setdefault(instance_id, codes[template_index])
            if batch.next_token is not None and batch.next_token > page_token:
                page_token = batch.next_token
                continue
            if batch.next_token is not None:
                batch_reasons.add("pagination")
        page_token = 0
        template_index += 1
        if template_index == len(codes):
            template_index = 0
            window_index += 1

    limit_reached = (
        bool(codes) and window_index < len(windows)
        and list_pages_read >= list_page_limit
    )
    if limit_reached:
        batch_reasons.add("limit")

    upstream_limit = asyncio.Semaphore(4)

    async def read(instance_id: str) -> WorkflowApprovalSummary | None:
        nonlocal paused
        try:
            async with upstream_limit:
                if paused:
                    return None
                instance = await read_summary(instance_id)
            if instance.instance_id != instance_id:
                batch_reasons.add("detail")
                return None
            return instance
        except ApiError as exc:
            paused = _record_read_failure(exc, batch_reasons, "detail") or paused
            return None

    details = await asyncio.gather(*(read(instance_id) for instance_id in ids))
    incomplete_reasons = sorted(set(position.incomplete_reasons) | batch_reasons)
    if "directoryLimit" in position.incomplete_reasons:
        batch_reasons.discard("directoryLimit")
    partial = position.partial or bool(incomplete_reasons)
    owned = [
        item
        for item in details
        if item is not None
        and item.originator_user_id == user_id
    ]
    matches = [
        item for item in owned
        if (
            not keyword
            or keyword.casefold()
            in " ".join(
                (
                    item.title,
                    item.business_id,
                    *(field.label + " " + field.value for field in item.summary_fields),
                )
            ).casefold()
        )
    ]
    matches.sort(key=lambda item: (item.created_at, item.instance_id), reverse=True)
    matched_codes = {ids[item.instance_id] for item in owned}
    has_more = bool(codes) and window_index < len(windows) and not (paused or limit_reached)
    return {
        "templates": [
            {"processCode": code, "name": names.get(code) or "未命名审批单"}
            for code in available_codes if code in matched_codes
        ],
        "items": [
            {**approval_summary(item), "processCode": ids[item.instance_id]} for item in matches
        ],
        "complete": not has_more and not partial,
        "incompleteReasons": incomplete_reasons,
        "batchIncompleteReasons": sorted(batch_reasons),
        **(
            {
                "nextCursor": ApprovalSearchPosition(
                    window_index,
                    template_index,
                    page_token,
                    partial,
                    tuple(incomplete_reasons),
                    expires_at=(
                        int(cursor_clock()) + _CURSOR_IDLE_SECONDS
                        if cursor_clock is not None else None
                    ),
                    list_pages_read=list_pages_read,
                ).encode(scope, secret)
            }
            if has_more
            else {}
        ),
    }
