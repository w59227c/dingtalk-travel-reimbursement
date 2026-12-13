from __future__ import annotations

import asyncio
from collections.abc import Mapping, Sequence
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, StrictBool
from sqlalchemy.orm import Session

from app.core.errors import ApiError
from app.core.request_id import request_id_for
from app.database.session import get_db
from app.integrations.dingtalk.client import DingTalkOpenAPIError
from app.schemas.common import json_responses, success
from app.schemas.responses import DepartmentDirectoryData
from app.services.department_directory import DepartmentDirectory
from app.services.dingtalk import DingTalkService
from app.services.reimbursement.reimbursement_delegation_policy import normalize_directory_id
from app.services.sessions import (
    CurrentSession,
    get_current_session,
    require_admin,
    require_admin_csrf,
)

router = APIRouter(prefix="/admin/directory", tags=["admin-directory"])


class DepartmentSyncRequest(BaseModel):
    onlyIfMissing: StrictBool = False


async def _directory_response(
    request: Request, response: Response, database: Session, session_id: str,
    items: Sequence[Mapping[str, object]],
) -> dict[str, object]:
    current = get_current_session(request, database)
    if current.record.session_id_hash != session_id:
        raise ApiError("UNAUTHORIZED", "登录状态已失效，请重新进入", 401)
    await require_admin(request, database, current)
    response.headers["Cache-Control"] = "no-store"
    return success({"items": items})


@router.get(
    "/departments", response_model=None,
    responses=json_responses(200, DepartmentDirectoryData, 401, 403),
)
async def list_departments(
    request: Request,
    response: Response,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_admin)],
) -> dict[str, object]:
    response.headers["Cache-Control"] = "no-store"
    directory: DepartmentDirectory = request.app.state.department_directory
    return success(directory.status(database, current.record.corp_id))


@router.post(
    "/departments/sync", response_model=None,
    responses={
        **json_responses(200, DepartmentDirectoryData, 401, 403, 422),
        **json_responses(202, DepartmentDirectoryData),
    },
)
async def sync_departments(
    payload: DepartmentSyncRequest,
    request: Request,
    response: Response,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_admin_csrf)],
) -> dict[str, object]:
    corp_id = current.record.corp_id
    database.rollback()
    response.headers["Cache-Control"] = "no-store"
    directory: DepartmentDirectory = request.app.state.department_directory
    result = directory.start(
        corp_id, request_id_for(request), only_if_missing=payload.onlyIfMissing,
    )
    if result["syncing"]:
        response.status_code = 202
    return success(result)


@router.get("/employees")
async def search_employees(
    request: Request,
    response: Response,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_admin)],
    query: Annotated[str, Query(alias="q", min_length=1, max_length=128)],
) -> dict[str, object]:
    session_id = current.record.session_id_hash
    database.rollback()
    directory: DingTalkService = request.app.state.dingtalk_service
    entries = await directory.search_employee_entries(query.strip()) if query.strip() else []
    return await _directory_response(
        request, response, database, session_id,
        [
            {"id": item["userId"], "name": item["name"], "departmentNames": item["departmentNames"]}
            for item in entries
        ],
    )


@router.get("/labels")
async def lookup_labels(
    request: Request,
    response: Response,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_admin)],
    kind: Literal["department", "employee"],
    ids: Annotated[list[str], Query(min_length=1, max_length=20)],
) -> dict[str, object]:
    if kind == "department":
        departments: DepartmentDirectory = request.app.state.department_directory
        response.headers["Cache-Control"] = "no-store"
        return success({"items": departments.labels(database, current.record.corp_id, ids)})
    session_id = current.record.session_id_hash
    database.rollback()
    directory: DingTalkService = request.app.state.dingtalk_service
    sem = asyncio.Semaphore(5)

    async def label(raw_id: str) -> dict[str, str] | None:
        async with sem:
            try:
                item_id = normalize_directory_id(raw_id)
                employee = await directory.employee_directory_entry(item_id)
                return {"id": item_id, "name": employee.name} if employee else None
            except (ApiError, DingTalkOpenAPIError, ValueError):
                return None

    items = await asyncio.gather(*(label(value) for value in dict.fromkeys(ids)))
    return await _directory_response(
        request, response, database, session_id, [item for item in items if item is not None],
    )
