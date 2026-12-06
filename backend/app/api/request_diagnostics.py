from __future__ import annotations

import asyncio
import sqlite3
from contextlib import contextmanager
from typing import Annotated, Literal

from fastapi import APIRouter, Body, Depends, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator
from sqlalchemy import func, or_, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.errors import ApiError
from app.core.request_diagnostics import (
    InvalidRequestLogCursor,
    RequestDiagnostics,
    RequestListCursor,
)
from app.core.request_id import is_request_id
from app.core.security import token_hash
from app.database.session import get_db
from app.models.session import UserSession, utc_now
from app.schemas.common import success
from app.services.dingtalk import DingTalkService
from app.services.sessions import (
    CurrentSession,
    deserialize_directory_departments,
    get_current_session,
    require_admin,
    require_admin_read_csrf,
)

router = APIRouter(tags=["request-diagnostics"])
Admin = Annotated[CurrentSession, Depends(require_admin_read_csrf)]
LogId = Annotated[int, Field(gt=0, le=2**63 - 1, strict=True)]
Hours = Literal[1, 24, 168, 336]
EmployeeId = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]
_EMPLOYEE_SEARCH_LIMIT = 20
_EMPLOYEE_DIRECTORY_TIMEOUT_SECONDS = 7


class RequestNumber(BaseModel):
    model_config = ConfigDict(extra="forbid")

    request_id: str = Field(alias="requestId", min_length=1, max_length=64)

    @field_validator("request_id")
    @classmethod
    def validate_request_id(cls, value: str) -> str:
        if not is_request_id(value):
            raise ValueError("invalid request ID")
        return value


class RequestLogSearch(RequestNumber):
    after_id: LogId | None = Field(default=None, alias="afterId")


class RequestCursor(BaseModel):
    model_config = ConfigDict(extra="forbid")
    snapshot_id: LogId = Field(alias="snapshotId")
    before_id: LogId = Field(alias="beforeId")


class RequestLogFilters(BaseModel):
    model_config = ConfigDict(extra="forbid")
    hours: Hours = 24
    category: Literal[
        "all", "files", "ocr", "approvals", "excel", "oa", "settings", "dingtalk", "other"
    ] = "all"
    outcome: Literal["all", "abnormal", "warning", "failure", "success", "processing"] = "abnormal"
    employee_id: EmployeeId | None = Field(default=None, alias="employeeId")


class RequestLogList(RequestLogFilters):
    cursor: RequestCursor | None = None


class SystemEventFilters(BaseModel):
    model_config = ConfigDict(extra="forbid")
    hours: Hours = 168


class SystemEventList(SystemEventFilters):
    before_id: LogId | None = Field(default=None, alias="beforeId")


class RequestsExport(RequestLogFilters):
    scope: Literal["requests"]


class RequestExport(RequestNumber):
    scope: Literal["request"]


class SystemEventsExport(SystemEventFilters):
    scope: Literal["system"]


class RequestLogEmployeeSearch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    query: EmployeeId


@contextmanager
def _diagnostics(request: Request, response: Response, current: CurrentSession):
    diagnostics: RequestDiagnostics = request.app.state.request_diagnostics
    actor_key = token_hash(
        "request-log:" + current.record.dingtalk_user_id, request.app.state.settings.session_secret
    )
    try:
        yield diagnostics, current.record.corp_id, actor_key
    except InvalidRequestLogCursor:
        raise ApiError("REQUEST_LOG_CURSOR_EXPIRED", "日志分页已失效，请重新查询", 409) from None
    except (OSError, sqlite3.Error):
        raise ApiError("REQUEST_LOG_UNAVAILABLE", "诊断记录暂时不可用，请稍后重试", 503) from None
    response.headers["Cache-Control"] = "no-store"


@router.post("/admin/diagnostics/request-logs/search")
def search_request_logs(
    body: RequestLogSearch, request: Request, response: Response, current: Admin,
) -> dict[str, object]:
    with _diagnostics(request, response, current) as (diagnostics, corp_id, actor):
        return success(diagnostics.search(corp_id, actor, body.request_id, body.after_id))


@router.post("/admin/diagnostics/request-logs/list")
def list_request_logs(
    body: RequestLogList, request: Request, response: Response, current: Admin,
) -> dict[str, object]:
    cursor = (
        RequestListCursor(body.cursor.snapshot_id, body.cursor.before_id) if body.cursor else None
    )
    with _diagnostics(request, response, current) as (diagnostics, corp_id, actor):
        return success(diagnostics.list_requests(
            corp_id, actor, hours=body.hours, category=body.category,
            outcome=body.outcome, cursor=cursor, employee_id=body.employee_id,
        ))


@router.post("/admin/diagnostics/request-logs/system-events")
def list_system_events(
    body: SystemEventList, request: Request, response: Response, current: Admin,
) -> dict[str, object]:
    with _diagnostics(request, response, current) as (diagnostics, corp_id, actor):
        return success(diagnostics.list_system(
            corp_id, actor, hours=body.hours, before_id=body.before_id,
        ))


