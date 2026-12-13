"""Employee rechecks and audited administrator decisions for submissions in manual review."""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import ApiError
from app.core.request_diagnostics import RequestDiagnostics
from app.integrations.dingtalk.client import (
    MAX_OA_PROCESS_INSTANCE_ID_LENGTH,
    normalize_workflow_identifier,
)
from app.models.reimbursement import (
    ReimbursementSubmission,
    ReimbursementSubmissionRecoveryAudit,
    ReimbursementSubmissionStatus,
    ReimbursementUpload,
    ReimbursementUploadStatus,
    utc_now,
)
from app.services.oa.oa_reimbursement_payload import parse_create_command
from app.services.reimbursement.reimbursement_drafts import DraftActor
from app.services.sessions import AdminAuthorization
from app.services.submission.reimbursement_submission_guards import (
    ReimbursementSubmissionConflict,
    required_text,
)
from app.services.submission.reimbursement_submission_leases import record_recovered_transition
from app.services.submission.reimbursement_submissions import require_owned_submission


def request_submission_recheck(
    database: Session, *, actor: DraftActor, submission_id: str,
    diagnostics: RequestDiagnostics | None = None,
) -> ReimbursementSubmission:
    """Resume only readback of an already-known OA; never enqueue creation."""
    database.rollback()
    database.connection().exec_driver_sql("BEGIN IMMEDIATE")
    current = require_owned_submission(database, actor=actor, submission_id=submission_id)
    if current.status in {"SUBMITTED", "VERIFYING"}:
        return current
    if current.status != "MANUAL_REVIEW" or not current.process_instance_id:
        raise ApiError("OA_RECHECK_NOT_ALLOWED", "没有可重新核对的已创建审批，请联系管理员", 409)
    if normalize_workflow_identifier(
        current.process_instance_id, max_length=MAX_OA_PROCESS_INSTANCE_ID_LENGTH,
    ) != current.process_instance_id:
        raise ApiError("OA_INSTANCE_ID_INVALID", "已保存的审批编号格式无效，请联系管理员核对", 409)
    if (
        not current.oa_request_json
        or not current.oa_request_hash
        or not current.oa_create_started_at
    ):
        raise ApiError("OA_CREATE_CHECKPOINT_MISSING", "审批提交快照缺失，请联系管理员", 409)
    parse_create_command(current.oa_request_json, expected_sha256=current.oa_request_hash)
    now = utc_now()
    changed = database.execute(
        update(ReimbursementSubmission)
        .where(
            ReimbursementSubmission.id == current.id,
            ReimbursementSubmission.status == "MANUAL_REVIEW",
            ReimbursementSubmission.status_version == current.status_version,
            ReimbursementSubmission.process_instance_id == current.process_instance_id,
            ReimbursementSubmission.lease_token.is_(None),
        )
        .values(
            status="VERIFYING",
            resume_status=None,
            status_version=current.status_version + 1,
            next_attempt_at=now,
            last_error_code=None,
            last_error_message=None,
            updated_at=now,
        )
        .execution_options(synchronize_session=False)
    )
    if changed.rowcount != 1:
        database.rollback()
        raise ApiError("OA_RECHECK_CONFLICT", "提交状态已变化，请刷新后重试", 409)
    database.commit()
    record_recovered_transition(
        diagnostics, current, ReimbursementSubmissionStatus.VERIFYING, operation="user_recheck",
        observed_at=now,
    )
    database.expire_all()
    return require_owned_submission(database, actor=actor, submission_id=submission_id)


