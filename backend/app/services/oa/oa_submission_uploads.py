"""Resume DingTalk attachment uploads from durable checkpoints before OA creation."""

from __future__ import annotations

import asyncio
from typing import Protocol

from app.core.errors import ApiError
from app.integrations.dingtalk.client import dingtalk_failure_cause
from app.integrations.dingtalk.storage import (
    ApprovalAttachment,
    ApprovalFile,
    ApprovalSpace,
    AttachmentProbe,
    DingTalkStorageClient,
    DingTalkStorageCommitOutcomeUnknown,
    DingTalkStorageCommitRejected,
)
from app.models.reimbursement import ReimbursementUploadStatus
from app.services.oa.oa_reimbursement_payload import SnapshotOaInitiator
from app.services.oa.oa_submission_job import (
    LeaseHeartbeat,
    SubmissionJob,
    SubmissionLease,
    SubmissionUpload,
    finish_checkpoint,
)


class UploadState(Protocol):
    def begin_upload_put(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
    ) -> SubmissionUpload: ...

    def record_upload_put_done(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
    ) -> SubmissionUpload: ...

    def begin_upload_commit(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
    ) -> SubmissionUpload: ...

    def record_upload_committed(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
        attachment: ApprovalAttachment,
    ) -> SubmissionUpload: ...

    def mark_upload_retryable(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
        *,
        error_code: str,
    ) -> None: ...

    def mark_upload_commit_uncertain(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
        *,
        error_code: str,
        error_message: str = "附件提交结果需要人工核对",
    ) -> None: ...


class UploadMaterializer(Protocol):
    def read_upload(self, job: SubmissionJob, upload: SubmissionUpload) -> bytes: ...

    def approval_initiator(self, job: SubmissionJob) -> SnapshotOaInitiator: ...


class AttachmentReviewRequired(ApiError):
    """A previously committed file cannot be trusted or automatically replaced."""


async def ensure_committed_uploads(
    job: SubmissionJob,
    *,
    state: UploadState,
    storage: DingTalkStorageClient,
    materializer: UploadMaterializer,
    heartbeat: LeaseHeartbeat,
) -> bool:
    """Return False when an uncertain commit already stopped the job for manual review."""
    # A definitive rejection can survive a crash between the file and parent writes.
    for upload in job.uploads:
        code = upload.last_error_code
        if (
            upload.status is ReimbursementUploadStatus.PENDING and code
            and (code == "DINGTALK_STORAGE_COMMIT_REJECTED" or dingtalk_failure_cause(code))
        ):
            raise DingTalkStorageCommitRejected(code)
        if upload.status in {
            ReimbursementUploadStatus.COMMITTING,
            ReimbursementUploadStatus.COMMIT_UNCERTAIN,
        }:
            raise AttachmentReviewRequired(
                "DINGTALK_STORAGE_COMMIT_UNKNOWN", "附件提交结果需要人工核对", 409,
            )
    initiator = materializer.approval_initiator(job)
    space = None
    for upload in job.uploads:
        if upload.status is ReimbursementUploadStatus.COMMITTED:
            outcome = await heartbeat.call_resumable(
                lambda item=upload: storage.probe_attachment(
                    union_id=initiator.union_id, expected=item.as_attachment(),
                ),
            )
            if outcome is AttachmentProbe.EXACT:
                continue
            if outcome is AttachmentProbe.MISMATCH:
                raise AttachmentReviewRequired(
                    "DINGTALK_ATTACHMENT_MISMATCH", "已上传附件与锁定快照不一致", 409,
                )
            raise AttachmentReviewRequired(
                "DINGTALK_COMMITTED_FILE_MISSING", "已提交附件在钉盘中不存在，需要人工核对", 409,
            )
        if space is None:
            space = await heartbeat.call_resumable(
                lambda: storage.get_approval_space(initiator.user_id),
            )
        if not await _upload_one(
            job, upload, state=state, storage=storage, materializer=materializer,
            space=space, union_id=initiator.union_id, heartbeat=heartbeat,
        ):
            return False
    return True


