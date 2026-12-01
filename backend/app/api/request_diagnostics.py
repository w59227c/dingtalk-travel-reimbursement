from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator
from sqlalchemy import or_, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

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
from app.services.sessions import CurrentSession, require_admin_read_csrf

router = APIRouter(tags=["request-diagnostics"])
Admin = Annotated[CurrentSession, Depends(require_admin_read_csrf)]
LogId = Annotated[int, Field(gt=0, le=2**63 - 1, strict=True)]
Hours = Literal[1, 24, 168, 336]
EmployeeId = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]


class RequestLogSearch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    request_id: str = Field(alias="requestId", min_length=1, max_length=64)
    after_id: LogId | None = Field(default=None, alias="afterId")

    @field_validator("request_id")
    @classmethod
    def validate_request_id(cls, value: str) -> str:
        if not is_request_id(value):
            raise ValueError("invalid request ID")
        return value


class RequestCursor(BaseModel):
    model_config = ConfigDict(extra="forbid")
    snapshot_id: LogId = Field(alias="snapshotId")
    before_id: LogId = Field(alias="beforeId")


class RequestLogList(BaseModel):
    model_config = ConfigDict(extra="forbid")
    hours: Hours = 24
    category: Literal[
        "all", "files", "ocr", "approvals", "excel", "oa", "settings", "dingtalk", "other"
    ] = "all"
    outcome: Literal["all", "abnormal", "warning", "failure", "success", "processing"] = "abnormal"
    employee_id: EmployeeId | None = Field(default=None, alias="employeeId")
    cursor: RequestCursor | None = None


class SystemEventList(BaseModel):
    model_config = ConfigDict(extra="forbid")
    hours: Hours = 168
    before_id: LogId | None = Field(default=None, alias="beforeId")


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


@router.post("/admin/diagnostics/request-logs/employees")
def search_request_log_employees(
    body: RequestLogEmployeeSearch,
    response: Response,
    current: Admin,
    database: Annotated[Session, Depends(get_db)],
) -> dict[str, object]:
    try:
        matches = database.execute(
            select(UserSession.dingtalk_user_id, UserSession.name)
            .where(
                UserSession.corp_id == current.record.corp_id,
                UserSession.expires_at > utc_now(),
                UserSession.dingtalk_union_id.is_not(None),
                UserSession.dingtalk_union_id != "",
                or_(
                    UserSession.dingtalk_user_id.icontains(body.query, autoescape=True),
                    UserSession.name.icontains(body.query, autoescape=True),
                ),
            )
            .distinct()
            .order_by(UserSession.name, UserSession.dingtalk_user_id)
            .limit(20)
        ).all()
    except SQLAlchemyError:
        raise ApiError(
            "REQUEST_LOG_EMPLOYEES_UNAVAILABLE", "暂时无法查找本地员工，请重试", 503,
        ) from None
    employees = {user_id: name for user_id, name in matches}
    response.headers["Cache-Control"] = "no-store"
    return success({
        "items": [{"id": user_id, "name": name} for user_id, name in employees.items()],
    })
