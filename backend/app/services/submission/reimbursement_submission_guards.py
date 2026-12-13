"""Shared validation and worker lease predicates for submission writes."""

from __future__ import annotations

from datetime import UTC, datetime

from app.models.reimbursement import (
    ReimbursementSubmission,
    ReimbursementUploadStatus,
)
from app.services.materials.reimbursement_quota import SubmissionLease

PRE_COMMIT_UPLOAD_STATUSES = frozenset(
    {
        ReimbursementUploadStatus.PENDING.value,
        ReimbursementUploadStatus.PUTTING.value,
        ReimbursementUploadStatus.PUT_DONE.value,
    }
)


class ReimbursementSubmissionConflict(RuntimeError):
    """A submission or upload changed since the caller's CAS snapshot."""


def bounded_retry_delay(attempt_count: int, *, base: int = 5, maximum: int = 300) -> int:
    exponent = max(0, min(int(attempt_count), 20))
    return min(maximum, base * (2**exponent))


def lease_conditions(
    lease: SubmissionLease,
    *,
    worker_id: str,
    now: datetime,
) -> tuple[object, ...]:
    if not isinstance(lease, SubmissionLease):
        raise ValueError("submission lease is required")
    require_positive_integer(
        lease.expected_status_version,
        name="expected_status_version",
    )
    return (
        ReimbursementSubmission.id == required_text(lease.submission_id, maximum=36),
        ReimbursementSubmission.corp_id == required_text(lease.corp_id, maximum=128),
        ReimbursementSubmission.originator_user_id == required_text(lease.user_id, maximum=128),
        ReimbursementSubmission.status_version == lease.expected_status_version,
        ReimbursementSubmission.lease_owner == required_text(worker_id, maximum=128),
        ReimbursementSubmission.lease_token == required_text(lease.lease_token, maximum=64),
        ReimbursementSubmission.lease_expires_at.is_not(None),
        ReimbursementSubmission.lease_expires_at > now,
    )


def required_text(value: str, *, maximum: int) -> str:
    if not isinstance(value, str):
        raise ValueError("text value is invalid")
    normalized = value.strip()
    if not normalized or len(normalized) > maximum or any(c in normalized for c in "\r\n\x00"):
        raise ValueError("text value is invalid")
    return normalized


def require_positive_integer(value: int, *, name: str) -> None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"{name} must be a positive integer")


def naive_utc(value: datetime) -> datetime:
    if not isinstance(value, datetime):
        raise ValueError("timestamp is invalid")
    if value.tzinfo is None:
        return value
    return value.astimezone(UTC).replace(tzinfo=None)