async def _upload_one(
    job: SubmissionJob,
    upload: SubmissionUpload,
    *,
    materializer: UploadMaterializer,
    state: UploadState,
    storage: DingTalkStorageClient,
    space: ApprovalSpace,
    union_id: str,
    heartbeat: LeaseHeartbeat,
) -> bool:
    content = await asyncio.to_thread(materializer.read_upload, job, upload)
    approval_file = upload.as_approval_file(content)
    prepared = await heartbeat.call_resumable(
        lambda: storage.prepare_upload(space=space, union_id=union_id, file=approval_file),
    )
    upload = await asyncio.to_thread(state.begin_upload_put, heartbeat.lease, upload)
    try:
        await storage.put_prepared_upload(prepared=prepared, before_request=heartbeat)
    except asyncio.CancelledError:
        await finish_checkpoint(asyncio.to_thread(
            state.mark_upload_retryable, heartbeat.lease, upload,
            error_code="DINGTALK_STORAGE_PUT_INTERRUPTED",
        ))
        raise
    except ApiError as exc:
        await asyncio.to_thread(
            state.mark_upload_retryable, heartbeat.lease, upload, error_code=exc.code,
        )
        raise
    await heartbeat()
    upload = await asyncio.to_thread(state.record_upload_put_done, heartbeat.lease, upload)
    upload = await asyncio.to_thread(state.begin_upload_commit, heartbeat.lease, upload)
    try:
        attachment = await heartbeat.call_once(
            lambda: storage.commit_prepared_upload(prepared=prepared),
        )
        _validate_committed_attachment(approval_file, attachment)
    except asyncio.CancelledError:
        await finish_checkpoint(asyncio.to_thread(
            state.mark_upload_commit_uncertain, heartbeat.lease, upload,
            error_code="DINGTALK_STORAGE_COMMIT_INTERRUPTED",
        ))
        raise
    except ApiError as exc:
        if not isinstance(exc, DingTalkStorageCommitRejected) and exc.code not in {
            "DINGTALK_STORAGE_COMMIT_REJECTED", "DINGTALK_PERMISSION_MISSING",
            "DINGTALK_IP_NOT_ALLOWED", "DINGTALK_APP_TOKEN_INVALID",
        }:
            uncertain = (
                exc if isinstance(exc, DingTalkStorageCommitOutcomeUnknown)
                else DingTalkStorageCommitOutcomeUnknown(
                    http_status=None, cause=dingtalk_failure_cause(exc.code),
                )
            )
            await finish_checkpoint(asyncio.to_thread(
                state.mark_upload_commit_uncertain, heartbeat.lease, upload,
                error_code=uncertain.code, error_message=uncertain.message,
            ))
            return False
        # A definitive rejection created no dentry. Persist the reason first.
        await finish_checkpoint(asyncio.to_thread(
            state.mark_upload_retryable, heartbeat.lease, upload, error_code=exc.code,
        ))
        raise
    await finish_checkpoint(asyncio.to_thread(
        state.record_upload_committed, heartbeat.lease, upload, attachment,
    ))
    return True


def _validate_committed_attachment(
    source: ApprovalFile,
    committed: ApprovalAttachment,
) -> None:
    """Treat malformed commit metadata as an unknowable remote mutation."""

    name = committed.file_name
    file_type = committed.file_type
    normalized_type = file_type.strip().lower().lstrip(".") if isinstance(file_type, str) else ""
    separator = name.rfind(".") if isinstance(name, str) else -1
    name_type = name[separator + 1 :].lower() if separator > 0 else ""
    source_type = source.file_type.lower()
    type_matches_source = normalized_type == source_type or {
        normalized_type,
        source_type,
    } <= {"jpeg", "jpg"}
    name_matches_type = name_type == normalized_type or {
        name_type,
        normalized_type,
    } <= {"jpeg", "jpg"}
    if (
        not isinstance(name, str)
        or not name.strip()
        or len(name.strip()) > 255
        or not normalized_type
        or len(normalized_type) > 32
        or isinstance(committed.file_size, bool)
        or not isinstance(committed.file_size, int)
        or committed.file_size != source.size
        or not type_matches_source
        or not name_matches_type
    ):
        raise DingTalkStorageCommitOutcomeUnknown(
            http_status=200,
            possible_space_id=(committed.space_id if isinstance(committed.space_id, str) else None),
            possible_file_id=(committed.file_id if isinstance(committed.file_id, str) else None),
        )
