from __future__ import annotations

from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.errors import ApiError
from app.core.request_id import request_id_for
from app.database.session import get_db
from app.domain.subsidy import MAX_DAILY_SUBSIDY, TripType
from app.integrations.dingtalk.workflow import WorkflowTemplateDirectoryInterrupted
from app.schemas.common import success
from app.schemas.primitives import DecimalString
from app.services.application_settings import (
    MAX_ADDITIONAL_ADMINS,
    MAX_ADMIN_DEPARTMENTS,
    MAX_APP_TITLE_LENGTH,
    get_admin_settings_snapshot,
    get_expense_settings,
    normalize_admin_departments,
    update_expense_settings,
)
from app.services.oa.general_approval_query_policy import (
    MAX_EXCLUDED_TEMPLATES,
    PROCESS_CODE_PATTERN,
    cache_enterprise_directory,
    get_general_approval_query_policy,
    read_cached_enterprise_directory,
    update_general_approval_query_policy,
)
from app.services.oa.general_approvals import read_general_approval_directory
from app.services.reimbursement.reimbursement_delegation_policy import (
    MAX_DELEGATION_GRANTS,
    DelegationPolicy,
    get_delegation_policy,
    normalize_grant_ids,
    update_delegation_policy,
)
from app.services.sessions import (
    CurrentSession,
    get_current_session,
    get_read_session,
    has_admin_access,
    require_admin,
    require_admin_csrf,
    require_admin_read_csrf,
)
from app.services.submission.reimbursement_statistics import monthly_reimbursement_statistics

router = APIRouter(tags=["settings"])


class SubsidyRatesWrite(BaseModel):
    model_config = ConfigDict(extra="forbid")

    business: DecimalString = Field(ge=0, le=MAX_DAILY_SUBSIDY)
    short_term_project: DecimalString = Field(ge=0, le=MAX_DAILY_SUBSIDY)
    long_term_project: DecimalString = Field(ge=0, le=MAX_DAILY_SUBSIDY)
    same_city_project: DecimalString = Field(ge=0, le=MAX_DAILY_SUBSIDY)
    short_term_internal: DecimalString = Field(ge=0, le=MAX_DAILY_SUBSIDY)
    long_term_internal: DecimalString = Field(ge=0, le=MAX_DAILY_SUBSIDY)
    short_term_overseas: DecimalString = Field(ge=0, le=MAX_DAILY_SUBSIDY)
    long_term_overseas: DecimalString = Field(ge=0, le=MAX_DAILY_SUBSIDY)

    @field_validator(
        "business",
        "short_term_project",
        "long_term_project",
        "same_city_project",
        "short_term_internal",
        "long_term_internal",
        "short_term_overseas",
        "long_term_overseas",
    )
    @classmethod
    def validate_money_scale(cls, value: Decimal) -> Decimal:
        if value.as_tuple().exponent < -2:
            raise ValueError("subsidy rates support at most two decimal places")
        return value.quantize(Decimal("0.01"))

    def as_domain_mapping(self) -> dict[TripType, Decimal]:
        return {
            TripType.BUSINESS: self.business,
            TripType.SHORT_TERM_PROJECT: self.short_term_project,
            TripType.LONG_TERM_PROJECT: self.long_term_project,
            TripType.SAME_CITY_PROJECT: self.same_city_project,
            TripType.SHORT_TERM_INTERNAL: self.short_term_internal,
            TripType.LONG_TERM_INTERNAL: self.long_term_internal,
            TripType.SHORT_TERM_OVERSEAS: self.short_term_overseas,
            TripType.LONG_TERM_OVERSEAS: self.long_term_overseas,
        }


