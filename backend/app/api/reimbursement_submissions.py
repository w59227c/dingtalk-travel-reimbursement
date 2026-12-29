from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import UTC, datetime
from typing import Annotated, Literal
from uuid import UUID

from anyio import from_thread
from fastapi import APIRouter, Depends, Header, Request, status
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.core.errors import ApiError
from app.core.request_id import submission_request_id
from app.database.session import get_db
from app.models.reimbursement import ReimbursementSubmission, ReimbursementSubmissionStatus
from app.schemas.common import json_responses, success
from app.schemas.reimbursement_submissions import SubmitReimbursementRequest
from app.schemas.responses import SubmissionData
from app.services.oa.general_approvals import (
    GENERAL_PREFLIGHT_TIMEOUT_SECONDS,
    general_approval_deadline,
    verify_general_approvals_with_deadline,
)
from app.services.oa.oa_reimbursement_payload import (
    ReimbursementSnapshot,
    SnapshotOaInitiator,
    build_snapshot,
    collect_snapshot_source,
    is_oa_department_id,
    parse_create_command,
    parse_snapshot,
    require_submission_revision,
    serialize_snapshot,
    snapshot_sha256,
    total_changed_error,
)
from app.services.oa.oa_submission_job import public_submission_error_code
from app.services.oa.oa_submission_readback import matches_checkpointed_instance
from app.services.oa.oa_template_profiles import load_fresh_submission_catalog
from app.services.reimbursement.general_reimbursement import refresh_general_catalog
from app.services.reimbursement.reimbursement_approval_scope import verify_delegated_saved_approvals
from app.services.reimbursement.reimbursement_context import (
    get_reimbursement_reader,
    require_reimbursement_command,
    require_reimbursement_csrf,
)
from app.services.reimbursement.reimbursement_drafts import (
    draft_actor,
    history_draft_actor,
    require_owned_draft,
)
from app.services.sessions import (
    AdminAuthorization,
    CurrentSession,
    SessionIdentity,
    get_current_session,
    require_admin_authorization,
    selectable_departments,
)
from app.services.submission.reimbursement_recovery import failed_recovery_availability
from app.services.submission.reimbursement_submission_review import (
    admin_confirm_manual_review_not_created,
    admin_instance_recovery_candidate,
    admin_resume_manual_review_with_instance,
    request_submission_recheck,
)
from app.services.submission.reimbursement_submissions import (
    create_or_get_submission,
    find_owned_submission_for_draft,
    require_owned_submission,
)

router = APIRouter(tags=["reimbursement-submissions"])

_TERMINAL_STATUSES = frozenset(
    {
        ReimbursementSubmissionStatus.SUBMITTED.value,
        ReimbursementSubmissionStatus.FAILED_FINAL.value,
        ReimbursementSubmissionStatus.MANUAL_REVIEW.value,
    }
)


class AdminSubmissionRecoveryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    action: Literal["ATTACH_INSTANCE", "CONFIRM_NOT_CREATED"]
    process_instance_id: str | None = Field(
        default=None,
        alias="processInstanceId",
        min_length=1,
        max_length=128,
    )
    confirm_uncertain_uploads_absent: bool = Field(
        default=False,
        alias="confirmUncertainUploadsAbsent",
    )
    verification_note: str = Field(
        alias="verificationNote",
        min_length=1,
        max_length=500,
    )

    @field_validator("verification_note")
    @classmethod
    def validate_verification_note(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized or any(character in normalized for character in "\r\n\x00"):
            raise ValueError("verificationNote must be one line of text")
        return normalized

    @model_validator(mode="after")
    def validate_action_fields(self) -> AdminSubmissionRecoveryRequest:
        if self.action == "ATTACH_INSTANCE" and self.process_instance_id is None:
            raise ValueError("ATTACH_INSTANCE requires processInstanceId")
        if self.action == "CONFIRM_NOT_CREATED" and self.process_instance_id is not None:
            raise ValueError("CONFIRM_NOT_CREATED does not accept processInstanceId")
        return self


@router.post(
    "/oa/reimbursements/{draft_id}/submit",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=None,
    responses=json_responses(202, SubmissionData, 401, 403, 404, 409, 422, 502, 503, 504),
)
async def submit_reimbursement(
    draft_id: str,
    body: SubmitReimbursementRequest,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_reimbursement_csrf)],
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key")],
) -> dict[str, object]:
    """Lock one reviewed revision; all remote work is performed by the worker."""

    normalized_key = _normalized_idempotency_key(idempotency_key)
    actor = draft_actor(current)

    def existing_submission() -> dict[str, object] | None:
        task = find_owned_submission_for_draft(database, actor=actor, draft_id=draft_id)
        return success(_submission_data(database, task)) if task is not None else None

    existing = existing_submission()
    if existing is not None:
        return existing

    async def recover_concurrent_submission(error: ApiError) -> dict[str, object]:
        # A concurrent submit can lock the draft after the first lookup, before
        # the final CAS. Read the committed task under the same actor's scope.
        if error.code in {"REIMBURSEMENT_DRAFT_LOCKED", "REIMBURSEMENT_DRAFT_REVISION_CONFLICT"}:
            database.rollback()
            result = await run_in_threadpool(existing_submission)
            if result is not None:
                return result
        raise error

    settings = request.app.state.settings
    if not settings.dingtalk_oa_worker_enabled:
        raise ApiError(
            "OA_SUBMISSION_DISABLED",
            "钉钉 OA 提交服务尚未启用，请联系管理员",
            503,
        )
    agent_id = settings.dingtalk_agent_id
    if agent_id is None:
        raise ApiError(
            "DINGTALK_AGENT_ID_MISSING",
            "钉钉应用 AgentId 尚未配置",
            503,
        )
    login = SessionIdentity.from_record(current.record)
    originator_union_id = current.reimbursement_union_id
    originator_name = current.reimbursement_name
    if actor.operator_user_id is not None:
        # The schema read releases the transaction. Keep these values even if
        # another tab logs out before the later live-session check.
        preferred_department_id = current.record.current_department_id
    draft = require_owned_draft(database, draft_id=draft_id, actor=actor)
    try:
        require_submission_revision(draft, expected_revision=body.expected_revision)
    except ApiError as error:
        return await recover_concurrent_submission(error)
    draft_kind = draft.kind
    # Verify the live OA schemas before producing an immutable snapshot or
    # locking the draft. The helper persists DRIFTED so every session stops
    # using an outdated catalog until an administrator reconfirms it.
    database.rollback()
    factory = request.app.state.database_session_factory
    workflow = request.app.state.dingtalk_workflow
    finish_before = None
    if draft_kind == "general":
        finish_before = (
            asyncio.get_running_loop().time() + GENERAL_PREFLIGHT_TIMEOUT_SECONDS
        )
        async with general_approval_deadline(finish_before):
            await refresh_general_catalog(factory, workflow)
    else:
        await load_fresh_submission_catalog(factory, workflow)
    oa_initiator = None
    if actor.operator_user_id is not None:
        database.rollback()
        operator = await request.app.state.dingtalk_service.get_employee_identity(
            actor.operator_user_id, fresh=True
        )
        if operator.user_id != login.user_id or operator.union_id != login.union_id:
            raise ApiError("UNAUTHORIZED", "登录身份已变化，请重新进入", 401)
        # Prefer the exact selection before name deduplication. A renamed
        # department must still pass the same eligibility rules as a new one.
        departments = selectable_departments(tuple(sorted(
            (item for item in operator.departments if is_oa_department_id(item.id)),
            key=lambda item: item.id != preferred_department_id,
        )))
        if not departments:
            raise ApiError(
                "OA_INITIATOR_DEPARTMENT_UNAVAILABLE",
                "无法确认经办人的钉钉发起部门，请联系管理员",
                409,
            )
        actor = replace(
            actor, operator_department_ids=tuple(item.id for item in operator.departments)
        )
        oa_initiator = SnapshotOaInitiator(
            user_id=operator.user_id,
            union_id=operator.union_id,
            department_id=departments[0].id,
        )

    async def verify_approvals(snapshot: ReimbursementSnapshot, deadline: float) -> None:
        async with general_approval_deadline(deadline):
            if snapshot.input.general_approval_ids:
                await verify_general_approvals_with_deadline(
                    workflow,
                    user_id=actor.user_id,
                    instance_ids=list(snapshot.input.general_approval_ids),
                )

    def prepare_and_lock() -> dict[str, object]:
        # Keep the file reads, draft recovery and final CAS in one worker-owned
        # session. Release its transaction before any remote approval checks.
        with factory() as writer:
            source = collect_snapshot_source(
                writer,
                staging=request.app.state.reimbursement_staging,
                actor=actor,
                originator_union_id=originator_union_id,
                originator_name=originator_name,
                draft_id=draft_id,
                expected_revision=body.expected_revision,
                microapp_agent_id=agent_id,
                excel_template_path=settings.excel_template_path,
                max_items=settings.expense_max_items,
                ocr_timeout_seconds=settings.ocr_operation_timeout_seconds,
                oa_initiator=oa_initiator,
            )
            snapshot = build_snapshot(source)
            if (
                body.expected_total_amount is not None
                and body.expected_total_amount != snapshot.totals.total_amount
            ):
                raise total_changed_error()
            if finish_before is not None:
                if snapshot.input.general_approval_ids:
                    writer.rollback()
                from_thread.run(verify_approvals, snapshot, finish_before)
            snapshot_json = serialize_snapshot(snapshot)
            result = create_or_get_submission(
                writer,
                actor=actor,
                draft_id=draft_id,
                expected_revision=body.expected_revision,
                originator_union_id=originator_union_id,
                originator_name=originator_name,
                idempotency_key=normalized_key,
                snapshot_version=snapshot.snapshot_version,
                schema_fingerprint=snapshot.template.schema_fingerprint,
                form_snapshot_json=snapshot_json,
                snapshot_sha256=snapshot_sha256(snapshot),
                session_identity=login,
            )
            submission = require_owned_submission(
                writer,
                actor=actor,
                submission_id=result.submission_id,
            )
            return success(_submission_data(writer, submission))

    try:
        await verify_delegated_saved_approvals(
            database,
            workflow,
            actor=actor,
            draft_id=draft_id,
            expected_revision=body.expected_revision,
        )
        database.rollback()
        return await run_in_threadpool(prepare_and_lock)
    except ApiError as error:
        return await recover_concurrent_submission(error)


