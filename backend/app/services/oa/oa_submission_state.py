"""Back the OA worker with short database transactions and durable generated files."""

from __future__ import annotations

import hashlib
import logging
from collections.abc import Callable
from dataclasses import replace
from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from app.core.errors import ApiError
from app.core.request_diagnostics import RequestDiagnostics, record_diagnostic
from app.integrations.dingtalk.storage import ApprovalAttachment
from app.models.reimbursement import (
    ReimbursementSubmission,
    ReimbursementSubmissionStatus,
    ReimbursementUpload,
    ReimbursementUploadRole,
    ReimbursementUploadStatus,
    utc_now,
)
from app.services.materials.reimbursement_evidence import validate_draft_file_references
from app.services.materials.reimbursement_quota import (
    ReimbursementQuotaCoordinator,
    ReimbursementQuotaError,
)
from app.services.materials.reimbursement_quota import (
    SubmissionLease as QuotaSubmissionLease,
)
from app.services.materials.reimbursement_staging import (
    ReimbursementStaging,
    ReimbursementStagingError,
)
from app.services.oa.oa_reimbursement_payload import (
    draft_input_from_snapshot,
    generated_upload_manifest,
    parse_snapshot,
)
from app.services.oa.oa_submission_job import SubmissionJob, SubmissionLease, SubmissionUpload
from app.services.oa.oa_submission_materials import (
    SnapshotSubmissionMaterializer,
    validate_original_manifest,
)
from app.services.submission.reimbursement_submission_guards import (
    ReimbursementSubmissionConflict,
    bounded_retry_delay,
    lease_conditions,
    naive_utc,
)
from app.services.submission.reimbursement_submission_leases import (
    claim_due_submission,
    renew_submission_lease,
)
from app.services.submission.reimbursement_submission_uploads import (
    UploadCheckpoint,
    begin_upload_cleanup,
    begin_upload_commit,
    begin_upload_put,
    mark_upload_commit_uncertain,
    record_upload_cleaned,
    record_upload_committed,
    record_upload_put_done,
    remove_discarded_generated_upload,
    reset_rejected_upload_commit,
)
from app.services.submission.reimbursement_submissions import (
    advance_submission,
    begin_orphan_cleanup,
    checkpoint_oa_create,
    complete_orphan_cleanup,
    complete_verified_submission,
    fail_submission_final,
    fail_submission_retryable,
    mark_oa_create_uncertain,
    mark_submission_manual_review,
    record_oa_instance,
    reschedule_oa_reconciliation,
)

logger = logging.getLogger(__name__)


