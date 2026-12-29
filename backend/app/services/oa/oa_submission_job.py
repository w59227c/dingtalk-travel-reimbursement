"""Immutable work records and lease renewal shared by the OA worker and its adapters."""

from __future__ import annotations

import asyncio
import hashlib
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Protocol, TypeVar

from app.core.errors import ApiError
from app.integrations.dingtalk.client import DingTalkEmptyWorkflowDetail, DingTalkOpenAPIError
from app.integrations.dingtalk.storage import ApprovalAttachment, ApprovalFile
from app.models.reimbursement import (
    ReimbursementSubmissionStatus,
    ReimbursementUploadStatus,
)

_T = TypeVar("_T")
EMPTY_DETAIL_RETRY = "DINGTALK_OA_EMPTY_DETAIL_RETRY"


def public_submission_error_code(code: str) -> str:
    return EMPTY_DETAIL_RETRY if code.startswith(EMPTY_DETAIL_RETRY + ":") else code


@dataclass(slots=True, kw_only=True)
class EmptyRelatedApproval(ApiError):
    position: int


class WorkHeartbeat(Protocol):
    """Lease-agnostic callback invoked around potentially slow work."""

    async def __call__(self) -> None: ...


async def call_with_heartbeat(
    heartbeat: WorkHeartbeat,
    operation: Callable[[], Awaitable[_T]],
) -> _T:
    """Renew on both sides of one bounded operation and preserve lease loss."""

    await heartbeat()
    try:
        result = await operation()
    except Exception:
        # An error response may itself consume most of the lease. Renew before
        # the caller persists a retry/final state, but never mask a lost lease.
        await heartbeat()
        raise
    await heartbeat()
    return result


async def read_related_approval(
    heartbeat: WorkHeartbeat, position: int, operation: Callable[[], Awaitable[_T]]
) -> _T:
    try:
        return await call_with_heartbeat(heartbeat, operation)
    except DingTalkEmptyWorkflowDetail as error:
        raise EmptyRelatedApproval(
            error.code, error.message, error.status_code, position=position
        ) from error


@dataclass(frozen=True, slots=True)
class SubmissionLease:
    """Opaque authority returned by a durable database claim."""

    submission_id: str
    corp_id: str
    user_id: str
    token: str
    status_version: int
    status: ReimbursementSubmissionStatus
    operator_user_id: str | None = None


@dataclass(slots=True)
class LeaseHeartbeat:
    """Keep the current CAS version across nested work, including failed calls."""

    lease: SubmissionLease
    renew: Callable[[SubmissionLease], Awaitable[SubmissionLease]]
    lease_seconds: int

    async def __call__(self) -> None:
        self.lease = await self.renew(self.lease)

    @property
    def operation_seconds(self) -> float:
        # Leave time for a checkpoint even if all internal HTTP retries stall.
        return self.lease_seconds * 0.8

    async def call_once(self, operation: Callable[[], Awaitable[_T]]) -> _T:
        """Bound only the remote call. Its caller owns any uncertain mutation outcome."""
        deadline = asyncio.timeout(self.operation_seconds)
        try:
            async with deadline:
                return await operation()
        except TimeoutError as exc:
            if not deadline.expired():
                raise
            raise DingTalkOpenAPIError(http_status=None, failure_kind="timeout") from exc

    async def call_resumable(self, operation: Callable[[], Awaitable[_T]]) -> _T:
        """Renew on both sides of a read or checkpointed orphan cleanup."""
        return await call_with_heartbeat(self, lambda: self.call_once(operation))


async def finish_checkpoint(work: Awaitable[_T]) -> _T:
    """Wait for an in-flight durable write even if the worker is cancelled repeatedly."""
    task = asyncio.ensure_future(work)
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        while not task.done():
            try:
                await asyncio.wait((task,))
            except asyncio.CancelledError:
                continue
        if not task.cancelled():
            task.exception()
        raise


@dataclass(frozen=True, slots=True)
class SubmissionUpload:
    id: str
    status_version: int
    status: ReimbursementUploadStatus
    file_name: str
    file_type: str
    media_type: str
    size_bytes: int | None
    sha256: str | None
    sort_order: int = 0
    role: str = "ORIGINAL"
    local_storage_key: str = ""
    source_draft_file_id: str | None = None
    space_id: str | None = None
    file_id: str | None = None
    last_error_code: str | None = None

    def as_approval_file(self, content: bytes) -> ApprovalFile:
        if self.size_bytes is None or self.sha256 is None:
            raise ApiError(
                "REIMBURSEMENT_LOCAL_FILE_INCOMPLETE",
                "待提交附件尚未准备完成",
                409,
            )
        if len(content) != self.size_bytes:
            raise ApiError(
                "REIMBURSEMENT_LOCAL_FILE_CHANGED",
                "待提交附件大小与锁定快照不一致",
                409,
            )
        if hashlib.sha256(content).hexdigest() != self.sha256:
            raise ApiError(
                "REIMBURSEMENT_LOCAL_FILE_CHANGED",
                "待提交附件内容与锁定快照不一致",
                409,
            )
        return ApprovalFile(
            file_name=self.file_name,
            file_type=self.file_type,
            content=content,
        )

    def as_attachment(self) -> ApprovalAttachment:
        if not self.space_id or not self.file_id or self.size_bytes is None:
            raise ValueError("committed upload has no remote identity")
        return ApprovalAttachment(
            space_id=self.space_id,
            file_id=self.file_id,
            file_name=self.file_name,
            file_size=self.size_bytes,
            file_type=self.file_type,
        )


@dataclass(frozen=True, slots=True)
class SubmissionJob:
    id: str
    draft_id: str
    status: ReimbursementSubmissionStatus
    resume_status: ReimbursementSubmissionStatus | None
    process_code: str
    originator_user_id: str
    originator_union_id: str
    department_id: int
    snapshot_json: str
    snapshot_sha256: str
    oa_request_json: str | None
    oa_request_hash: str | None
    created_at: datetime
    oa_create_started_at: datetime | None
    reconciliation_deadline_at: datetime | None
    process_instance_id: str | None
    attempt_count: int
    uploads: tuple[SubmissionUpload, ...]
    operator_user_id: str | None = None
    orphan_confirmation_code: str | None = None
    last_error_code: str | None = None