@router.get(
    "/oa/reimbursements/submissions/{submission_id}", response_model=None,
    responses=json_responses(200, SubmissionData, 401, 403, 404),
)
def get_reimbursement_submission(
    submission_id: str,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(get_reimbursement_reader)],
) -> dict[str, object]:
    submission = require_owned_submission(
        database,
        actor=draft_actor(current),
        submission_id=submission_id,
        allow_submitted_beneficiary=True,
    )
    return success(_submission_data(database, submission))


@router.post("/admin/oa/reimbursements/submissions/{submission_id}/recover")
async def recover_reimbursement_submission_as_admin(
    submission_id: str,
    body: AdminSubmissionRecoveryRequest,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    administrator: Annotated[AdminAuthorization, Depends(require_admin_authorization)],
) -> dict[str, object]:
    """Resolve an otherwise terminal manual-review checkpoint without recreating OA."""

    if not request.app.state.settings.dingtalk_oa_worker_enabled:
        raise ApiError("OA_SUBMISSION_DISABLED", "审批处理服务尚未启用", 503)
    login = administrator.login
    instance_id = body.process_instance_id or ""
    verified_version = None
    if body.action == "ATTACH_INSTANCE":
        candidate, instance_id = admin_instance_recovery_candidate(
            database, corp_id=login.corp_id, submission_id=submission_id,
            process_instance_id=instance_id,
        )
        if candidate.status != ReimbursementSubmissionStatus.MANUAL_REVIEW.value:
            return success(_submission_data(database, candidate))
        verified_version = candidate.status_version
        command = parse_create_command(
            candidate.oa_request_json, expected_sha256=candidate.oa_request_hash,
        )
        snapshot = parse_snapshot(
            candidate.form_snapshot_json, expected_sha256=candidate.snapshot_sha256,
        )
        database.rollback()
        instance = await request.app.state.dingtalk_workflow.get_process_instance(instance_id)
        fresh = await run_in_threadpool(get_current_session, request, database)
        if SessionIdentity.from_record(fresh.record) != login:
            raise ApiError("UNAUTHORIZED", "登录状态已失效，请重新进入", 401)
        administrator = await require_admin_authorization(request, database, fresh)
        if instance.instance_id != instance_id or not matches_checkpointed_instance(
            command, instance, lambda: snapshot,
        ):
            raise ApiError(
                "OA_READBACK_MISMATCH", "该审批与原提交不一致，请核对审批编号", 409,
            )
    database.rollback()

    def persist_recovery() -> dict[str, object]:
        with request.app.state.database_session_factory() as writer:
            if verified_version is not None:
                submission = admin_resume_manual_review_with_instance(
                    writer,
                    submission_id=submission_id,
                    process_instance_id=instance_id,
                    verified_status_version=verified_version,
                    administrator=administrator,
                    settings=request.app.state.settings,
                    verification_note=body.verification_note,
                    diagnostics=request.app.state.request_diagnostics,
                )
            else:
                submission = admin_confirm_manual_review_not_created(
                    writer,
                    administrator=administrator,
                    settings=request.app.state.settings,
                    submission_id=submission_id,
                    verification_note=body.verification_note,
                    confirm_uncertain_uploads_absent=body.confirm_uncertain_uploads_absent,
                    diagnostics=request.app.state.request_diagnostics,
                )
            return success(_submission_data(writer, submission))

    return await run_in_threadpool(persist_recovery)