class DatabaseSubmissionState:
    """Adapter from the orchestrator port to short SQLAlchemy transactions."""

    def __init__(
        self,
        *,
        corp_id: str,
        session_factory: sessionmaker[Session],
        worker_id: str,
        quota: ReimbursementQuotaCoordinator,
        staging: ReimbursementStaging,
        materializer: SnapshotSubmissionMaterializer,
        generated_reservation_seconds: int,
        diagnostics: RequestDiagnostics | None = None,
    ) -> None:
        if not worker_id.strip():
            raise ValueError("worker_id must not be blank")
        if generated_reservation_seconds < 30:
            raise ValueError("generated_reservation_seconds must be at least thirty")
        self._corp_id = corp_id
        self._session_factory = session_factory
        self._worker_id = worker_id
        self._quota = quota
        self._staging = staging
        self._materializer = materializer
        self._generated_reservation_seconds = generated_reservation_seconds
        self._diagnostics = diagnostics

    def claim_due(
        self,
        *,
        worker_id: str,
        lease_seconds: int,
        now: datetime,
        retry_delay: Callable[[int], int] = bounded_retry_delay,
    ) -> SubmissionLease | None:
        if worker_id != self._worker_id:
            raise ValueError("worker identity does not match state adapter")
        with self._session_factory() as database:
            claim = claim_due_submission(
                database,
                corp_id=self._corp_id,
                worker_id=worker_id,
                lease_seconds=lease_seconds,
                now=now,
                diagnostics=self._diagnostics,
                retry_delay=retry_delay,
            )
        if claim is None:
            return None
        return _work_lease(
            claim.lease, ReimbursementSubmissionStatus(claim.status), claim.operator_user_id,
        )

    def renew(
        self,
        lease: SubmissionLease,
        *,
        lease_seconds: int,
        now: datetime,
    ) -> SubmissionLease:
        with self._session_factory() as database:
            renewed = renew_submission_lease(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                lease_seconds=lease_seconds,
                # The worker may have queued this renewal before the lease expired.
                now=max(utc_now(), naive_utc(now)),
            )
        return _work_lease(renewed, lease.status, lease.operator_user_id)

    def load_job(self, lease: SubmissionLease) -> SubmissionJob:
        now = utc_now()
        with self._session_factory() as database:
            submission = database.scalar(
                select(ReimbursementSubmission).where(
                    *lease_conditions(_quota_lease(lease), worker_id=self._worker_id, now=now),
                    ReimbursementSubmission.status == lease.status.value,
                )
            )
            if submission is None:
                raise ReimbursementSubmissionConflict("submission lease is stale or expired")
            rows = database.scalars(
                select(ReimbursementUpload)
                .where(ReimbursementUpload.submission_id == submission.id)
                .order_by(ReimbursementUpload.sort_order, ReimbursementUpload.id)
            ).all()
            try:
                department_id = int(submission.department_id)
                status = ReimbursementSubmissionStatus(submission.status)
                resume_status = (
                    ReimbursementSubmissionStatus(submission.resume_status)
                    if submission.resume_status is not None
                    else None
                )
                uploads = tuple(_work_upload(row) for row in rows)
            except (TypeError, ValueError):
                raise ApiError(
                    "REIMBURSEMENT_SUBMISSION_CORRUPTED",
                    "报销提交记录损坏，请联系管理员",
                    500,
                ) from None
            return SubmissionJob(
                id=submission.id,
                draft_id=submission.draft_id,
                status=status,
                resume_status=resume_status,
                process_code=submission.template_process_code,
                originator_user_id=submission.originator_user_id,
                originator_union_id=submission.originator_union_id,
                department_id=department_id,
                snapshot_json=submission.form_snapshot_json,
                snapshot_sha256=submission.snapshot_sha256,
                oa_request_json=submission.oa_request_json,
                oa_request_hash=submission.oa_request_hash,
                created_at=submission.created_at,
                oa_create_started_at=submission.oa_create_started_at,
                reconciliation_deadline_at=submission.reconciliation_deadline_at,
                process_instance_id=submission.process_instance_id,
                attempt_count=submission.attempt_count,
                uploads=uploads,
                operator_user_id=submission.operator_user_id,
                orphan_confirmation_code=submission.orphan_confirmation_code,
                last_error_code=submission.last_error_code,
            )

    def transition(
        self,
        lease: SubmissionLease,
        *,
        to_status: ReimbursementSubmissionStatus,
        next_attempt_at: datetime | None = None,
        resume_status: ReimbursementSubmissionStatus | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
    ) -> SubmissionLease:
        now = utc_now()
        database_lease = _quota_lease(lease)
        code = error_code or "REIMBURSEMENT_SUBMISSION_FAILED"
        message = error_message or "报销提交处理失败"
        with self._session_factory() as database:
            if to_status in {
                ReimbursementSubmissionStatus.VALIDATING,
                ReimbursementSubmissionStatus.GENERATING_EXCEL,
                ReimbursementSubmissionStatus.UPLOADING,
            }:
                changed = advance_submission(
                    database,
                    lease=database_lease,
                    worker_id=self._worker_id,
                    to_status=to_status,
                    now=now,
                )
                return _work_lease(changed, to_status, lease.operator_user_id)

            if to_status is ReimbursementSubmissionStatus.FAILED_RETRYABLE:
                if resume_status is not None and resume_status is not lease.status:
                    raise ValueError("resume status differs from the leased phase")
                if next_attempt_at is None:
                    raise ValueError("retryable failure requires next_attempt_at")
                version = fail_submission_retryable(
                    database,
                    lease=database_lease,
                    worker_id=self._worker_id,
                    next_attempt_at=next_attempt_at,
                    error_code=code,
                    error_message=message,
                    now=now,
                )
                return replace_lease_terminal(lease, to_status, version)

            if to_status is ReimbursementSubmissionStatus.RECONCILING:
                changed = database_lease
                if lease.status is ReimbursementSubmissionStatus.OA_CREATING:
                    changed = mark_oa_create_uncertain(
                        database,
                        lease=database_lease,
                        worker_id=self._worker_id,
                        error_code=code,
                        error_message=message,
                        now=now,
                    )
                elif lease.status is not ReimbursementSubmissionStatus.RECONCILING:
                    raise ValueError("only OA_CREATING or RECONCILING may reconcile")
                retry_at = next_attempt_at or now + timedelta(seconds=1)
                version = reschedule_oa_reconciliation(
                    database,
                    lease=changed,
                    worker_id=self._worker_id,
                    next_attempt_at=retry_at,
                    error_code=code,
                    error_message=message,
                    now=now,
                )
                return replace_lease_terminal(lease, to_status, version)

            if to_status is ReimbursementSubmissionStatus.MANUAL_REVIEW:
                version = mark_submission_manual_review(
                    database,
                    lease=database_lease,
                    worker_id=self._worker_id,
                    error_code=code,
                    error_message=message,
                    now=now,
                )
                return replace_lease_terminal(lease, to_status, version)

            if to_status is ReimbursementSubmissionStatus.FAILED_FINAL:
                if lease.status is ReimbursementSubmissionStatus.ORPHAN_CLEANUP:
                    version = complete_orphan_cleanup(
                        database,
                        lease=database_lease,
                        worker_id=self._worker_id,
                        error_code=code,
                        error_message=message,
                        now=now,
                    )
                else:
                    version = fail_submission_final(
                        database,
                        lease=database_lease,
                        worker_id=self._worker_id,
                        error_code=code,
                        error_message=message,
                        now=now,
                    )
                return replace_lease_terminal(lease, to_status, version)
        raise ValueError(f"unsupported state transition to {to_status.value}")

    def ensure_generated_excel(
        self,
        lease: SubmissionLease,
        *,
        snapshot_json: str,
        snapshot_sha256: str,
    ) -> SubmissionLease:
        job = self.load_job(lease)
        if job.snapshot_json != snapshot_json or job.snapshot_sha256 != snapshot_sha256:
            raise ReimbursementSubmissionConflict("submission snapshot changed")
        snapshot = parse_snapshot(snapshot_json, expected_sha256=snapshot_sha256)
        validate_original_manifest(snapshot, job.uploads)
        for role, sort_order in generated_upload_manifest(snapshot):
            self._ensure_generated_file(
                lease,
                job,
                role=role,
                sort_order=sort_order,
                generate=(
                    self._materializer.generate_bundle
                    if role == ReimbursementUploadRole.GENERATED_PDF
                    else self._materializer.generate_excel
                ),
            )
        return lease

    def _ensure_generated_file(
        self,
        lease: SubmissionLease,
        job: SubmissionJob,
        *,
        role: ReimbursementUploadRole,
        sort_order: int,
        generate: Callable[[SubmissionJob], tuple[str, str, bytes]],
    ) -> None:
        generated = tuple(item for item in job.uploads if item.role == role.value)
        if len(generated) > 1:
            raise ApiError(
                "REIMBURSEMENT_SUBMISSION_CORRUPTED",
                "报销单生成记录重复，请联系管理员",
                500,
            )
        if generated:
            existing = generated[0]
            if (
                existing.status is ReimbursementUploadStatus.PENDING
                and existing.size_bytes is not None
                and existing.sha256 is not None
            ):
                return
            if existing.status is ReimbursementUploadStatus.DISCARDED:
                with self._session_factory() as database:
                    remove_discarded_generated_upload(
                        database,
                        lease=_quota_lease(lease),
                        worker_id=self._worker_id,
                        upload_id=existing.id,
                        expected_status_version=existing.status_version,
                    )
            else:
                raise ApiError(
                    "REIMBURSEMENT_EXCEL_GENERATION_PENDING",
                    "报销单生成仍在恢复，请稍后重试",
                    503,
                )

        file_name, _media_type, content = generate(job)
        if len(content) > self._staging.max_object_bytes:
            raise ApiError(
                "REIMBURSEMENT_EXCEL_TOO_LARGE",
                "生成的报销单超过附件大小限制",
                413,
            )
        quota_lease = _quota_lease(lease)
        reservation = None
        try:
            reservation = self._quota.reserve_generated_upload(
                quota_lease,
                sort_order=sort_order,
                file_name=file_name,
                role=role,
                reserved_bytes=len(content),
                expires_at=utc_now() + timedelta(seconds=self._generated_reservation_seconds),
            )
            self._quota.mark_writing(quota_lease, reservation)
            staged = self._staging.write_bytes(
                reservation.staging,
                content,
                expected_size=len(content),
                expected_sha256=hashlib.sha256(content).hexdigest(),
            )
            self._quota.finalize(quota_lease, reservation, staged)
        except (ReimbursementQuotaError, ReimbursementStagingError) as exc:
            self._release_failed_generated(quota_lease, reservation)
            raise ApiError(
                "REIMBURSEMENT_STAGING_UNAVAILABLE",
                "报销单暂存空间不足，请稍后重试",
                503,
            ) from exc
        except Exception:
            self._release_failed_generated(quota_lease, reservation)
            raise

    def begin_upload_put(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
    ) -> SubmissionUpload:
        with self._session_factory() as database:
            checkpoint = begin_upload_put(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                upload_id=upload.id,
                expected_status_version=upload.status_version,
            )
        return replace_upload_checkpoint(upload, checkpoint)

    def record_upload_put_done(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
    ) -> SubmissionUpload:
        with self._session_factory() as database:
            checkpoint = record_upload_put_done(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                upload_id=upload.id,
                expected_status_version=upload.status_version,
            )
        return replace_upload_checkpoint(upload, checkpoint)

    def begin_upload_commit(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
    ) -> SubmissionUpload:
        with self._session_factory() as database:
            checkpoint = begin_upload_commit(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                upload_id=upload.id,
                expected_status_version=upload.status_version,
            )
        return replace_upload_checkpoint(upload, checkpoint)

    def record_upload_committed(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
        attachment: ApprovalAttachment,
    ) -> SubmissionUpload:
        with self._session_factory() as database:
            checkpoint = record_upload_committed(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                upload_id=upload.id,
                expected_status_version=upload.status_version,
                space_id=attachment.space_id,
                file_id=attachment.file_id,
                file_name=attachment.file_name,
                file_size=attachment.file_size,
                file_type=attachment.file_type,
            )
        return replace(
            replace_upload_checkpoint(upload, checkpoint),
            space_id=attachment.space_id,
            file_id=attachment.file_id,
            file_name=attachment.file_name.strip(),
            file_type=attachment.file_type.strip(),
            size_bytes=attachment.file_size,
        )

    def mark_upload_retryable(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
        *,
        error_code: str,
    ) -> None:
        if upload.status is ReimbursementUploadStatus.PUTTING:
            # PUT is idempotent and begin_upload_put accepts PUTTING, so the
            # persisted checkpoint itself is the retry marker.
            return
        if upload.status is not ReimbursementUploadStatus.COMMITTING:
            raise ValueError("only PUTTING or definitively rejected COMMITTING may retry")
        with self._session_factory() as database:
            reset_rejected_upload_commit(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                upload_id=upload.id,
                expected_status_version=upload.status_version,
                error_code=error_code,
            )

    def mark_upload_commit_uncertain(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
        *,
        error_code: str,
        error_message: str = "附件提交结果需要人工核对",
    ) -> None:
        with self._session_factory() as database:
            mark_upload_commit_uncertain(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                upload_id=upload.id,
                expected_status_version=upload.status_version,
                error_code=error_code,
                error_message=error_message,
            )
        record_diagnostic(
            "oa", operation="worker_transition",
            phase=ReimbursementSubmissionStatus.MANUAL_REVIEW.value, errorCode=error_code,
        )

    def confirm_orphan_cleanup(
        self,
        lease: SubmissionLease,
        *,
        confirmation_code: str,
        now: datetime,
    ) -> SubmissionLease:
        with self._session_factory() as database:
            changed = begin_orphan_cleanup(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                confirmation_code=confirmation_code,
                now=now,
            )
        return _work_lease(
            changed, ReimbursementSubmissionStatus.ORPHAN_CLEANUP, lease.operator_user_id,
        )

    def begin_upload_cleanup(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
    ) -> SubmissionUpload:
        with self._session_factory() as database:
            checkpoint = begin_upload_cleanup(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                upload_id=upload.id,
                expected_status_version=upload.status_version,
            )
        return replace_upload_checkpoint(upload, checkpoint)

    def record_upload_cleaned(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
        *,
        now: datetime,
    ) -> None:
        with self._session_factory() as database:
            record_upload_cleaned(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                upload_id=upload.id,
                expected_status_version=upload.status_version,
                now=now,
            )

    def checkpoint_oa_create(
        self,
        lease: SubmissionLease,
        *,
        request_json: str,
        request_hash: str,
        reconciliation_deadline_at: datetime,
    ) -> SubmissionLease:
        with self._session_factory() as database:
            submission = database.get(ReimbursementSubmission, lease.submission_id)
            if submission is None:
                raise ReimbursementSubmissionConflict("submission disappeared")
            snapshot = parse_snapshot(
                submission.form_snapshot_json, expected_sha256=submission.snapshot_sha256
            )
            sources = validate_draft_file_references(
                database,
                draft_id=submission.draft_id,
                draft_input=draft_input_from_snapshot(snapshot),
                require_terminal_disposition=True,
                require_submission_proofs=True,
                # Existing immutable submissions retain their frozen manifest.
                # New association policy is checked before preview/review/lock.
                require_linked_support_files=False,
            )
            actual = {
                (item.id, item.storage_key, item.size_bytes, item.sha256, item.processing_role)
                for item in sources
            }
            expected = {
                (
                    item.draft_file_id,
                    item.storage_key,
                    item.size_bytes,
                    item.sha256,
                    item.processing_role,
                )
                for item in snapshot.original_files
            }
            if actual != expected:
                raise ApiError(
                    "REIMBURSEMENT_ATTACHMENT_MANIFEST_CHANGED",
                    "待提交票据与已确认内容不一致，请重新确认",
                    409,
                )
            changed = checkpoint_oa_create(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                oa_request_json=request_json,
                oa_request_hash=request_hash,
                reconciliation_deadline_at=reconciliation_deadline_at,
            )
        return _work_lease(
            changed, ReimbursementSubmissionStatus.OA_CREATING, lease.operator_user_id,
        )

    def record_oa_instance(
        self,
        lease: SubmissionLease,
        *,
        process_instance_id: str,
    ) -> SubmissionLease:
        with self._session_factory() as database:
            changed = record_oa_instance(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                process_instance_id=process_instance_id,
            )
        return _work_lease(
            changed, ReimbursementSubmissionStatus.VERIFYING, lease.operator_user_id,
        )

    def complete_submission(
        self,
        lease: SubmissionLease,
        *,
        process_instance_id: str,
        business_id: str,
        approval_url: str | None,
        now: datetime,
    ) -> SubmissionLease:
        with self._session_factory() as database:
            version = complete_verified_submission(
                database,
                lease=_quota_lease(lease),
                worker_id=self._worker_id,
                process_instance_id=process_instance_id,
                business_id=business_id,
                approval_url=approval_url,
                now=max(utc_now(), naive_utc(now)),
            )
        return replace_lease_terminal(lease, ReimbursementSubmissionStatus.SUBMITTED, version)

    def _release_failed_generated(
        self,
        lease: QuotaSubmissionLease,
        reservation,
    ) -> None:
        if reservation is None:
            return
        try:
            self._quota.release(lease, reservation)
        except Exception as exc:
            logger.warning(
                "Generated workbook reservation cleanup deferred",
                extra={
                    "submission_id": lease.submission_id,
                    "exception_type": type(exc).__name__,
                },
            )