def admin_instance_recovery_candidate(
    database: Session,
    *,
    corp_id: str,
    submission_id: str,
    process_instance_id: str,
) -> tuple[ReimbursementSubmission, str]:
    """Find a recoverable task before fetching the candidate OA instance."""
    normalized_corp = required_text(corp_id, maximum=128)
    normalized_submission = required_text(submission_id, maximum=36)
    normalized_instance = normalize_workflow_identifier(
        process_instance_id, max_length=MAX_OA_PROCESS_INSTANCE_ID_LENGTH,
    )
    if normalized_instance is None:
        raise ApiError("OA_INSTANCE_ID_INVALID", "审批编号格式无效，请重新填写后再核对", 422)
    current = database.scalar(
        select(ReimbursementSubmission).where(
            ReimbursementSubmission.id == normalized_submission,
            ReimbursementSubmission.corp_id == normalized_corp,
        )
    )
    if current is None:
        raise ApiError("REIMBURSEMENT_SUBMISSION_NOT_FOUND", "提交记录不存在", 404)
    if (
        current.status
        in {
            ReimbursementSubmissionStatus.VERIFYING.value,
            ReimbursementSubmissionStatus.SUBMITTED.value,
        }
        and current.process_instance_id == normalized_instance
    ):
        return current, normalized_instance
    if (
        current.status != ReimbursementSubmissionStatus.MANUAL_REVIEW.value
        or current.lease_token is not None
    ):
        raise ApiError("OA_ADMIN_RECOVERY_NOT_ALLOWED", "当前提交状态不能绑定审批编号", 409)
    if current.process_instance_id is not None:
        prior_audit = database.scalar(
            select(ReimbursementSubmissionRecoveryAudit.id).where(
                ReimbursementSubmissionRecoveryAudit.submission_id == current.id,
                ReimbursementSubmissionRecoveryAudit.corp_id == normalized_corp,
                ReimbursementSubmissionRecoveryAudit.action == "ATTACH_INSTANCE",
                ReimbursementSubmissionRecoveryAudit.process_instance_id
                == current.process_instance_id,
                ReimbursementSubmissionRecoveryAudit.status_version_before < current.status_version,
            ).limit(1)
        )
        if current.business_id is not None or prior_audit is None:
            raise ApiError("OA_ADMIN_RECOVERY_NOT_ALLOWED", "只能纠正尚未确认的人工补录编号", 409)
    linked_status = ReimbursementUploadStatus.LINKED.value
    blocking_upload = database.scalar(
        select(ReimbursementUpload.upload_status)
        .where(
            ReimbursementUpload.submission_id == current.id,
            ReimbursementUpload.upload_status.in_({
                linked_status,
                ReimbursementUploadStatus.CLEANUP_PENDING.value,
                ReimbursementUploadStatus.CLEANED.value,
            }),
        )
        .order_by(ReimbursementUpload.upload_status == linked_status)
        .limit(1)
    )
    if blocking_upload is not None:
        raise ApiError(
            "OA_ADMIN_RECOVERY_NOT_ALLOWED",
            "附件已关联审批，不能变更审批编号" if blocking_upload == linked_status
            else "附件已进入清理，不能绑定审批；请核实 OA 未创建后继续清理",
            409,
        )
    if (
        not current.oa_request_json
        or not current.oa_request_hash
        or not current.oa_create_started_at
    ):
        raise ApiError("OA_CREATE_CHECKPOINT_MISSING", "审批提交快照缺失，不能自动核对", 409)
    return current, normalized_instance