class SettingsWrite(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    expected_revision: str = Field(alias="expectedRevision", pattern=r"^[a-f0-9]{64}$")

    subsidy_rates: SubsidyRatesWrite = Field(alias="subsidyRates")
    calculation_mode: Literal["half_day_12"] = Field(alias="calculationMode")
    app_title: str = Field(alias="appTitle", min_length=1, max_length=MAX_APP_TITLE_LENGTH)
    admin_user_ids: list[str] = Field(alias="adminUserIds", max_length=MAX_ADDITIONAL_ADMINS)
    admin_department_ids: list[str] | None = Field(
        default=None, alias="adminDepartmentIds", max_length=MAX_ADMIN_DEPARTMENTS
    )

    @field_validator("admin_department_ids")
    @classmethod
    def normalize_department_ids(cls, values: list[str] | None) -> list[str] | None:
        return list(normalize_admin_departments(values)) if values is not None else None

    @field_validator("app_title")
    @classmethod
    def normalize_title(cls, value: str) -> str:
        value = value.strip()
        if not value or any(ord(char) < 32 for char in value):
            raise ValueError("invalid application title")
        return value

    @field_validator("admin_user_ids")
    @classmethod
    def normalize_admin_ids(cls, values: list[str]) -> list[str]:
        normalized = [value.strip() for value in values]
        if len(set(normalized)) != len(normalized) or any(
            not value or len(value) > 128 or "," in value or any(ord(char) < 33 for char in value)
            for value in normalized
        ):
            raise ValueError("invalid administrator userId")
        return normalized


@router.get("/settings")
def get_application_settings(
    database: Annotated[Session, Depends(get_db)],
    _current: Annotated[CurrentSession, Depends(get_read_session)],
) -> dict[str, object]:
    return success(get_expense_settings(database).as_api_dict())


@router.get("/admin/settings")
def get_admin_application_settings(
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    _current: Annotated[CurrentSession, Depends(require_admin)],
) -> dict[str, object]:
    settings = get_admin_settings_snapshot(database, _current.record.corp_id).as_api_dict()
    return success(
        settings
        | {
            "environmentAdminUserIds": sorted(request.app.state.settings.admin_ids),
        }
    )


@router.put("/admin/settings")
def update_application_settings(
    body: SettingsWrite,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    _current: Annotated[CurrentSession, Depends(require_admin_csrf)],
) -> dict[str, object]:
    settings = update_expense_settings(
        database,
        daily_rates=body.subsidy_rates.as_domain_mapping(),
        calculation_mode=body.calculation_mode,
        app_title=body.app_title,
        additional_admin_ids=tuple(body.admin_user_ids),
        additional_admin_department_ids=(
            tuple(body.admin_department_ids) if body.admin_department_ids is not None else None
        ),
        corp_id=_current.record.corp_id,
        expected_revision=body.expected_revision,
    )
    return success(
        settings.as_api_dict()
        | {
            "environmentAdminUserIds": sorted(request.app.state.settings.admin_ids),
        }
    )


class DelegationPolicyWrite(BaseModel):
    model_config = ConfigDict(extra="forbid")

    employee_user_ids: list[str] = Field(alias="employeeUserIds", max_length=MAX_DELEGATION_GRANTS)
    department_ids: list[str] = Field(alias="departmentIds", max_length=MAX_DELEGATION_GRANTS)
    expected_revision: str = Field(alias="expectedRevision", pattern=r"^[0-9a-f]{64}$")

    @field_validator("employee_user_ids", "department_ids")
    @classmethod
    def validate_grants(cls, values: list[str]) -> list[str]:
        return list(normalize_grant_ids(values))


@router.get("/admin/reimbursement-statistics")
def get_reimbursement_statistics(
    month: Annotated[str, Query(pattern=r"^[0-9]{4}-[0-9]{2}$")],
    response: Response,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_admin)],
) -> dict[str, object]:
    response.headers["Cache-Control"] = "no-store"
    return success(monthly_reimbursement_statistics(database, current.record.corp_id, month))


@router.get("/admin/reimbursement-delegation")
def get_reimbursement_delegation_settings(
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_admin)],
) -> dict[str, object]:
    policy = get_delegation_policy(database, current.record.corp_id, allow_invalid=True)
    return success(policy.as_dict())


@router.put("/admin/reimbursement-delegation")
def update_reimbursement_delegation_settings(
    body: DelegationPolicyWrite,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_admin_csrf)],
) -> dict[str, object]:
    policy = update_delegation_policy(
        database,
        corp_id=current.record.corp_id,
        proposed=DelegationPolicy(tuple(body.employee_user_ids), tuple(body.department_ids)),
        expected_revision=body.expected_revision,
    )
    return success(policy.as_dict())


class GeneralApprovalQueryPolicyWrite(BaseModel):
    model_config = ConfigDict(extra="forbid")

    excluded_process_codes: list[
        Annotated[str, Field(pattern=f"^{PROCESS_CODE_PATTERN}$")]
    ] = Field(
        alias="excludedProcessCodes", max_length=MAX_EXCLUDED_TEMPLATES,
    )
    expected_revision: str = Field(alias="expectedRevision", pattern=r"^[0-9a-f]{64}$")

    @field_validator("excluded_process_codes")
    @classmethod
    def unique_codes(cls, values: list[str]) -> list[str]:
        if len(set(values)) != len(values):
            raise ValueError("审批模板代码不能重复")
        return sorted(values)