def _quota_lease(lease: SubmissionLease) -> QuotaSubmissionLease:
    return QuotaSubmissionLease(
        corp_id=lease.corp_id,
        user_id=lease.user_id,
        submission_id=lease.submission_id,
        lease_token=lease.token,
        expected_status_version=lease.status_version,
    )


def _work_lease(
    lease: QuotaSubmissionLease,
    status: ReimbursementSubmissionStatus,
    operator_user_id: str | None,
) -> SubmissionLease:
    return SubmissionLease(
        submission_id=lease.submission_id,
        corp_id=lease.corp_id,
        user_id=lease.user_id,
        token=lease.lease_token,
        status_version=lease.expected_status_version,
        status=status,
        operator_user_id=operator_user_id,
    )


def replace_lease_terminal(
    lease: SubmissionLease,
    status: ReimbursementSubmissionStatus,
    status_version: int,
) -> SubmissionLease:
    return replace(
        lease,
        status=status,
        status_version=status_version,
    )


def replace_upload_checkpoint(
    upload: SubmissionUpload,
    checkpoint: UploadCheckpoint,
) -> SubmissionUpload:
    if checkpoint.upload_id != upload.id:
        raise ReimbursementSubmissionConflict("upload checkpoint identity changed")
    return replace(
        upload,
        status=ReimbursementUploadStatus(checkpoint.upload_status),
        status_version=checkpoint.status_version,
    )


def _work_upload(upload: ReimbursementUpload) -> SubmissionUpload:
    return SubmissionUpload(
        id=upload.id,
        status_version=upload.status_version,
        status=ReimbursementUploadStatus(upload.upload_status),
        file_name=upload.file_name,
        file_type=upload.file_type,
        media_type=upload.media_type,
        size_bytes=upload.size_bytes,
        sha256=upload.sha256,
        sort_order=upload.sort_order,
        role=upload.role,
        local_storage_key=upload.local_storage_key,
        source_draft_file_id=upload.source_draft_file_id,
        space_id=upload.space_id,
        file_id=upload.file_id,
        last_error_code=upload.last_error_code,
    )
