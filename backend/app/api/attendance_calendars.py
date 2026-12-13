import asyncio
from typing import Annotated

from fastapi import APIRouter, Depends, Path, Query, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.errors import ApiError
from app.core.request_diagnostics import SystemIssue
from app.core.request_id import request_id_for
from app.database.session import get_db
from app.schemas.common import success
from app.services.calendar.attendance_calendar import (
    MAX_BODY_BYTES,
    NoticeApply,
    NoticeInput,
    apply_notice,
    calendar_for_edit,
    delete_calendar,
    list_calendars,
    preview_notice,
)
from app.services.calendar.attendance_calendar_sync import MESSAGES
from app.services.sessions import CurrentSession, require_admin, require_admin_csrf

router = APIRouter(tags=["attendance-calendars"])


class FetchYear(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    year: int = Field(ge=1, le=9999)


@router.get("/admin/attendance-calendars/sync")
async def calendar_sync_status(
    request: Request,
    _current: Annotated[CurrentSession, Depends(require_admin)],
):
    return success(await asyncio.to_thread(request.app.state.attendance_calendar_sync.status))


@router.post("/admin/attendance-calendars/sync")
async def calendar_sync_check(
    body: FetchYear,
    request: Request,
    response: Response,
    _current: Annotated[CurrentSession, Depends(require_admin_csrf)],
):
    request_id = request_id_for(request)
    result = await request.app.state.attendance_calendar_sync.check(
        body.year, force=True, request_id=request_id,
    )
    attempt: dict[str, object] = {"year": body.year, "outcome": result.outcome}
    if result.error_code:
        code = f"CALENDAR_SYNC_{result.error_code.upper()}"
        request.state.diagnostic_error_code = code
        attempt.update(errorCode=code, message=MESSAGES[result.error_code], requestId=request_id)
    elif result.outcome == "deferred":
        response.status_code = status.HTTP_202_ACCEPTED
    return success({**result.status, "attempt": attempt})


async def _body(request: Request, model: type[NoticeInput]):
    if request.headers.get("content-type", "").split(";")[0].strip() != "application/json":
        raise ApiError("ATTENDANCE_NOTICE_INVALID", "请粘贴完整年度通知或年度 JSON", 422)
    content = bytearray()
    async for chunk in request.stream():
        if len(content) + len(chunk) > MAX_BODY_BYTES:
            raise ApiError(
                "ATTENDANCE_NOTICE_TOO_LARGE", "内容过长，请仅粘贴年度通知或年度 JSON", 413
            )
        content.extend(chunk)
    try:
        return model.model_validate_json(content)
    except ValidationError:
        # Never reflect a pasted document or validation input in errors/logs.
        raise ApiError(
            "ATTENDANCE_NOTICE_INVALID", "内容输入无效，最多 20000 字；请重新解析后保存", 422
        ) from None


@router.get("/admin/attendance-calendars")
def get_calendars(
    database: Annotated[Session, Depends(get_db)],
    _current: Annotated[CurrentSession, Depends(require_admin)],
):
    return success({"items": list_calendars(database)})


@router.post("/admin/attendance-calendars/parse")
async def parse_calendar(
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    _current: Annotated[CurrentSession, Depends(require_admin_csrf)],
):
    body = await _body(request, NoticeInput)
    return success(preview_notice(database, body.text, body.correction, body.editContext))


@router.get("/admin/attendance-calendars/{year}/edit")
def get_calendar_for_edit(
    year: Annotated[int, Path(ge=1, le=9999)],
    database: Annotated[Session, Depends(get_db)],
    _current: Annotated[CurrentSession, Depends(require_admin)],
):
    return success(calendar_for_edit(database, year))


@router.post("/admin/attendance-calendars/apply")
async def apply_calendar(
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    _current: Annotated[CurrentSession, Depends(require_admin_csrf)],
):
    body = await _body(request, NoticeApply)
    result = await run_in_threadpool(apply_notice, database, body)
    for year in result["items"]:
        if year["complete"]:
            request.app.state.request_diagnostics.observe_system(
                SystemIssue.CALENDAR_FETCH, failed=False, subject=year["year"],
            )
    return success(result)


@router.delete("/admin/attendance-calendars/{year}")
def remove_calendar(
    year: int,
    database: Annotated[Session, Depends(get_db)],
    _current: Annotated[CurrentSession, Depends(require_admin_csrf)],
    revision: Annotated[str, Query(min_length=1, max_length=36)],
):
    return success({"items": delete_calendar(database, year, revision)})
