"""Local reservations and remote PUT, commit and cleanup checkpoints under a worker lease."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import delete, exists, select, update
from sqlalchemy.orm import Session

from app.models.reimbursement import (
    ReimbursementSubmission,
    ReimbursementSubmissionStatus,
    ReimbursementUpload,
    ReimbursementUploadLocalStatus,
    ReimbursementUploadRole,
    ReimbursementUploadStatus,
    utc_now,
)
from app.services.materials.reimbursement_quota import SubmissionLease
from app.services.submission.reimbursement_submission_guards import (
    PRE_COMMIT_UPLOAD_STATUSES,
    ReimbursementSubmissionConflict,
    lease_conditions,
    naive_utc,
    require_positive_integer,
    required_text,
)


@dataclass(frozen=True, slots=True)
class UploadCheckpoint:
    upload_id: str
    upload_status: str
    status_version: int


def begin_upload_put(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> UploadCheckpoint:
    """Start or safely restart the idempotent binary PUT step."""

    changed_at = naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.UPLOADING,
        now=changed_at,
    )
    if upload.upload_status not in PRE_COMMIT_UPLOAD_STATUSES:
        raise ValueError("upload PUT can only start from PENDING or restart PUTTING/PUT_DONE")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "upload_status": ReimbursementUploadStatus.PUTTING.value,
            "put_started_at": changed_at,
            "attempt_count": upload.attempt_count + 1,
            "last_error_code": None,
        },
    )


def record_upload_put_done(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> UploadCheckpoint:
    changed_at = naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.UPLOADING,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.PUTTING.value:
        raise ValueError("upload PUT completion requires PUTTING")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={"upload_status": ReimbursementUploadStatus.PUT_DONE.value},
    )


def begin_upload_commit(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> UploadCheckpoint:
    """Persist COMMITTING before calling the non-idempotent Storage commit API."""

    changed_at = naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.UPLOADING,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.PUT_DONE.value:
        raise ValueError("file commit can only start after PUT_DONE")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "upload_status": ReimbursementUploadStatus.COMMITTING.value,
            "commit_started_at": changed_at,
        },
    )


def reset_rejected_upload_commit(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    error_code: str,
    now: datetime | None = None,
) -> UploadCheckpoint:
    """Release the commit checkpoint and preserve the definitive rejection."""

    changed_at = naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.UPLOADING,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.COMMITTING.value:
        raise ValueError("only a definitively rejected COMMITTING upload can reset")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "upload_status": ReimbursementUploadStatus.PENDING.value,
            "put_started_at": None,
            "commit_started_at": None,
            "space_id": None,
            "file_id": None,
            "last_error_code": required_text(error_code, maximum=128),
        },
    )


def record_upload_committed(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    space_id: str,
    file_id: str,
    file_name: str,
    file_size: int,
    file_type: str,
    now: datetime | None = None,
) -> UploadCheckpoint:
    changed_at = naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.UPLOADING,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.COMMITTING.value:
        raise ValueError("file commit result requires COMMITTING")
    if (
        isinstance(file_size, bool)
        or not isinstance(file_size, int)
        or file_size != upload.size_bytes
    ):
        raise ValueError("committed file size differs from the locked local bytes")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "upload_status": ReimbursementUploadStatus.COMMITTED.value,
            "space_id": required_text(space_id, maximum=128),
            "file_id": required_text(file_id, maximum=128),
            "file_name": required_text(file_name, maximum=255),
            "file_type": required_text(file_type, maximum=32),
            "last_error_code": None,
        },
    )


def mark_upload_commit_uncertain(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    error_code: str,
    error_message: str,
    now: datetime | None = None,
) -> int:
    """Stop all automation when a Storage commit response is unknowable."""

    changed_at = naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.UPLOADING,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.COMMITTING.value:
        raise ValueError("only COMMITTING can become COMMIT_UNCERTAIN")
    normalized_code = required_text(error_code, maximum=128)
    normalized_message = required_text(error_message, maximum=500)
    new_submission_version = lease.expected_status_version + 1
    try:
        parent_result = database.execute(
            update(ReimbursementSubmission)
            .where(*lease_conditions(lease, worker_id=worker_id, now=changed_at))
            .values(
                status=ReimbursementSubmissionStatus.MANUAL_REVIEW.value,
                resume_status=None,
                status_version=new_submission_version,
                next_attempt_at=None,
                lease_owner=None,
                lease_token=None,
                lease_expires_at=None,
                last_error_code=normalized_code,
                last_error_message=normalized_message,
                updated_at=changed_at,
            )
            .execution_options(synchronize_session=False)
        )
        if parent_result.rowcount != 1:
            raise ReimbursementSubmissionConflict("submission lease is stale or expired")
        upload_result = database.execute(
            update(ReimbursementUpload)
            .where(
                ReimbursementUpload.id == upload.id,
                ReimbursementUpload.submission_id == lease.submission_id,
                ReimbursementUpload.status_version == expected_status_version,
                ReimbursementUpload.upload_status == ReimbursementUploadStatus.COMMITTING.value,
            )
            .values(
                upload_status=ReimbursementUploadStatus.COMMIT_UNCERTAIN.value,
                status_version=expected_status_version + 1,
                last_error_code=normalized_code,
                updated_at=changed_at,
            )
            .execution_options(synchronize_session=False)
        )
        if upload_result.rowcount != 1:
            raise ReimbursementSubmissionConflict("upload checkpoint changed")
        database.commit()
        database.expire_all()
    except Exception:
        database.rollback()
        raise
    return new_submission_version


def begin_upload_cleanup(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> UploadCheckpoint:
    """Persist CLEANUP_PENDING before the non-idempotent remote recycle/delete."""

    changed_at = naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.ORPHAN_CLEANUP,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.COMMITTED.value:
        raise ValueError("only a committed orphan file can enter cleanup")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "upload_status": ReimbursementUploadStatus.CLEANUP_PENDING.value,
            "cleanup_started_at": changed_at,
        },
    )


def record_upload_cleaned(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> UploadCheckpoint:
    changed_at = naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.ORPHAN_CLEANUP,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.CLEANUP_PENDING.value:
        raise ValueError("remote cleanup completion requires CLEANUP_PENDING")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "upload_status": ReimbursementUploadStatus.CLEANED.value,
            "cleaned_at": changed_at,
        },
    )


def remove_discarded_generated_upload(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> bool:
    """Remove a terminal failed generated-file reservation before its retry."""

    changed_at = naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.GENERATING_EXCEL,
        now=changed_at,
    )
    if (
        upload.role
        not in {
            ReimbursementUploadRole.GENERATED_EXCEL.value,
            ReimbursementUploadRole.GENERATED_PDF.value,
        }
        or upload.upload_status != ReimbursementUploadStatus.DISCARDED.value
        or upload.local_status != ReimbursementUploadLocalStatus.DELETED.value
        or upload.local_deleted_at is None
        or upload.space_id is not None
        or upload.file_id is not None
    ):
        raise ReimbursementSubmissionConflict(
            "only a fully discarded local generated upload can be replaced"
        )
    try:
        result = database.execute(
            delete(ReimbursementUpload).where(
                ReimbursementUpload.id == upload.id,
                ReimbursementUpload.submission_id == lease.submission_id,
                ReimbursementUpload.status_version == expected_status_version,
                ReimbursementUpload.role == upload.role,
                ReimbursementUpload.upload_status == ReimbursementUploadStatus.DISCARDED.value,
                ReimbursementUpload.local_status == ReimbursementUploadLocalStatus.DELETED.value,
                ReimbursementUpload.local_deleted_at.is_not(None),
                ReimbursementUpload.space_id.is_(None),
                ReimbursementUpload.file_id.is_(None),
                exists(
                    select(ReimbursementSubmission.id).where(
                        *lease_conditions(lease, worker_id=worker_id, now=changed_at),
                        ReimbursementSubmission.status
                        == ReimbursementSubmissionStatus.GENERATING_EXCEL.value,
                    )
                ),
            )
        )
        if result.rowcount != 1:
            raise ReimbursementSubmissionConflict(
                "discarded generated upload changed before replacement"
            )
        database.commit()
        database.expire_all()
    except Exception:
        database.rollback()
        raise
    return True


def _require_leased_upload(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    submission_status: ReimbursementSubmissionStatus,
    now: datetime,
) -> ReimbursementUpload:
    require_positive_integer(expected_status_version, name="expected_status_version")
    normalized_upload_id = required_text(upload_id, maximum=36)
    normalized_worker = required_text(worker_id, maximum=128)
    upload = database.scalar(
        select(ReimbursementUpload)
        .join(
            ReimbursementSubmission,
            ReimbursementSubmission.id == ReimbursementUpload.submission_id,
        )
        .where(
            ReimbursementUpload.id == normalized_upload_id,
            ReimbursementUpload.submission_id == lease.submission_id,
            ReimbursementUpload.status_version == expected_status_version,
            ReimbursementSubmission.status == submission_status.value,
            *lease_conditions(lease, worker_id=normalized_worker, now=now),
        )
    )
    if upload is None:
        database.rollback()
        raise ReimbursementSubmissionConflict(
            "upload ownership, status version, or submission lease changed"
        )
    return upload


def _upload_update(
    database: Session,
    *,
    upload: ReimbursementUpload,
    lease: SubmissionLease,
    worker_id: str,
    now: datetime,
    values: dict[str, object],
) -> UploadCheckpoint:
    normalized_worker = required_text(worker_id, maximum=128)
    old_version = upload.status_version
    new_version = old_version + 1
    if any(
        forbidden in values
        for forbidden in {
            "id",
            "submission_id",
            "draft_id",
            "status_version",
            "updated_at",
        }
    ):
        raise ValueError("unsafe upload checkpoint update")
    result = database.execute(
        update(ReimbursementUpload)
        .where(
            ReimbursementUpload.id == upload.id,
            ReimbursementUpload.submission_id == lease.submission_id,
            ReimbursementUpload.status_version == old_version,
            exists(
                select(ReimbursementSubmission.id).where(
                    *lease_conditions(lease, worker_id=normalized_worker, now=now)
                )
            ),
        )
        .values(**values, status_version=new_version, updated_at=now)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        database.rollback()
        raise ReimbursementSubmissionConflict("upload checkpoint changed")
    try:
        database.commit()
        database.expire_all()
    except Exception:
        database.rollback()
        raise
    return UploadCheckpoint(
        upload_id=upload.id,
        upload_status=str(values.get("upload_status", upload.upload_status)),
        status_version=new_version,
    )
