"""Claim and renew due OA work, recovering interrupted remote mutations before a new claim."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta

from sqlalchemy import func, or_, select, update
from sqlalchemy.orm import Session

from app.core.request_diagnostics import EventFields, RequestDiagnostics
from app.core.request_id import submission_request_id
from app.models.reimbursement import (
    ReimbursementSubmission,
    ReimbursementSubmissionStatus,
    ReimbursementUpload,
    ReimbursementUploadStatus,
    new_uuid,
    utc_now,
)
from app.services.materials.reimbursement_quota import SubmissionLease
from app.services.submission.reimbursement_submission_guards import (
    ReimbursementSubmissionConflict,
    bounded_retry_delay,
    lease_conditions,
    naive_utc,
    require_positive_integer,
    required_text,
)

_CLAIMABLE_STATUSES = frozenset(
    {
        ReimbursementSubmissionStatus.QUEUED.value,
        ReimbursementSubmissionStatus.VALIDATING.value,
        ReimbursementSubmissionStatus.GENERATING_EXCEL.value,
        ReimbursementSubmissionStatus.UPLOADING.value,
        ReimbursementSubmissionStatus.RECONCILING.value,
        ReimbursementSubmissionStatus.VERIFYING.value,
        ReimbursementSubmissionStatus.FAILED_RETRYABLE.value,
        ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value,
    }
)

_RESUMABLE_REMOTE_PHASES = {
    ReimbursementSubmissionStatus.VERIFYING.value: (
        "DINGTALK_OA_READBACK_INTERRUPTED", "审批回读中断，系统将继续核对原审批",
    ),
    ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value: (
        "DINGTALK_STORAGE_CLEANUP_INTERRUPTED", "附件清理中断，系统将继续核对未关联附件",
    ),
}


@dataclass(frozen=True, slots=True)
class SubmissionClaim:
    lease: SubmissionLease
    status: str
    snapshot_version: int
    form_snapshot_json: str
    oa_request_json: str | None
    operator_user_id: str | None


@dataclass(frozen=True, slots=True)
class SubmissionRecoveryResult:
    oa_create_reconciliations: int = 0
    uncertain_uploads: int = 0
    manual_reviews: int = 0
    interrupted_puts: int = 0
    interrupted_validations: int = 0
    interrupted_remote_operations: int = 0


def claim_due_submission(
    database: Session,
    *,
    corp_id: str,
    worker_id: str,
    lease_seconds: int,
    now: datetime | None = None,
    diagnostics: RequestDiagnostics | None = None,
    retry_delay: Callable[[int], int] = bounded_retry_delay,
) -> SubmissionClaim | None:
    """Optimistically claim one durable job due for work.

    An attempt is counted when a worker acquires a lease. A retryable record is
    restored to its persisted ``resume_status`` in the same CAS update.
    """

    normalized_worker = required_text(worker_id, maximum=128)
    require_positive_integer(lease_seconds, name="lease_seconds")
    claimed_at = naive_utc(now) if now is not None else utc_now()
    recover_expired_submission_leases(
        database, corp_id=corp_id, now=claimed_at, diagnostics=diagnostics, retry_delay=retry_delay,
    )

    due_conditions = (
        or_(
            ReimbursementSubmission.next_attempt_at.is_(None),
            ReimbursementSubmission.next_attempt_at <= claimed_at,
        ),
        or_(
            ReimbursementSubmission.lease_expires_at.is_(None),
            ReimbursementSubmission.lease_expires_at <= claimed_at,
        ),
    )
    for _ in range(32):
        candidate = database.scalar(
            select(ReimbursementSubmission)
            .where(
                ReimbursementSubmission.corp_id == corp_id,
                ReimbursementSubmission.status.in_(_CLAIMABLE_STATUSES),
                *due_conditions,
            )
            .order_by(
                # Claiming clears next_attempt_at. If the lease is lost, sort
                # by expiry instead of always putting interrupted work first.
                func.coalesce(
                    ReimbursementSubmission.next_attempt_at,
                    ReimbursementSubmission.lease_expires_at,
                ),
                ReimbursementSubmission.created_at,
                ReimbursementSubmission.id,
            )
            .limit(1)
        )
        if candidate is None:
            database.rollback()
            return None
        old_status = candidate.status
        effective_status = (
            candidate.resume_status
            if old_status == ReimbursementSubmissionStatus.FAILED_RETRYABLE.value
            else old_status
        )
        if effective_status not in _CLAIMABLE_STATUSES or effective_status is None:
            raise ReimbursementSubmissionConflict("submission has an invalid resume status")
        token = new_uuid()
        new_version = candidate.status_version + 1
        values: dict[str, object] = {
            "status": effective_status,
            "resume_status": None,
            "status_version": new_version,
            "attempt_count": candidate.attempt_count + 1,
            "next_attempt_at": None,
            "lease_owner": normalized_worker,
            "lease_token": token,
            "lease_expires_at": claimed_at + timedelta(seconds=lease_seconds),
            "updated_at": claimed_at,
        }
        if effective_status == ReimbursementSubmissionStatus.RECONCILING.value:
            values["reconciliation_attempt_count"] = candidate.reconciliation_attempt_count + 1
        result = database.execute(
            update(ReimbursementSubmission)
            .where(
                ReimbursementSubmission.id == candidate.id,
                ReimbursementSubmission.corp_id == candidate.corp_id,
                ReimbursementSubmission.originator_user_id == candidate.originator_user_id,
                ReimbursementSubmission.status == old_status,
                ReimbursementSubmission.resume_status == candidate.resume_status,
                ReimbursementSubmission.status_version == candidate.status_version,
                *due_conditions,
            )
            .values(**values)
            .execution_options(synchronize_session=False)
        )
        if result.rowcount != 1:
            database.rollback()
            database.expire_all()
            continue
        lease = SubmissionLease(
            corp_id=candidate.corp_id,
            user_id=candidate.originator_user_id,
            submission_id=candidate.id,
            lease_token=token,
            expected_status_version=new_version,
        )
        claim = SubmissionClaim(
            lease=lease,
            status=effective_status,
            snapshot_version=candidate.snapshot_version,
            form_snapshot_json=candidate.form_snapshot_json,
            oa_request_json=candidate.oa_request_json,
            operator_user_id=candidate.operator_user_id,
        )
        database.commit()
        database.expire_all()
        return claim
    raise ReimbursementSubmissionConflict("could not claim a due submission after contention")


def renew_submission_lease(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    lease_seconds: int,
    now: datetime | None = None,
) -> SubmissionLease:
    normalized_worker = required_text(worker_id, maximum=128)
    require_positive_integer(lease_seconds, name="lease_seconds")
    renewed_at = naive_utc(now) if now is not None else utc_now()
    new_version = lease.expected_status_version + 1
    result = database.execute(
        update(ReimbursementSubmission)
        .where(*lease_conditions(lease, worker_id=normalized_worker, now=renewed_at))
        .values(
            status_version=new_version,
            lease_expires_at=renewed_at + timedelta(seconds=lease_seconds),
            updated_at=renewed_at,
        )
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        database.rollback()
        raise ReimbursementSubmissionConflict("submission lease is stale or expired")
    database.commit()
    database.expire_all()
    return replace(lease, expected_status_version=new_version)


def record_recovered_transition(
    diagnostics: RequestDiagnostics | None,
    submission: ReimbursementSubmission,
    phase: ReimbursementSubmissionStatus,
    error_code: str | None = None,
    *,
    operation: str = "worker_transition",
    observed_at: datetime | None = None,
) -> None:
    if diagnostics is not None:
        fields: EventFields = {"kind": "oa", "operation": operation, "phase": phase.value}
        if error_code:
            fields["errorCode"] = error_code
        if observed_at is not None and observed_at.tzinfo is None:
            observed_at = observed_at.replace(tzinfo=UTC)
        diagnostics.enqueue(
            submission.corp_id, submission_request_id(submission.id), fields,
            observed_at=observed_at.timestamp() if observed_at else None,
            employee_id=submission.operator_user_id or submission.originator_user_id,
        )


def recover_expired_submission_leases(
    database: Session,
    *,
    corp_id: str,
    now: datetime | None = None,
    diagnostics: RequestDiagnostics | None = None,
    retry_delay: Callable[[int], int] = bounded_retry_delay,
) -> SubmissionRecoveryResult:
    """Fence abandoned non-idempotent calls before any job can be reclaimed.

    A lost OA-create response is reconciled; it is never retried as create. A
    lost Storage-commit response is not machine-recoverable with the documented
    API, so both the upload and its parent submission move to manual review.
    Interrupted signed PUTs and approval checks can resume after the normal
    retry delay. This lets other due jobs run even if one read keeps stalling.
    """

    cutoff = naive_utc(now) if now is not None else utc_now()
    reconciliations = 0
    uncertain_uploads = 0
    manual_reviews = 0
    interrupted_puts = 0
    interrupted_validations = 0
    interrupted_remote_operations = 0

    candidates = database.scalars(
        select(ReimbursementSubmission)
        .where(
            ReimbursementSubmission.corp_id == corp_id,
            ReimbursementSubmission.status.in_(
                {
                    ReimbursementSubmissionStatus.VALIDATING.value,
                    ReimbursementSubmissionStatus.UPLOADING.value,
                    ReimbursementSubmissionStatus.OA_CREATING.value,
                    *_RESUMABLE_REMOTE_PHASES,
                }
            ),
            or_(
                ReimbursementSubmission.lease_expires_at.is_(None),
                ReimbursementSubmission.lease_expires_at <= cutoff,
            ),
        )
        .order_by(ReimbursementSubmission.updated_at, ReimbursementSubmission.id)
    ).all()
    for candidate in candidates:
        if candidate.status != ReimbursementSubmissionStatus.OA_CREATING.value:
            initial_check = candidate.status == ReimbursementSubmissionStatus.VALIDATING.value
            uploading = candidate.status == ReimbursementSubmissionStatus.UPLOADING.value
            uploads = select(ReimbursementUpload.upload_status).where(
                ReimbursementUpload.submission_id == candidate.id,
                ReimbursementUpload.draft_id == candidate.draft_id,
            )
            statuses = set(database.scalars(uploads)) if uploading else set()
            committing_status = ReimbursementUploadStatus.COMMITTING.value
            committing = committing_status in statuses
            pending_commit = uploads.where(
                ReimbursementUpload.upload_status == committing_status,
            ).exists()
            interrupted = {
                ReimbursementUploadStatus.PUTTING.value,
                ReimbursementUploadStatus.PUT_DONE.value,
            }
            committed_status = ReimbursementUploadStatus.COMMITTED.value
            pending_status = ReimbursementUploadStatus.PENDING.value
            validation = initial_check or statuses == {committed_status}
            phase = ReimbursementSubmissionStatus.FAILED_RETRYABLE
            retry_at = cutoff + timedelta(seconds=retry_delay(candidate.attempt_count))
            if committing:
                checkpoint = pending_commit
                phase = ReimbursementSubmissionStatus.MANUAL_REVIEW
                error_code = "DINGTALK_STORAGE_COMMIT_UNCERTAIN"
                message = "附件提交结果不确定，需要人工核对"
                retry_at = None
            elif validation:
                # The final approval check still runs under UPLOADING. Only
                # resume it when all attachments have durable commit records.
                checkpoint = ReimbursementSubmission.lease_expires_at <= cutoff
                if not initial_check:
                    checkpoint &= uploads.exists() & ~uploads.where(
                        ReimbursementUpload.upload_status != committed_status
                    ).exists()
                error_code = "DINGTALK_OA_VALIDATION_INTERRUPTED"
                message = "审批核验中断，系统将自动重试"
            elif statuses.intersection(interrupted):
                # A PUT has no durable remote identity. Keep its checkpoint but
                # yield the queue to other due jobs before requesting a new ticket.
                checkpoint = ~pending_commit & uploads.where(
                    ReimbursementUpload.upload_status.in_(interrupted),
                ).exists()
                error_code = "DINGTALK_STORAGE_PUT_INTERRUPTED"
                message = "附件上传中断，系统将自动重试"
            elif pending_status in statuses and statuses <= {pending_status, committed_status}:
                # Preserve a definitive commit rejection for immediate processing.
                # PENDING alone is not evidence that the file may be uploaded.
                checkpoint = (
                    (ReimbursementSubmission.lease_expires_at <= cutoff)
                    & uploads.where(ReimbursementUpload.upload_status == pending_status).exists()
                    & ~uploads.where(
                        ReimbursementUpload.upload_status.not_in((pending_status, committed_status))
                        | (
                            (ReimbursementUpload.upload_status == pending_status)
                            & ReimbursementUpload.last_error_code.is_not(None)
                        )
                    ).exists()
                )
                error_code = "DINGTALK_STORAGE_PREPARATION_INTERRUPTED"
                message = "附件上传准备中断，系统将自动重试"
            elif candidate.status in _RESUMABLE_REMOTE_PHASES:
                # A manually resumed task without a lease is ready immediately.
                checkpoint = ReimbursementSubmission.lease_expires_at <= cutoff
                error_code, message = _RESUMABLE_REMOTE_PHASES[candidate.status]
            else:
                continue
            result = database.execute(
                update(ReimbursementSubmission)
                .where(
                    ReimbursementSubmission.id == candidate.id,
                    ReimbursementSubmission.corp_id == candidate.corp_id,
                    ReimbursementSubmission.originator_user_id == candidate.originator_user_id,
                    ReimbursementSubmission.status == candidate.status,
                    ReimbursementSubmission.status_version == candidate.status_version,
                    checkpoint,
                    or_(
                        ReimbursementSubmission.lease_expires_at.is_(None),
                        ReimbursementSubmission.lease_expires_at <= cutoff,
                    ),
                )
                .values(
                    status=phase.value,
                    resume_status=None if committing else candidate.status,
                    status_version=candidate.status_version + 1,
                    next_attempt_at=retry_at,
                    lease_owner=None,
                    lease_token=None,
                    lease_expires_at=None,
                    last_error_code=error_code,
                    last_error_message=message,
                    updated_at=cutoff,
                )
                .execution_options(synchronize_session=False)
            )
            if result.rowcount != 1:
                database.rollback()
                database.expire_all()
                continue
            if committing:
                upload_result = database.execute(
                    update(ReimbursementUpload)
                    .where(
                        ReimbursementUpload.submission_id == candidate.id,
                        ReimbursementUpload.draft_id == candidate.draft_id,
                        ReimbursementUpload.upload_status == committing_status,
                    )
                    .values(
                        upload_status=ReimbursementUploadStatus.COMMIT_UNCERTAIN.value,
                        status_version=ReimbursementUpload.status_version + 1,
                        last_error_code=error_code,
                        updated_at=cutoff,
                    )
                    .execution_options(synchronize_session=False)
                )
                uncertain_uploads += int(upload_result.rowcount or 0)
                manual_reviews += 1
            elif validation:
                interrupted_validations += 1
            elif statuses.intersection(interrupted):
                interrupted_puts += 1
            else:
                interrupted_remote_operations += 1
            database.commit()
            record_recovered_transition(diagnostics, candidate, phase, error_code)
            database.expire_all()
            continue

        deadline = candidate.reconciliation_deadline_at or cutoff
        error_code = "DINGTALK_OA_CREATE_RESULT_UNKNOWN"
        result = database.execute(
            update(ReimbursementSubmission)
            .where(
                ReimbursementSubmission.id == candidate.id,
                ReimbursementSubmission.corp_id == candidate.corp_id,
                ReimbursementSubmission.originator_user_id == candidate.originator_user_id,
                ReimbursementSubmission.status == ReimbursementSubmissionStatus.OA_CREATING.value,
                ReimbursementSubmission.status_version == candidate.status_version,
                or_(
                    ReimbursementSubmission.lease_expires_at.is_(None),
                    ReimbursementSubmission.lease_expires_at <= cutoff,
                ),
            )
            .values(
                status=ReimbursementSubmissionStatus.RECONCILING.value,
                resume_status=None,
                status_version=candidate.status_version + 1,
                next_attempt_at=cutoff,
                lease_owner=None,
                lease_token=None,
                lease_expires_at=None,
                reconciliation_deadline_at=deadline,
                last_error_code=error_code,
                last_error_message="审批创建结果不确定，正在核对",
                updated_at=cutoff,
            )
            .execution_options(synchronize_session=False)
        )
        if result.rowcount != 1:
            database.rollback()
            database.expire_all()
            continue
        database.commit()
        record_recovered_transition(
            diagnostics, candidate, ReimbursementSubmissionStatus.RECONCILING, error_code,
        )
        database.expire_all()
        reconciliations += 1

    return SubmissionRecoveryResult(
        oa_create_reconciliations=reconciliations,
        uncertain_uploads=uncertain_uploads,
        manual_reviews=manual_reviews,
        interrupted_puts=interrupted_puts,
        interrupted_validations=interrupted_validations,
        interrupted_remote_operations=interrupted_remote_operations,
    )
