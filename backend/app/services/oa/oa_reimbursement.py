"""Orchestrate durable OA submissions, retries, reconciliation and remote cleanup."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from functools import partial
from typing import Protocol, TypeVar

from app.core.errors import ApiError
from app.core.request_diagnostics import (
    RequestDiagnostics,
    SystemIssue,
    diagnostic_exception_type,
    diagnostic_scope,
    record_diagnostic,
)
from app.core.request_id import bind_request_id, reset_request_id, submission_request_id
from app.domain.approval_dates import APPROVAL_QUERY_DAYS
from app.integrations.dingtalk.client import (
    DINGTALK_ACCESS_CONFIGURATION_ERRORS,
    MAX_OA_PROCESS_INSTANCE_ID_LENGTH,
    DingTalkEmptyWorkflowDetail,
    DingTalkOpenAPIError,
    dingtalk_failure_cause,
    guard_dingtalk_sends,
    normalize_workflow_identifier,
)
from app.integrations.dingtalk.storage import (
    ApprovalAttachment,
    AttachmentRecycleOutcome,
    DingTalkStorageClient,
    DingTalkStorageRecycleOutcomeUnknown,
    DingTalkStorageUploadError,
)
from app.integrations.dingtalk.workflow import (
    CreateProcessInstanceCommand,
    DingTalkProcessInstanceCreateOutcomeUnknown,
    DingTalkProcessInstanceCreateRejected,
    DingTalkWorkflowClient,
    WorkflowProcessInstance,
)
from app.models.reimbursement import (
    ReimbursementSubmissionStatus,
    ReimbursementUploadStatus,
    utc_now,
)
from app.services.oa.oa_submission_job import (
    EMPTY_DETAIL_RETRY,
    EmptyRelatedApproval,
    LeaseHeartbeat,
    SubmissionJob,
    SubmissionLease,
    SubmissionUpload,
    WorkHeartbeat,
    finish_checkpoint,
    public_submission_error_code,
)
from app.services.oa.oa_submission_uploads import (
    AttachmentReviewRequired,
    UploadMaterializer,
    UploadState,
    ensure_committed_uploads,
)
from app.services.submission.reimbursement_submission_guards import bounded_retry_delay, naive_utc

logger = logging.getLogger(__name__)

_T = TypeVar("_T")
_RECONCILIATION_PAGE_SIZE = 20
_MAX_RECONCILIATION_PAGES = 100
_RECONCILIATION_CLOCK_SKEW = timedelta(minutes=5)


class SubmissionStatePort(UploadState, Protocol):
    """All mutations are durable CAS operations guarded by ``SubmissionLease``."""

    def claim_due(
        self,
        *,
        worker_id: str,
        lease_seconds: int,
        now: datetime,
        retry_delay: Callable[[int], int],
    ) -> SubmissionLease | None: ...

    def renew(
        self,
        lease: SubmissionLease,
        *,
        lease_seconds: int,
        now: datetime,
    ) -> SubmissionLease: ...

    def load_job(self, lease: SubmissionLease) -> SubmissionJob: ...

    def transition(
        self,
        lease: SubmissionLease,
        *,
        to_status: ReimbursementSubmissionStatus,
        next_attempt_at: datetime | None = None,
        resume_status: ReimbursementSubmissionStatus | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
    ) -> SubmissionLease: ...

    def ensure_generated_excel(
        self,
        lease: SubmissionLease,
        *,
        snapshot_json: str,
        snapshot_sha256: str,
    ) -> SubmissionLease: ...

    def confirm_orphan_cleanup(
        self,
        lease: SubmissionLease,
        *,
        confirmation_code: str,
        now: datetime,
    ) -> SubmissionLease: ...

    def begin_upload_cleanup(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
    ) -> SubmissionUpload: ...

    def record_upload_cleaned(
        self,
        lease: SubmissionLease,
        upload: SubmissionUpload,
        *,
        now: datetime,
    ) -> None: ...

    def checkpoint_oa_create(
        self,
        lease: SubmissionLease,
        *,
        request_json: str,
        request_hash: str,
        reconciliation_deadline_at: datetime,
    ) -> SubmissionLease: ...

    def record_oa_instance(
        self,
        lease: SubmissionLease,
        *,
        process_instance_id: str,
    ) -> SubmissionLease: ...

    def complete_submission(
        self,
        lease: SubmissionLease,
        *,
        process_instance_id: str,
        business_id: str,
        approval_url: str | None,
        now: datetime,
    ) -> SubmissionLease: ...


class SubmissionMaterializer(UploadMaterializer, Protocol):
    """Pure snapshot/file operations; it never decides durable state transitions."""

    async def validate(
        self,
        job: SubmissionJob,
        *,
        heartbeat: WorkHeartbeat,
    ) -> None: ...

    async def validate_before_create(
        self, job: SubmissionJob, *, heartbeat: WorkHeartbeat
    ) -> None: ...

    def build_create_command(
        self,
        job: SubmissionJob,
        attachments: Sequence[ApprovalAttachment],
    ) -> CreateProcessInstanceCommand: ...

    def serialize_create_command(self, command: CreateProcessInstanceCommand) -> str: ...

    def parse_create_command(
        self,
        value: str,
        *,
        expected_sha256: str,
    ) -> CreateProcessInstanceCommand: ...

    def create_command_hash(self, command: CreateProcessInstanceCommand) -> str: ...

    def matches_instance(
        self,
        job: SubmissionJob,
        command: CreateProcessInstanceCommand,
        instance: WorkflowProcessInstance,
    ) -> bool: ...

    def approval_url(self, process_instance_id: str) -> str | None: ...


class SubmissionMaintenance(Protocol):
    """Durable work that remains due after a submission becomes terminal."""

    async def release_linked_local_files(self, *, limit: int) -> int: ...


class DurableOAReimbursementWorker:
    """Database-polling worker with no process-local job queue.

    Each call claims at most one durable row. If the process exits, the database
    lease expires and another worker resumes from the last persisted checkpoint.
    """

    def __init__(
        self,
        *,
        worker_id: str,
        state: SubmissionStatePort,
        processor: OAReimbursementProcessor,
        maintenance: SubmissionMaintenance,
        lease_seconds: int,
        poll_interval_seconds: float,
        clock: Callable[[], datetime] | None = None,
        diagnostics: RequestDiagnostics | None = None,
    ) -> None:
        if not worker_id.strip():
            raise ValueError("worker_id must not be blank")
        if lease_seconds < 5:
            raise ValueError("lease_seconds must be at least five seconds")
        if poll_interval_seconds <= 0:
            raise ValueError("poll_interval_seconds must be positive")
        self._worker_id = worker_id
        self._state = state
        self._processor = processor
        self._maintenance = maintenance
        self._lease_seconds = lease_seconds
        self._poll_interval_seconds = poll_interval_seconds
        self._clock = clock or utc_now
        self._diagnostics = diagnostics

    async def run_once(self) -> bool:
        try:
            await self._maintenance.release_linked_local_files(limit=20)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            # SUBMITTED is never rolled back because local deletion failed.
            # The independent durable scan will see the same row next time.
            logger.error(
                "Linked reimbursement local-file cleanup failed",
                extra={"exception_type": type(exc).__name__},
            )
        lease = await asyncio.to_thread(
            self._state.claim_due,
            worker_id=self._worker_id,
            lease_seconds=self._lease_seconds,
            now=self._clock(),
            retry_delay=self._processor.retry_delay,
        )
        if lease is None:
            return False
        request_id = submission_request_id(lease.submission_id)
        request_context = bind_request_id(request_id)
        try:
            with diagnostic_scope(
                self._diagnostics, request_id, corp_id=lease.corp_id,
                employee_id=lease.operator_user_id or lease.user_id,
            ):
                record_diagnostic("oa", operation="worker_attempt", phase=lease.status.value)
                try:
                    await self._processor.process(lease)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    # Unexpected failures are left to lease-expiry recovery.
                    record_diagnostic(
                        "oa", operation="worker_failure", phase=lease.status.value,
                        errorCode="INTERNAL_ERROR", exceptionType=diagnostic_exception_type(exc),
                    )
                    logger.exception(
                        "Reimbursement worker iteration failed",
                        extra={"exception_type": type(exc).__name__},
                    )
        finally:
            reset_request_id(request_context)
        return True

    async def run(self, stop: asyncio.Event) -> None:
        while not stop.is_set():
            try:
                claimed = await self.run_once()
            except Exception as exc:
                # A claim can fail before there is a lease to recover. Keep polling at
                # the configured interval so transient contention does not stop the worker.
                logger.error(
                    "Reimbursement worker poll failed",
                    extra={"exception_type": type(exc).__name__},
                )
                if self._diagnostics is not None:
                    self._diagnostics.observe_system(
                        SystemIssue.OA_WORKER_POLL, failed=True,
                        reason=diagnostic_exception_type(exc),
                    )
            else:
                if self._diagnostics is not None:
                    self._diagnostics.observe_system(SystemIssue.OA_WORKER_POLL, failed=False)
                if claimed:
                    continue
            try:
                await asyncio.wait_for(stop.wait(), timeout=self._poll_interval_seconds)
            except TimeoutError:
                pass


class OAReimbursementProcessor:
    """Resumable OA submission state machine around unsafe remote mutations."""

    def __init__(
        self,
        *,
        state: SubmissionStatePort,
        materializer: SubmissionMaterializer,
        workflow: DingTalkWorkflowClient,
        storage: DingTalkStorageClient,
        lease_seconds: int,
        retry_base_seconds: int = 5,
        retry_max_seconds: int = 300,
        reconciliation_seconds: int = 900,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        if lease_seconds < 5:
            raise ValueError("lease_seconds must be at least five seconds")
        if retry_base_seconds < 1 or retry_max_seconds < retry_base_seconds:
            raise ValueError("retry delays are invalid")
        if reconciliation_seconds < 30:
            raise ValueError("reconciliation_seconds must be at least thirty seconds")
        self._state = state
        self._materializer = materializer
        self._workflow = workflow
        self._storage = storage
        self._lease_seconds = lease_seconds
        self.retry_delay = partial(
            bounded_retry_delay, base=retry_base_seconds, maximum=retry_max_seconds,
        )
        self._reconciliation_seconds = reconciliation_seconds
        self._clock = clock or utc_now

    async def process(self, lease: SubmissionLease) -> None:
        job = await self._state_call(self._state.load_job, lease)
        if job.status is ReimbursementSubmissionStatus.QUEUED:
            lease = await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.VALIDATING,
            )
            job = await self._state_call(self._state.load_job, lease)

        if job.status is ReimbursementSubmissionStatus.FAILED_RETRYABLE:
            if lease.status is not ReimbursementSubmissionStatus.FAILED_RETRYABLE:
                raise RuntimeError("lease and persisted submission status diverged")
            resume = _required_resume_status(job)
            lease = await self._transition(lease, to_status=resume)
            job = await self._state_call(self._state.load_job, lease)

        if job.status is ReimbursementSubmissionStatus.VALIDATING:
            await self._run_validation(lease, job)
            return
        if job.status is ReimbursementSubmissionStatus.GENERATING_EXCEL:
            await self._run_excel_generation(lease, job)
            return
        if job.status is ReimbursementSubmissionStatus.UPLOADING:
            await self._run_uploads_and_create(lease, job)
            return
        if job.status is ReimbursementSubmissionStatus.OA_CREATING:
            # A newly claimed OA_CREATING row means the previous owner crossed
            # the create checkpoint and disappeared. Replaying create is unsafe.
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.RECONCILING,
                error_code="OA_CREATE_OUTCOME_UNKNOWN",
                error_message="审批创建结果需要核对",
            )
            return
        if job.status is ReimbursementSubmissionStatus.RECONCILING:
            await self._run_reconciliation(lease, job)
            return
        if job.status is ReimbursementSubmissionStatus.VERIFYING:
            await self._run_verification(lease, job)
            return
        if job.status is ReimbursementSubmissionStatus.ORPHAN_CLEANUP:
            await self._run_orphan_cleanup(lease, job)

    @asynccontextmanager
    async def _validation_window(self, heartbeat: LeaseHeartbeat) -> AsyncIterator[WorkHeartbeat]:
        """Bound each read including internal retries, leaving time to persist a retry."""
        loop = asyncio.get_running_loop()
        deadline = asyncio.timeout(None)

        async def renew() -> None:
            # Never interrupt a database CAS. A successful heartbeat starts a
            # fresh window so a healthy multi-page check can span many leases.
            deadline.reschedule(None)
            await heartbeat()
            deadline.reschedule(loop.time() + heartbeat.operation_seconds)

        try:
            async with deadline:
                await renew()
                yield renew
        except TimeoutError as exc:
            if not deadline.expired():
                raise
            raise ApiError(
                "DINGTALK_OA_VALIDATION_TIMEOUT", "审批核验超时，系统将自动重试", 503,
            ) from exc

    async def _run_validation(self, lease: SubmissionLease, job: SubmissionJob) -> None:
        heartbeat = LeaseHeartbeat(lease, self._renew, self._lease_seconds)
        try:
            async with self._validation_window(heartbeat) as renew:
                await self._materializer.validate(job, heartbeat=renew)
        except ValueError:
            logger.exception(
                "Reimbursement validation rejected invalid local data",
                extra={"submission_id": job.id},
            )
            await self._transition(
                heartbeat.lease,
                to_status=ReimbursementSubmissionStatus.FAILED_FINAL,
                error_code="REIMBURSEMENT_VALIDATION_INVALID",
                error_message="报销提交校验失败，请返回检查内容后重试",
            )
            return
        except ApiError as exc:
            if await self._retry_empty_detail(heartbeat.lease, job, exc):
                return
            if _is_retryable_validation_error(exc):
                await self._schedule_retry(
                    heartbeat.lease,
                    resume_status=ReimbursementSubmissionStatus.VALIDATING,
                    code=exc.code,
                    message=_with_dingtalk_cause("正在重新核对钉钉审批信息", exc),
                    attempt_count=job.attempt_count,
                )
                return
            await self._transition(
                heartbeat.lease,
                to_status=ReimbursementSubmissionStatus.FAILED_FINAL,
                error_code=exc.code,
                error_message=exc.message,
            )
            return
        lease = await self._transition(
            heartbeat.lease,
            to_status=ReimbursementSubmissionStatus.GENERATING_EXCEL,
        )
        generated_job = await self._state_call(self._state.load_job, lease)
        await self._run_excel_generation(lease, generated_job)

    async def _run_excel_generation(
        self,
        lease: SubmissionLease,
        job: SubmissionJob,
    ) -> None:
        try:
            lease = await self._renew(lease)
            lease = await self._state_call(
                self._state.ensure_generated_excel,
                lease,
                snapshot_json=job.snapshot_json,
                snapshot_sha256=job.snapshot_sha256,
            )
        except ApiError as exc:
            await self._handle_pre_create_failure(
                lease,
                resume_status=ReimbursementSubmissionStatus.GENERATING_EXCEL,
                error=exc,
                attempt_count=job.attempt_count,
            )
            return
        lease = await self._transition(
            lease,
            to_status=ReimbursementSubmissionStatus.UPLOADING,
        )
        uploading_job = await self._state_call(self._state.load_job, lease)
        await self._run_uploads_and_create(lease, uploading_job)

    async def _run_uploads_and_create(
        self,
        lease: SubmissionLease,
        job: SubmissionJob,
    ) -> None:
        heartbeat = LeaseHeartbeat(lease, self._renew, self._lease_seconds)
        try:
            if not await ensure_committed_uploads(
                job, state=self._state, storage=self._storage, materializer=self._materializer,
                heartbeat=heartbeat,
            ):
                return
            # Build the create command from the names and IDs actually saved after commit.
            job = await self._state_call(self._state.load_job, heartbeat.lease)
            attachments = tuple(upload.as_attachment() for upload in job.uploads)
            command = self._materializer.build_create_command(job, attachments)
            request_json = self._materializer.serialize_create_command(command)
            request_hash = self._materializer.create_command_hash(command)
            async with self._validation_window(heartbeat) as renew:
                await self._materializer.validate_before_create(job, heartbeat=renew)
            deadline = self._clock() + timedelta(seconds=self._reconciliation_seconds)
            lease = await self._state_call(
                self._state.checkpoint_oa_create,
                heartbeat.lease,
                request_json=request_json,
                request_hash=request_hash,
                reconciliation_deadline_at=deadline,
            )
        except AttachmentReviewRequired as exc:
            await self._transition(
                heartbeat.lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code=exc.code,
                error_message=exc.message,
            )
            return
        except ApiError as exc:
            if await self._retry_empty_detail(heartbeat.lease, job, exc):
                return
            await self._handle_pre_create_failure(
                heartbeat.lease,
                resume_status=ReimbursementSubmissionStatus.UPLOADING,
                error=exc,
                attempt_count=job.attempt_count,
            )
            return
        await self._create_once(lease, command)

    async def _create_once(
        self,
        lease: SubmissionLease,
        command: CreateProcessInstanceCommand,
    ) -> None:
        heartbeat = LeaseHeartbeat(lease, self._renew, self._lease_seconds)
        await heartbeat()
        lease = heartbeat.lease
        try:
            created = await heartbeat.call_once(
                lambda: self._workflow.create_process_instance(command),
            )
        except asyncio.CancelledError:
            await self._persist_state(
                self._state.transition,
                lease,
                to_status=ReimbursementSubmissionStatus.RECONCILING,
                error_code="OA_CREATE_INTERRUPTED",
                error_message="审批创建结果需要核对",
            )
            raise
        except DingTalkProcessInstanceCreateOutcomeUnknown as exc:
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.RECONCILING,
                error_code=exc.code,
                error_message=exc.message,
            )
            return
        except ApiError as exc:
            # Only explicit rejections prove that the attachments are safe to recycle.
            if not isinstance(exc, DingTalkProcessInstanceCreateRejected) and exc.code not in {
                "DINGTALK_PERMISSION_MISSING", "DINGTALK_APP_TOKEN_INVALID",
            }:
                await self._transition(
                    lease,
                    to_status=ReimbursementSubmissionStatus.RECONCILING,
                    error_code="OA_CREATE_OUTCOME_UNKNOWN",
                    error_message=_with_dingtalk_cause("审批创建结果需要核对", exc),
                )
                return
            lease = await self._state_call(
                self._state.confirm_orphan_cleanup,
                lease,
                confirmation_code=exc.code,
                now=self._clock(),
            )
            job = await self._state_call(self._state.load_job, lease)
            await self._run_orphan_cleanup(lease, job)
            return
        bound = await self._bind_oa_instance(lease, created.instance_id)
        if bound is not None:
            job = await self._state_call(self._state.load_job, bound)
            await self._run_verification(bound, job)

    async def _bind_oa_instance(
        self, lease: SubmissionLease, instance_id: str,
    ) -> SubmissionLease | None:
        try:
            return await finish_checkpoint(self._state_call(
                self._state.record_oa_instance, lease, process_instance_id=instance_id,
            ))
        except ApiError as exc:
            if exc.code not in {"OA_INSTANCE_ALREADY_BOUND", "OA_INSTANCE_ID_INVALID"}:
                raise
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code=exc.code,
                error_message=exc.message,
            )
            return None

    async def _run_reconciliation(
        self,
        lease: SubmissionLease,
        job: SubmissionJob,
    ) -> None:
        if job.oa_create_started_at is None or job.reconciliation_deadline_at is None:
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code="OA_RECONCILIATION_CHECKPOINT_MISSING",
                error_message="审批创建核对信息不完整",
            )
            return

        try:
            command = self._checkpointed_command(job)
        except ApiError as exc:
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code=exc.code,
                error_message="审批创建检查点损坏，需要人工核对",
            )
            return
        heartbeat = LeaseHeartbeat(lease, self._renew, self._lease_seconds)
        try:
            candidates = await self._matching_candidates(
                job,
                command,
                heartbeat=heartbeat,
                deadline=naive_utc(job.reconciliation_deadline_at),
            )
        except ApiError as exc:
            await self._reschedule_reconciliation(heartbeat.lease, job, exc.code)
            return

        lease = heartbeat.lease
        if len(candidates) == 1:
            instance_id = normalize_workflow_identifier(
                candidates[0].instance_id, max_length=MAX_OA_PROCESS_INSTANCE_ID_LENGTH,
            )
            if instance_id is None:
                await self._transition(
                    lease,
                    to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                    error_code="OA_RECONCILIATION_INSTANCE_INVALID",
                    error_message="找到了可能匹配的审批，但审批编号无法保存，请人工核对",
                )
                return
            bound = await self._bind_oa_instance(lease, instance_id)
            if bound is not None:
                resolved = await self._state_call(self._state.load_job, bound)
                await self._verify_loaded_instance(bound, resolved, candidates[0], command)
            return
        if len(candidates) > 1:
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code="OA_RECONCILIATION_AMBIGUOUS",
                error_message="发现多张可能匹配的审批，需要人工核对",
            )
            return
        await self._reschedule_reconciliation(lease, job, "OA_RECONCILIATION_NOT_FOUND")

    async def _matching_candidates(
        self,
        job: SubmissionJob,
        command: CreateProcessInstanceCommand,
        *,
        heartbeat: LeaseHeartbeat,
        deadline: datetime,
    ) -> tuple[WorkflowProcessInstance, ...]:
        def require_open_window() -> None:
            if self._clock() >= deadline:
                raise ApiError(
                    "OA_RECONCILIATION_DEADLINE_REACHED", "审批创建安全核对期已结束", 409,
                )

        async def read_within_window(operation: Callable[[], Awaitable[_T]]) -> _T:
            async def read() -> _T:
                require_open_window()
                with guard_dingtalk_sends(require_open_window):
                    return await operation()

            # Renew after a failed read without replacing its error with expiry.
            # Lease loss still takes precedence, and late results cannot be adopted.
            result = await heartbeat.call_resumable(read)
            require_open_window()
            return result

        started = naive_utc(job.oa_create_started_at)
        query_start = started - _RECONCILIATION_CLOCK_SKEW
        query_end = min(
            self._clock() + _RECONCILIATION_CLOCK_SKEW,
            query_start + timedelta(days=APPROVAL_QUERY_DAYS, milliseconds=-1),
        )
        next_token = 0
        matches: list[WorkflowProcessInstance] = []
        seen: set[str] = set()
        for _ in range(_MAX_RECONCILIATION_PAGES):
            page = await read_within_window(
                lambda token=next_token: self._workflow.list_process_instance_ids(
                    process_code=job.process_code,
                    start_time=_epoch_millis(query_start),
                    end_time=_epoch_millis(query_end),
                    next_token=token,
                    max_results=_RECONCILIATION_PAGE_SIZE,
                    user_ids=(command.originator_user_id,),
                    statuses=("RUNNING", "TERMINATED", "COMPLETED"),
                ),
            )
            for instance_id in page.instance_ids:
                if instance_id in seen:
                    continue
                seen.add(instance_id)
                instance = await read_within_window(
                    lambda candidate_id=instance_id: self._workflow.get_process_instance(
                        candidate_id
                    ),
                )
                if self._materializer.matches_instance(job, command, instance):
                    matches.append(instance)
                    if len(matches) > 1:
                        return tuple(matches)
            if page.next_token is None:
                return tuple(matches)
            next_token = page.next_token
        raise ApiError(
            "OA_RECONCILIATION_TOO_MANY_RESULTS",
            "待核对审批数量超过安全上限",
            502,
        )

    async def _reschedule_reconciliation(
        self,
        lease: SubmissionLease,
        job: SubmissionJob,
        error_code: str,
    ) -> None:
        deadline = job.reconciliation_deadline_at
        cause_code = (
            job.last_error_code
            if error_code == "OA_RECONCILIATION_DEADLINE_REACHED" else error_code
        )
        cause = dingtalk_failure_cause(cause_code)
        if cause_code in DINGTALK_ACCESS_CONFIGURATION_ERRORS:
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code=cause_code,
                error_message=f"{cause}。请联系管理员检查应用配置并核对审批结果",
            )
            return
        if deadline is None or self._clock() >= naive_utc(deadline):
            message = (
                f"{cause}。安全核对期已结束，请联系管理员核对审批结果"
                if cause else "在安全核对期内未找到唯一审批，请人工处理"
            )
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code=cause_code if cause else error_code,
                error_message=message,
            )
            return
        delay = self.retry_delay(job.attempt_count)
        message = "审批创建结果仍在核对"
        if cause_code == "DINGTALK_API_QUOTA_EXCEEDED":
            message = "审批创建结果仍在核对，请管理员检查额度。额度恢复后系统将继续核对"
        await self._transition(
            lease,
            to_status=ReimbursementSubmissionStatus.RECONCILING,
            next_attempt_at=min(self._clock() + timedelta(seconds=delay), naive_utc(deadline)),
            error_code=error_code,
            error_message=f"{cause}。{message}" if cause else message,
        )

    async def _run_verification(
        self,
        lease: SubmissionLease,
        job: SubmissionJob,
    ) -> None:
        if not job.process_instance_id:
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code="OA_INSTANCE_ID_MISSING",
                error_message="审批编号缺失，需要人工核对",
            )
            return
        if normalize_workflow_identifier(
            job.process_instance_id, max_length=MAX_OA_PROCESS_INSTANCE_ID_LENGTH,
        ) != job.process_instance_id:
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code="OA_INSTANCE_ID_INVALID",
                error_message="已保存的审批编号格式无效，请联系管理员核对",
            )
            return
        try:
            command = self._checkpointed_command(job)
        except ApiError as exc:
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code=exc.code,
                error_message="审批创建检查点损坏，需要人工核对",
            )
            return
        heartbeat = LeaseHeartbeat(lease, self._renew, self._lease_seconds)
        try:
            instance = await heartbeat.call_resumable(
                lambda: self._workflow.get_process_instance(job.process_instance_id),
            )
        except ApiError as exc:
            if await self._retry_empty_detail(heartbeat.lease, job, exc):
                return
            if _is_retryable_validation_error(exc):
                await self._schedule_retry(
                    heartbeat.lease,
                    resume_status=ReimbursementSubmissionStatus.VERIFYING,
                    code=exc.code,
                    message=_with_dingtalk_cause("审批已创建，正在重新核对内容", exc),
                    attempt_count=job.attempt_count,
                )
            else:
                await self._transition(
                    heartbeat.lease,
                    to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                    error_code=exc.code,
                    error_message=_with_dingtalk_cause(
                        "审批已创建但无法继续自动回读，需要人工核对", exc,
                    ),
                )
            return
        await self._verify_loaded_instance(heartbeat.lease, job, instance, command)

    async def _verify_loaded_instance(
        self,
        lease: SubmissionLease,
        job: SubmissionJob,
        instance: WorkflowProcessInstance,
        command: CreateProcessInstanceCommand,
    ) -> None:
        if not self._materializer.matches_instance(job, command, instance):
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code="OA_READBACK_MISMATCH",
                error_message="审批回读内容与提交快照不一致",
            )
            return
        if instance.instance_id != job.process_instance_id:
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code="OA_INSTANCE_ID_MISMATCH",
                error_message="审批编号核对不一致",
            )
            return
        try:
            await self._persist_state(
                self._state.complete_submission,
                lease,
                process_instance_id=instance.instance_id,
                business_id=instance.business_id,
                approval_url=self._materializer.approval_url(instance.instance_id),
                now=self._clock(),
            )
        except ApiError as exc:
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code=exc.code,
                error_message=exc.message,
            )

    async def _run_orphan_cleanup(
        self,
        lease: SubmissionLease,
        job: SubmissionJob,
        *,
        final_error_code: str | None = None,
        final_error_message: str | None = None,
    ) -> None:
        if job.process_instance_id is not None:
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code="ORPHAN_CLEANUP_HAS_OA",
                error_message="审批已经存在，禁止清理附件",
            )
            return
        # The confirmation code survives cleanup retries and worker restarts.
        if (
            job.orphan_confirmation_code == "DINGTALK_PERMISSION_MISSING"
            and job.oa_create_started_at is not None
        ):
            reason = "钉钉应用缺少发起审批权限，请联系管理员检查配置"
        else:
            cause = dingtalk_failure_cause(job.orphan_confirmation_code)
            reason = f"{cause}，请联系管理员核对" if cause else None

        def with_rejection(message: str) -> str:
            return f"{message}。{reason}" if reason else message

        # Historical personal jobs already have the upload identity on the row,
        # even if their older form snapshot cannot be rendered by this worker.
        union_id = job.originator_union_id if job.operator_user_id is None else None
        heartbeat = LeaseHeartbeat(lease, self._renew, self._lease_seconds)
        for upload in job.uploads:
            if upload.status not in {
                ReimbursementUploadStatus.COMMITTED,
                ReimbursementUploadStatus.CLEANUP_PENDING,
            }:
                continue
            if upload.status is ReimbursementUploadStatus.COMMITTED:
                upload = await self._state_call(
                    self._state.begin_upload_cleanup,
                    heartbeat.lease,
                    upload,
                )
            try:
                if union_id is None:
                    union_id = self._materializer.approval_initiator(job).union_id
                outcome = await heartbeat.call_resumable(
                    lambda item=upload, owner=union_id: self._storage.recycle_attachment(
                        union_id=owner, attachment=item.as_attachment(),
                    ),
                )
            except ApiError as exc:
                if _is_retryable_remote_error(exc):
                    await self._schedule_retry(
                        heartbeat.lease,
                        resume_status=ReimbursementSubmissionStatus.ORPHAN_CLEANUP,
                        code=exc.code,
                        message=with_rejection("未关联附件清理失败，系统将稍后重试"),
                        attempt_count=job.attempt_count,
                    )
                else:
                    message = "未关联附件无法继续自动清理，需要人工核对"
                    if exc.code in DINGTALK_ACCESS_CONFIGURATION_ERRORS:
                        message = f"{exc.message}。{message}"
                    await self._transition(
                        heartbeat.lease,
                        to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                        error_code=exc.code,
                        error_message=with_rejection(message),
                    )
                return
            if outcome is AttachmentRecycleOutcome.RETRY_LATER:
                await self._schedule_retry(
                    heartbeat.lease,
                    resume_status=ReimbursementSubmissionStatus.ORPHAN_CLEANUP,
                    code="DINGTALK_STORAGE_CLEANUP_PENDING",
                    message=with_rejection("未关联附件仍在清理，系统将稍后重试"),
                    attempt_count=job.attempt_count,
                )
                return
            await self._state_call(
                self._state.record_upload_cleaned,
                heartbeat.lease,
                upload,
                now=self._clock(),
            )
        await self._transition(
            heartbeat.lease,
            to_status=ReimbursementSubmissionStatus.FAILED_FINAL,
            error_code=final_error_code or (
                job.orphan_confirmation_code if reason else "OA_CREATE_REJECTED"
            ),
            error_message=final_error_message or with_rejection("审批未发起，已清理未关联附件"),
        )

    def _checkpointed_command(self, job: SubmissionJob) -> CreateProcessInstanceCommand:
        if not job.oa_request_json or not job.oa_request_hash:
            raise ApiError(
                "OA_CREATE_CHECKPOINT_MISSING",
                "审批创建快照缺失，需要人工核对",
                409,
            )
        return self._materializer.parse_create_command(
            job.oa_request_json,
            expected_sha256=job.oa_request_hash,
        )

    async def _handle_pre_create_failure(
        self,
        lease: SubmissionLease,
        *,
        resume_status: ReimbursementSubmissionStatus,
        error: ApiError,
        attempt_count: int,
    ) -> None:
        """Classify a pre-create failure from durable side effects, then converge."""

        if _is_retryable_pre_create_error(error):
            await self._schedule_retry(
                lease,
                resume_status=resume_status,
                code=error.code,
                message=_with_dingtalk_cause("报销提交暂时失败，正在稍后重试", error),
                attempt_count=attempt_count,
            )
            return

        job = await self._state_call(self._state.load_job, lease)
        uncertain_statuses = {
            ReimbursementUploadStatus.COMMITTING,
            ReimbursementUploadStatus.COMMIT_UNCERTAIN,
            ReimbursementUploadStatus.LINKED,
        }
        has_oa_checkpoint = bool(
            job.process_instance_id
            or job.oa_create_started_at
            or job.oa_request_json
            or job.oa_request_hash
        )
        if has_oa_checkpoint or any(upload.status in uncertain_statuses for upload in job.uploads):
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code=error.code,
                error_message="提交失败且远端结果无法安全确认，需要人工核对",
            )
            return

        if any(
            upload.status
            in {
                ReimbursementUploadStatus.COMMITTED,
                ReimbursementUploadStatus.CLEANUP_PENDING,
            }
            for upload in job.uploads
        ):
            lease = await self._state_call(
                self._state.confirm_orphan_cleanup,
                lease,
                confirmation_code=error.code,
                now=self._clock(),
            )
            cleanup_job = await self._state_call(self._state.load_job, lease)
            await self._run_orphan_cleanup(
                lease,
                cleanup_job,
                final_error_code=error.code,
                final_error_message=error.message,
            )
            return

        await self._transition(
            lease,
            to_status=ReimbursementSubmissionStatus.FAILED_FINAL,
            error_code=error.code,
            error_message=error.message,
        )

    async def _retry_empty_detail(
        self,
        lease: SubmissionLease,
        job: SubmissionJob,
        error: ApiError,
    ) -> bool:
        # Phase advancement clears the marker. A bare marker is a readback or a
        # legacy retry whose original approval position is unknown.
        previous = job.last_error_code or ""
        if previous == EMPTY_DETAIL_RETRY:
            return False
        code = EMPTY_DETAIL_RETRY
        if isinstance(error, EmptyRelatedApproval):
            # Persist only frozen positions (at most 20), never approval IDs.
            prefix = EMPTY_DETAIL_RETRY + ":"
            seen = previous.removeprefix(prefix).split(",") if previous.startswith(prefix) else []
            position = str(error.position)
            if position in seen:
                return False
            code = prefix + ",".join([*seen, position])
        elif not isinstance(error, DingTalkEmptyWorkflowDetail):
            return False
        await self._schedule_retry(
            lease,
            resume_status=job.status,
            code=code,
            message="钉钉未返回审批详情，系统将稍后重新核对",
            attempt_count=job.attempt_count,
        )
        return True

    async def _schedule_retry(
        self,
        lease: SubmissionLease,
        *,
        resume_status: ReimbursementSubmissionStatus,
        code: str,
        message: str,
        attempt_count: int,
    ) -> None:
        delay = self.retry_delay(attempt_count)
        await self._transition(
            lease,
            to_status=ReimbursementSubmissionStatus.FAILED_RETRYABLE,
            resume_status=resume_status,
            next_attempt_at=self._clock() + timedelta(seconds=delay),
            error_code=code,
            error_message=message,
        )

    async def _renew(self, lease: SubmissionLease) -> SubmissionLease:
        return await self._state_call(
            self._state.renew,
            lease,
            lease_seconds=self._lease_seconds,
            now=self._clock(),
        )

    async def _transition(
        self,
        lease: SubmissionLease,
        *,
        to_status: ReimbursementSubmissionStatus,
        next_attempt_at: datetime | None = None,
        resume_status: ReimbursementSubmissionStatus | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
    ) -> SubmissionLease:
        return await self._state_call(
            self._state.transition,
            lease,
            to_status=to_status,
            next_attempt_at=next_attempt_at,
            resume_status=resume_status,
            error_code=error_code,
            error_message=error_message,
        )

    @staticmethod
    async def _state_call(function: Callable[..., _T], *args: object, **kwargs: object) -> _T:
        result = await asyncio.to_thread(function, *args, **kwargs)
        if isinstance(result, SubmissionLease) and args and isinstance(args[0], SubmissionLease):
            code = kwargs.get("error_code") or kwargs.get("confirmation_code")
            next_attempt_at = kwargs.get("next_attempt_at")
            if args[0].status is not result.status or code:
                record_diagnostic(
                    "oa", operation="worker_transition", phase=result.status.value,
                    errorCode=public_submission_error_code(code) if isinstance(code, str) else None,
                    nextAttemptAt=(
                        naive_utc(next_attempt_at).isoformat()
                        if isinstance(next_attempt_at, datetime) else None
                    ),
                )
        return result

    async def _persist_state(
        self,
        function: Callable[..., object],
        *args: object,
        **kwargs: object,
    ) -> None:
        await finish_checkpoint(self._state_call(function, *args, **kwargs))


def _with_dingtalk_cause(message: str, error: ApiError) -> str:
    cause = dingtalk_failure_cause(error.code)
    return f"{cause}。{message}" if cause else message


def _is_retryable_validation_error(error: ApiError) -> bool:
    if error.code in {"TRAVEL_APPROVAL_CC_UNVERIFIED", "DINGTALK_OA_VALIDATION_TIMEOUT"}:
        return True
    # Read-only checks can report a busy service inside a successful HTTP response.
    return isinstance(error, DingTalkOpenAPIError) and (
        error.code == "DINGTALK_UPSTREAM_BUSY" or _is_retryable_remote_error(error)
    )


def _is_retryable_pre_create_error(error: ApiError) -> bool:
    """Allow retries only for explicitly transient local or remote failures."""

    if error.code in {
        "REIMBURSEMENT_EXCEL_GENERATION_PENDING",
        "REIMBURSEMENT_STAGING_UNAVAILABLE",
    }:
        return True
    if isinstance(error, (DingTalkStorageRecycleOutcomeUnknown, DingTalkStorageUploadError)):
        return _is_retryable_remote_error(error)
    return _is_retryable_validation_error(error)


def _is_retryable_remote_error(error: ApiError) -> bool:
    if not isinstance(
        error,
        (
            DingTalkOpenAPIError,
            DingTalkStorageRecycleOutcomeUnknown,
            DingTalkStorageUploadError,
        ),
    ):
        return False
    if error.code in DINGTALK_ACCESS_CONFIGURATION_ERRORS:
        return False
    if error.code == "DINGTALK_RATE_LIMITED":
        return True
    return (
        error.http_status is None
        or error.http_status in {408, 425, 429}
        or error.http_status >= 500
    )


def _required_resume_status(job: SubmissionJob) -> ReimbursementSubmissionStatus:
    # A FAILED_RETRYABLE row's resume target belongs to the state record. Ports
    # may expose it through an implementation-specific attribute without adding
    # it to older persisted snapshots.
    raw = job.resume_status
    if isinstance(raw, ReimbursementSubmissionStatus):
        return raw
    if isinstance(raw, str):
        try:
            return ReimbursementSubmissionStatus(raw)
        except ValueError:
            pass
    raise RuntimeError("retryable submission has no valid resume status")


def _epoch_millis(value: datetime) -> int:
    aware = value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
    return int(aware.timestamp() * 1000)