@router.post("/oa/reimbursements/submissions/{submission_id}/recheck")
def recheck_reimbursement_submission(
    submission_id: str,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_reimbursement_command)],
) -> dict[str, object]:
    actor = draft_actor(current)
    existing = require_owned_submission(database, actor=actor, submission_id=submission_id)
    if existing.status == ReimbursementSubmissionStatus.SUBMITTED.value:
        return success(_submission_data(database, existing))
    if not request.app.state.settings.dingtalk_oa_worker_enabled:
        raise ApiError("OA_SUBMISSION_DISABLED", "审批核对服务尚未启用，请联系管理员", 503)
    return success(
        _submission_data(
            database,
            request_submission_recheck(
                database,
                actor=actor,
                submission_id=submission_id,
                diagnostics=request.app.state.request_diagnostics,
            )
        )
    )


@router.get(
    "/oa/reimbursements/drafts/{draft_id}/submission", response_model=None,
    responses=json_responses(200, SubmissionData, 401, 403, 404),
)
def get_reimbursement_submission_for_draft(
    draft_id: str,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(get_reimbursement_reader)],
    history: bool = False,
) -> dict[str, object]:
    """Recover an existing submission without mutating or locking its draft."""

    submission = find_owned_submission_for_draft(
        database,
        actor=history_draft_actor(database, current, draft_id) if history else draft_actor(current),
        draft_id=draft_id,
        allow_submitted_beneficiary=True,
    )
    if submission is None:
        raise ApiError("REIMBURSEMENT_SUBMISSION_NOT_FOUND", "提交记录不存在", 404)
    return success(_submission_data(database, submission))


def _submission_data(database: Session, submission: ReimbursementSubmission) -> dict[str, object]:
    error = None
    if submission.last_error_code is not None:
        error = {
            "code": public_submission_error_code(submission.last_error_code),
            "message": submission.last_error_message or "提交处理遇到问题",
            "requestId": submission_request_id(submission.id),
        }
    return {
        "submissionId": submission.id,
        "draftId": submission.draft_id,
        "status": submission.status,
        "statusVersion": submission.status_version,
        "attemptCount": submission.attempt_count,
        "processInstanceId": submission.process_instance_id,
        "businessId": submission.business_id,
        "approvalUrl": submission.approval_url,
        "error": error,
        **(
            {"recoveryAvailability": failed_recovery_availability(database, submission)}
            if submission.status == ReimbursementSubmissionStatus.FAILED_FINAL.value else {}
        ),
        "pollAfterMs": 0 if submission.status in _TERMINAL_STATUSES else 1500,
        "createdAt": _timestamp(submission.created_at),
        "updatedAt": _timestamp(submission.updated_at),
        "submittedAt": _timestamp(submission.submitted_at),
    }


def _normalized_idempotency_key(value: str) -> str:
    try:
        parsed = UUID(value)
    except (AttributeError, TypeError, ValueError):
        raise ApiError(
            "IDEMPOTENCY_KEY_INVALID",
            "Idempotency-Key 必须是 UUID",
            422,
        ) from None
    normalized = str(parsed)
    if value.lower() != normalized:
        raise ApiError(
            "IDEMPOTENCY_KEY_INVALID",
            "Idempotency-Key 必须是规范 UUID",
            422,
        )
    return normalized


def _timestamp(value: datetime | None) -> str | None:
    if value is None:
        return None
    aware = value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
    return aware.isoformat().replace("+00:00", "Z")