def admin_resume_manual_review_with_instance(
    database: Session,
    *,
    submission_id: str,
    process_instance_id: str,
    verified_status_version: int,
    administrator: AdminAuthorization,
    settings: Settings,
    verification_note: str,
    diagnostics: RequestDiagnostics | None = None,
) -> ReimbursementSubmission:
    """Bind the externally verified instance to the same checkpoint and resume readback."""
    database.connection().exec_driver_sql("BEGIN IMMEDIATE")
    administrator.require_current_access(database, settings)
    current, normalized_instance = admin_instance_recovery_candidate(
        database, corp_id=administrator.login.corp_id, submission_id=submission_id,
        process_instance_id=process_instance_id,
    )
    if current.status != ReimbursementSubmissionStatus.MANUAL_REVIEW.value:
        return current
    if current.status_version != verified_status_version:
        raise ApiError("OA_ADMIN_RECOVERY_CONFLICT", "提交状态已变化，请刷新后重试", 409)
    submission_id = current.id
    normalized_admin = required_text(administrator.login.user_id, maximum=128)
    normalized_note = required_text(verification_note, maximum=500)
    changed_at = utc_now()
    try:
        _record_admin_recovery_audit(
            database,
            submission=current,
            action="ATTACH_INSTANCE",
            admin_user_id=normalized_admin,
            verification_note=normalized_note,
            process_instance_id=normalized_instance,
            status_after=ReimbursementSubmissionStatus.VERIFYING.value,
            created_at=changed_at,
        )
        database.flush()
        changed = database.execute(
            update(ReimbursementSubmission)
            .where(
                ReimbursementSubmission.id == current.id,
                ReimbursementSubmission.corp_id == current.corp_id,
                ReimbursementSubmission.status == ReimbursementSubmissionStatus.MANUAL_REVIEW.value,
                ReimbursementSubmission.status_version == current.status_version,
                ReimbursementSubmission.process_instance_id == current.process_instance_id,
                ReimbursementSubmission.lease_token.is_(None),
            )
            .values(
                status=ReimbursementSubmissionStatus.VERIFYING.value,
                process_instance_id=normalized_instance,
                resume_status=None,
                status_version=current.status_version + 1,
                next_attempt_at=changed_at,
                last_error_code=None,
                last_error_message=None,
                updated_at=changed_at,
            )
            .execution_options(synchronize_session=False)
        )
        if changed.rowcount != 1:
            raise ReimbursementSubmissionConflict("manual-review submission changed")
        database.commit()
        record_recovered_transition(
            diagnostics, current, ReimbursementSubmissionStatus.VERIFYING,
            operation="admin_recovery", observed_at=changed_at,
        )
        database.expire_all()
    except IntegrityError:
        database.rollback()
        raise ApiError("OA_INSTANCE_ALREADY_BOUND", "该审批编号已关联其他提交记录", 409) from None
    except ReimbursementSubmissionConflict:
        database.rollback()
        raise ApiError("OA_ADMIN_RECOVERY_CONFLICT", "提交状态已变化，请刷新后重试", 409) from None
    return database.get(ReimbursementSubmission, submission_id)


