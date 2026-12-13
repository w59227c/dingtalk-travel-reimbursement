from __future__ import annotations

import json
from datetime import date
from typing import Annotated, cast

from fastapi import APIRouter, Depends, Query, Request
from starlette.concurrency import run_in_threadpool

from app.core.errors import ApiError
from app.core.request_id import request_id_for
from app.core.security import token_hash
from app.domain.approval_dates import APPROVAL_QUERY_DAYS
from app.integrations.dingtalk.workflow import DingTalkWorkflowClient
from app.models.reimbursement import ReimbursementKind
from app.schemas.common import success
from app.services.calendar.attendance_calendar import attendance_calendar
from app.services.oa.general_approval_query_policy import (
    GeneralApprovalQueryPolicy,
    get_general_approval_query_policy,
)
from app.services.oa.general_approvals import general_approval_date_range
from app.services.oa.oa_template_profiles import (
    OaTemplateCatalogContract,
    require_submission_ready_catalog,
)
from app.services.oa.travel_approvals import (
    list_current_user_travel_approvals,
    requested_query_window,
    runtime_options,
)
from app.services.reimbursement.general_reimbursement import (
    general_options,
    get_general_catalog,
    subject_category,
)
from app.services.reimbursement.reimbursement_context import (
    get_reimbursement_reader,
    require_live_reimbursement_actor,
)
from app.services.sessions import CurrentSession, SessionIdentity, get_read_session

router = APIRouter(tags=["oa-reimbursements"])


@router.get("/oa/reimbursements/options")
async def get_reimbursement_options(
    request: Request,
    current: Annotated[CurrentSession, Depends(get_reimbursement_reader)],
    kind: ReimbursementKind = ReimbursementKind.TRAVEL,
    reuse_recent: Annotated[bool, Query(alias="reuseRecent")] = False,
    stored_only: Annotated[bool, Query(alias="storedOnly")] = False,
    background: bool = False,
) -> dict[str, object]:
    if kind == "general" and current.beneficiary is not None:
        raise ApiError("OA_GENERAL_SELF_ONLY", "普通费用暂只支持本人报销", 403)
    catalog = None
    if not stored_only:
        catalog = await request.app.state.reimbursement_options_reader.load(
            request.app.state.database_session_factory, request.app.state.dingtalk_workflow,
            kind=kind, reuse_recent=reuse_recent, background=background,
        )
    return success(await run_in_threadpool(_read_options, request, current, kind, catalog))


def _read_options(
    request: Request, current: CurrentSession, kind: ReimbursementKind,
    catalog: OaTemplateCatalogContract | None,
) -> dict[str, object]:
    # Both options and travel searches can resume in a burst. Revalidate in a
    # worker and release the connection there, before returning to the event loop.
    login = SessionIdentity.from_record(current.record)
    with request.app.state.database_session_factory() as database:
        login.require_active(database)
        require_live_reimbursement_actor(database, current, login.session_id_hash)
        if catalog is None:
            # A finished preview already checked the remote options. Its display sync
            # must not make another Schema request, even if workbook generation took time.
            read_catalog = (
                get_general_catalog
                if kind == ReimbursementKind.GENERAL else require_submission_ready_catalog
            )
            catalog = read_catalog(database)
        if not catalog.is_general:
            return {**runtime_options(catalog), "attendanceCalendar": attendance_calendar(database)}
    return {
        "templateConfigVersion": catalog.config_version,
        "schemaFingerprint": catalog.reimbursement.schema.fingerprint,
        "reimbursementProcessCode": catalog.reimbursement.process_code,
        "companyOptions": [item.as_dict() for item in general_options(catalog, "company")],
        "budgetCodeOptions": [
            item.as_dict() for item in general_options(catalog, "budgetCode")
        ],
        "subjectOptions": [
            {**item.as_dict(), "categoryId": subject_category(item.label)}
            for item in general_options(catalog, "subjects")
        ],
        "travelTypeOptions": [],
        "travelProfiles": [],
    }