@router.post("/admin/diagnostics/request-logs/export")
def export_diagnostics(
    body: Annotated[
        RequestsExport | RequestExport | SystemEventsExport, Body(discriminator="scope"),
    ],
    request: Request, response: Response, current: Admin,
) -> dict[str, object]:
    with _diagnostics(request, response, current) as (diagnostics, corp_id, actor):
        if isinstance(body, SystemEventsExport):
            return success(diagnostics.export_system(corp_id, actor, hours=body.hours))
        if isinstance(body, RequestExport):
            return success(diagnostics.export_requests(corp_id, actor, request_id=body.request_id))
        return success(diagnostics.export_requests(
            corp_id, actor, hours=body.hours, category=body.category, outcome=body.outcome,
            employee_id=body.employee_id,
        ))


@router.post("/admin/diagnostics/request-logs/employees")
async def search_request_log_employees(
    body: RequestLogEmployeeSearch,
    request: Request,
    response: Response,
    current: Admin,
    database: Annotated[Session, Depends(get_db)],
) -> dict[str, object]:
    corp_id = current.record.corp_id
    session_id = current.record.session_id_hash
    query = body.query
    employees = await run_in_threadpool(_local_employee_candidates, database, corp_id, query)
    response.headers["Cache-Control"] = "no-store"
    if query in employees:
        return success({"items": [employees[query]]})
    diagnostics: RequestDiagnostics = request.app.state.request_diagnostics
    try:
        if await run_in_threadpool(diagnostics.has_employee_logs, corp_id, query):
            return success({"items": [{"id": query, "name": query, "departmentNames": []}]})
    except (OSError, sqlite3.Error):
        if not employees:
            raise ApiError(
                "REQUEST_LOG_EMPLOYEES_UNAVAILABLE", "暂时无法查找历史员工，请重试", 503,
            ) from None

    directory: DingTalkService = request.app.state.dingtalk_service
    warning = ""
    try:
        # Leave time to return local candidates before the browser's request timeout.
        async with asyncio.timeout(_EMPLOYEE_DIRECTORY_TIMEOUT_SECONDS):
            entries = await directory.search_employee_entries(query)
    except (ApiError, TimeoutError):
        entries = []
        warning = "暂时无法查询钉钉通讯录。" + (
            "当前显示本地候选。" if employees else "可输入完整 userId 查找历史记录。"
        )

    fresh = await run_in_threadpool(get_current_session, request, database)
    if fresh.record.session_id_hash != session_id:
        raise ApiError("UNAUTHORIZED", "登录状态已失效，请重新进入", 401)
    await require_admin(request, database, fresh)
    directory_employees = {
        item["userId"]: {
            "id": item["userId"], "name": item["name"], "departmentNames": item["departmentNames"],
        }
        for item in entries
    }
    for employee_id, employee in employees.items():
        directory_employees.setdefault(employee_id, employee)
    items = list(directory_employees.values())[:_EMPLOYEE_SEARCH_LIMIT]
    return success({"items": items, **({"warning": warning} if warning else {})})


def _local_employee_candidates(
    database: Session, corp_id: str, query: str,
) -> dict[str, dict[str, object]]:
    sessions = (
        select(
            UserSession.dingtalk_user_id.label("user_id"), UserSession.name,
            UserSession.departments_json,
            func.row_number().over(
                partition_by=UserSession.dingtalk_user_id,
                order_by=(UserSession.created_at.desc(), UserSession.session_id_hash.desc()),
            ).label("rank"),
        )
        .where(
            UserSession.corp_id == corp_id,
            UserSession.expires_at > utc_now(),
            UserSession.dingtalk_union_id.is_not(None),
            UserSession.dingtalk_union_id != "",
        )
        .subquery()
    )
    try:
        matches = database.execute(
            select(sessions.c.user_id, sessions.c.name, sessions.c.departments_json)
            .where(
                sessions.c.rank == 1,
                or_(
                    sessions.c.user_id.icontains(query, autoescape=True),
                    sessions.c.name.icontains(query, autoescape=True),
                ),
            )
            .order_by(
                (sessions.c.user_id == query).desc(),
                sessions.c.name, sessions.c.user_id,
            )
            .limit(_EMPLOYEE_SEARCH_LIMIT)
        ).all()
    except SQLAlchemyError:
        raise ApiError(
            "REQUEST_LOG_EMPLOYEES_UNAVAILABLE", "暂时无法查找本地员工，请重试", 503,
        ) from None
    database.rollback()
    return {
        user_id: {
            "id": user_id,
            "name": name,
            "departmentNames": list(dict.fromkeys(
                department.name for department in deserialize_directory_departments(departments)
                if department.name
            )),
        }
        for user_id, name, departments in matches
    }