def admin_confirm_manual_review_not_created(
    database: Session,
    *,
    administrator: AdminAuthorization,
    settings: Settings,
    submission_id: str,
    verification_note: str,
    confirm_uncertain_uploads_absent: bool = False,
    diagnostics: RequestDiagnostics | None = None,
) -> ReimbursementSubmission:
    """Resume cleanup after an administrator confirms no OA was created.

    A Storage commit whose response was lost is never guessed automatically.
    The administrator must separately confirm that those remote files are also
    absent before their checkpoints can safely return to the pre-commit state.
    """

    database.connection().exec_driver_sql("BEGIN IMMEDIATE")
    administrator.require_current_access(database, settings)
    normalized_corp = required_text(administrator.login.corp_id, maximum=128)
    normalized_submission = required_text(submission_id, maximum=36)
    normalized_admin = required_text(administrator.login.user_id, maximum=128)
    normalized_note = required_text(verification_note, maximum=500)
    current = database.scalar(
        select(ReimbursementSubmission).where(
            ReimbursementSubmission.id == normalized_submission,
            ReimbursementSubmission.corp_id == normalized_corp,
        )
    )
    if current is None:
        raise ApiError("REIMBURSEMENT_SUBMISSION_NOT_FOUND", "提交记录不存在", 404)
    if (
        current.status == ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value
        and current.process_instance_id is None
        and current.orphan_confirmation_code == "ADMIN_CONFIRMED_NOT_CREATED"
    ):
        return current
    if (
        current.status != ReimbursementSubmissionStatus.MANUAL_REVIEW.value
        or current.process_instance_id is not None
        or current.lease_token is not None
    ):
        raise ApiError("OA_ADMIN_RECOVERY_NOT_ALLOWED", "当前提交状态不能确认未创建", 409)

    uncertain_statuses = {
        ReimbursementUploadStatus.COMMITTING.value,
        ReimbursementUploadStatus.COMMIT_UNCERTAIN.value,
    }
    uncertain_upload = database.scalar(
        select(ReimbursementUpload.id)
        .where(
            ReimbursementUpload.submission_id == current.id,
            ReimbursementUpload.upload_status.in_(uncertain_statuses),
        )
        .limit(1)
    )
    if uncertain_upload is not None and not confirm_uncertain_uploads_absent:
        database.rollback()
        raise ApiError(
            "OA_REMOTE_FILE_CONFIRMATION_REQUIRED",
            "存在提交结果未知的附件，请先确认钉钉文件中不存在后再继续",
            409,
        )

    changed_at = utc_now()
    try:
        changed = database.execute(
            update(ReimbursementSubmission)
            .where(
                ReimbursementSubmission.id == current.id,
                ReimbursementSubmission.corp_id == normalized_corp,
                ReimbursementSubmission.status == ReimbursementSubmissionStatus.MANUAL_REVIEW.value,
                ReimbursementSubmission.status_version == current.status_version,
                ReimbursementSubmission.process_instance_id.is_(None),
                ReimbursementSubmission.lease_token.is_(None),
            )
            .values(
                status=ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value,
                resume_status=None,
                status_version=current.status_version + 1,
                next_attempt_at=changed_at,
                orphan_confirmed_at=changed_at,
                orphan_confirmation_code="ADMIN_CONFIRMED_NOT_CREATED",
                orphan_confirmed_by_user_id=normalized_admin,
                last_error_code=None,
                last_error_message=None,
                updated_at=changed_at,
            )
            .execution_options(synchronize_session=False)
        )
        if changed.rowcount != 1:
            raise ReimbursementSubmissionConflict("manual-review submission changed")
        if uncertain_upload is not None:
            database.execute(
                update(ReimbursementUpload)
                .where(
                    ReimbursementUpload.submission_id == current.id,
                    ReimbursementUpload.upload_status.in_(uncertain_statuses),
                )
                .values(
                    upload_status=ReimbursementUploadStatus.PENDING.value,
                    status_version=ReimbursementUpload.status_version + 1,
                    put_started_at=None,
                    commit_started_at=None,
                    space_id=None,
                    file_id=None,
                    last_error_code="ADMIN_CONFIRMED_REMOTE_FILE_ABSENT",
                    updated_at=changed_at,
                )
                .execution_options(synchronize_session=False)
            )
        _record_admin_recovery_audit(
            database,
            submission=current,
            action="CONFIRM_NOT_CREATED",
            admin_user_id=normalized_admin,
            verification_note=normalized_note,
            process_instance_id=None,
            status_after=ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value,
            created_at=changed_at,
        )
        database.commit()
        record_recovered_transition(
            diagnostics, current, ReimbursementSubmissionStatus.ORPHAN_CLEANUP,
            operation="admin_recovery", observed_at=changed_at,
        )
        database.expire_all()
    except ReimbursementSubmissionConflict:
        database.rollback()
        raise ApiError("OA_ADMIN_RECOVERY_CONFLICT", "提交状态已变化，请刷新后重试", 409) from None
    return database.get(ReimbursementSubmission, normalized_submission)


def _record_admin_recovery_audit(
    database: Session,
    *,
    submission: ReimbursementSubmission,
    action: str,
    admin_user_id: str,
    verification_note: str,
    process_instance_id: str | None,
    status_after: str,
    created_at: datetime,
) -> None:
    """Stage an immutable decision for this status version with the recovery CAS."""

    database.add(
        ReimbursementSubmissionRecoveryAudit(
            submission_id=submission.id,
            corp_id=submission.corp_id,
            admin_user_id=admin_user_id,
            action=action,
            verification_note=verification_note,
            process_instance_id=process_instance_id,
            status_before=ReimbursementSubmissionStatus.MANUAL_REVIEW.value,
            status_after=status_after,
            status_version_before=submission.status_version,
            created_at=created_at,
        )
    )