def _general_query_policy(request: Request, login: SessionIdentity) -> GeneralApprovalQueryPolicy:
    with request.app.state.database_session_factory() as database:
        policy = get_general_approval_query_policy(
            database, login.corp_id, request.app.state.settings.dingtalk_client_id
        )
        policy.require_valid()
        return policy


@router.get("/oa/general-approvals")
async def get_current_user_general_approvals(
    request: Request,
    current: Annotated[CurrentSession, Depends(get_reimbursement_reader)],
    days: Annotated[int, Query(ge=1, le=APPROVAL_QUERY_DAYS)] = APPROVAL_QUERY_DAYS,
    from_date: Annotated[date | None, Query(alias="from")] = None,
    to_date: Annotated[date | None, Query(alias="to")] = None,
    query: Annotated[str, Query(alias="q", max_length=100)] = "",
    process_code: Annotated[str, Query(alias="processCode", max_length=256)] = "",
    cursor: Annotated[str | None, Query(min_length=1, max_length=320)] = None,
    refresh: bool = False,
) -> dict[str, object]:
    if current.beneficiary is not None:
        raise ApiError("OA_GENERAL_SELF_ONLY", "普通费用暂只支持本人报销", 403)
    date_range = general_approval_date_range(from_date, to_date, days=days)
    login = SessionIdentity.from_record(current.record)
    policy = await run_in_threadpool(_general_query_policy, request, login)
    result = await request.app.state.general_approval_browser.find(
        request.app.state.dingtalk_workflow,
        user_id=login.user_id,
        date_range=date_range,
        keyword=query.strip(),
        session_id=login.session_id_hash,
        secret=request.app.state.settings.session_secret,
        application_scope=token_hash(
            json.dumps([
                request.app.state.settings.dingtalk_corp_id,
                request.app.state.settings.dingtalk_client_id,
                request.app.state.settings.dingtalk_client_secret,
            ]),
            request.app.state.settings.session_secret,
        ),
        cursor=cursor,
        process_code=process_code.strip(),
        refresh=refresh,
        excluded_codes=policy.excluded_codes,
        policy_revision=policy.revision,
    )
    live = await run_in_threadpool(get_read_session, request)
    if SessionIdentity.from_record(live.record) != login:
        raise ApiError("UNAUTHORIZED", "登录状态已失效，请重新进入", 401)
    incomplete_reasons = cast(list[str], result["batchIncompleteReasons"])
    if incomplete_reasons:
        request.state.diagnostic_incomplete_reasons = incomplete_reasons
        result["requestId"] = request_id_for(request)
    return success(result)


@router.get("/oa/travel-approvals")
async def get_current_user_travel_approvals(
    request: Request,
    current: Annotated[CurrentSession, Depends(get_reimbursement_reader)],
    from_date: Annotated[date | None, Query(alias="from")] = None,
    to_date: Annotated[date | None, Query(alias="to")] = None,
    query: Annotated[str, Query(alias="q", max_length=100)] = "",
    reuse_recent_options: Annotated[bool, Query(alias="reuseRecentOptions")] = False,
) -> dict[str, object]:
    query_window = requested_query_window(from_date, to_date)
    catalog = await request.app.state.reimbursement_options_reader.load(
        request.app.state.database_session_factory,
        request.app.state.dingtalk_workflow,
        kind=ReimbursementKind.TRAVEL,
        reuse_recent=reuse_recent_options,
    )
    workflow: DingTalkWorkflowClient = request.app.state.dingtalk_workflow
    candidates = await list_current_user_travel_approvals(
        workflow,
        catalog,
        current_user_id=current.reimbursement_user_id,
        query_window=query_window,
        query=query,
        required_cc_user_id=current.reimbursement_operator_user_id,
    )
    options = await run_in_threadpool(
        _read_options, request, current, ReimbursementKind.TRAVEL, catalog
    )
    return success(
        {
            "templateConfigVersion": catalog.config_version,
            "reimbursementOptions": options,
            "queryWindow": query_window.as_dict(),
            "items": [candidate.as_dict() for candidate in candidates],
        }
    )