async def _recheck_policy_admin(
    request: Request, database: Session, actor: tuple[str, str, str],
) -> None:
    database.rollback()
    live = await run_in_threadpool(get_current_session, request, database)
    live_actor = (
        live.record.session_id_hash, live.reimbursement_user_id,
        live.reimbursement_union_id,
    )
    if live_actor != actor:
        raise ApiError("UNAUTHORIZED", "登录状态已失效，请重新进入", 401)
    if not await has_admin_access(request, database, live, fresh_directory=True):
        raise ApiError("FORBIDDEN", "仅管理员可以执行此操作", 403)


@router.get("/admin/general-approval-query-policy")
def read_general_approval_query_policy(
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_admin)],
) -> dict[str, object]:
    return success(get_general_approval_query_policy(
        database, current.record.corp_id, request.app.state.settings.dingtalk_client_id,
    ).as_dict())


@router.post("/admin/general-approval-query-templates")
async def read_general_approval_query_templates(
    request: Request,
    response: Response,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_admin_read_csrf)],
    refresh: bool = False,
) -> dict[str, object]:
    response.headers["Cache-Control"] = "no-store"
    corp_id, client_id = current.record.corp_id, request.app.state.settings.dingtalk_client_id
    actor = (
        current.record.session_id_hash, current.reimbursement_user_id,
        current.reimbursement_union_id,
    )
    observed, cached = read_cached_enterprise_directory(database, corp_id, client_id)
    limit_reached = False
    if cached is not None and not refresh:
        templates, complete = cached, True
        await _recheck_policy_admin(request, database, actor)
    else:
        database.rollback()
        async with request.app.state.enterprise_approval_directory_lock:
            previous, cached = await run_in_threadpool(
                read_cached_enterprise_directory, database, corp_id, client_id
            )
            database.rollback()
            updated_while_waiting = cached is not None and previous != observed
            if cached is not None and updated_while_waiting:
                # A concurrent request completed the same directory read while this one waited.
                templates, complete = cached, True
            else:
                try:
                    templates, complete = await read_general_approval_directory(
                        request.app.state.dingtalk_workflow,
                    )
                except WorkflowTemplateDirectoryInterrupted as exc:
                    templates, complete, limit_reached = exc.templates, False, True
            await _recheck_policy_admin(request, database, actor)
            if complete and not updated_while_waiting:
                database.rollback()
                await run_in_threadpool(
                    cache_enterprise_directory,
                    database,
                    corp_id,
                    client_id,
                    previous=previous,
                    templates=templates,
                )
    if not complete:
        request.state.diagnostic_incomplete_reasons = [
            "directoryLimit" if limit_reached else "directory",
        ]
    return success({
        "items": [{"processCode": item.process_code, "name": item.name} for item in templates],
        "complete": complete,
        **({"limitReached": True} if limit_reached else {}),
        **({"requestId": request_id_for(request)} if not complete else {}),
    })


@router.put("/admin/general-approval-query-policy")
async def write_general_approval_query_policy(
    body: GeneralApprovalQueryPolicyWrite,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_admin_csrf)],
) -> dict[str, object]:
    corp_id, client_id = current.record.corp_id, request.app.state.settings.dingtalk_client_id
    actor = (
        current.record.session_id_hash, current.reimbursement_user_id,
        current.reimbursement_union_id,
    )
    policy = get_general_approval_query_policy(database, corp_id, client_id)
    directory_names: dict[str, str] = {}
    if set(body.excluded_process_codes) - set(policy.excluded_codes):
        database.rollback()
        try:
            templates, complete = await read_general_approval_directory(
                request.app.state.dingtalk_workflow,
            )
        except WorkflowTemplateDirectoryInterrupted as exc:
            await _recheck_policy_admin(request, database, actor)
            raise exc.error from None
        await _recheck_policy_admin(request, database, actor)
        if not complete:
            raise ApiError(
                "GENERAL_APPROVAL_QUERY_DIRECTORY_INCOMPLETE",
                "企业模板目录尚未读取完整，请重试；仍可取消已有排除项或恢复全部查询",
                503,
            )
        directory_names = {item.process_code: item.name for item in templates}
    database.rollback()
    saved = await run_in_threadpool(
        update_general_approval_query_policy,
        database,
        corp_id=corp_id,
        client_id=client_id,
        excluded_codes=tuple(body.excluded_process_codes),
        expected_revision=body.expected_revision,
        directory_names=directory_names,
    )
    return success(saved.as_dict())
