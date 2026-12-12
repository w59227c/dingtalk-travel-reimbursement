from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Protocol, TypeVar

from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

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
    DingTalkOpenAPIError,
    dingtalk_failure_cause,
    guard_dingtalk_sends,
    normalize_workflow_identifier,
)
from app.integrations.dingtalk.storage import (
    ApprovalAttachment,
    ApprovalFile,
    ApprovalSpace,
    AttachmentProbe,
    AttachmentRecycleOutcome,
    DingTalkStorageClient,
    DingTalkStorageCommitOutcomeUnknown,
    DingTalkStorageCommitRejected,
    DingTalkStorageRecycleOutcomeUnknown,
    DingTalkStorageUploadError,
)
from app.integrations.dingtalk.workflow import (
    CreateProcessInstanceCommand,
    CreateWorkflowFormValue,
    DingTalkProcessInstanceCreateOutcomeUnknown,
    DingTalkProcessInstanceCreateRejected,
    DingTalkWorkflowClient,
    FormComponent,
    FormOption,
    WorkflowFormValue,
    WorkflowProcessInstance,
    form_schema_from_dict,
)
from app.models.reimbursement import (
    ReimbursementDraftFile,
    ReimbursementDraftFileStatus,
    ReimbursementSubmission,
    ReimbursementSubmissionStatus,
    ReimbursementUpload,
    ReimbursementUploadRole,
    ReimbursementUploadStatus,
)
from app.services.excel_generator import generate_expense_workbook
from app.services.general_approvals import verify_general_approvals
from app.services.general_reimbursement import require_current_subject_categories, schema_bindings
from app.services.oa_reimbursement_payload import (
    ReimbursementSnapshot,
    SnapshotOaInitiator,
    SnapshotTemplateField,
    build_create_command,
    create_command_sha256,
    draft_input_from_snapshot,
    generated_upload_manifest,
    parse_create_command,
    parse_snapshot,
    serialize_create_command,
    snapshot_document_filename,
    snapshot_excel_input,
    verify_excel_template,
)
from app.services.oa_template_compatibility import (
    SchemaChangeKind,
    classify_schema_change,
    schema_contract_fingerprint,
)
from app.services.oa_template_profiles import (
    validate_template_mapping,
    validate_travel_template_mapping,
)
from app.services.process_jobs import (
    KillableProcessRunner,
    ProcessJobResourceLimit,
    ProcessJobTimeout,
)
from app.services.receipt_bundle import (
    BUNDLE_TIMEOUT_SECONDS,
    ReceiptBundleEntry,
    render_receipt_bundle,
)
from app.services.reimbursement_drafts import validate_draft_file_references
from app.services.reimbursement_file_errors import attachment_read_error
from app.services.reimbursement_quota import (
    ReimbursementQuotaCoordinator,
    ReimbursementQuotaError,
)
from app.services.reimbursement_quota import (
    SubmissionLease as QuotaSubmissionLease,
)
from app.services.reimbursement_staging import ReimbursementStaging, ReimbursementStagingError
from app.services.reimbursement_submissions import (
    ReimbursementSubmissionConflict,
    UploadCheckpoint,
    advance_submission,
    begin_orphan_cleanup,
    begin_upload_cleanup,
    begin_upload_commit,
    begin_upload_put,
    checkpoint_oa_create,
    claim_due_submission,
    complete_orphan_cleanup,
    complete_verified_submission,
    fail_submission_final,
    fail_submission_retryable,
    finalize_bundled_source_release,
    finalize_local_upload_release,
    list_due_bundled_source_release_candidates,
    list_due_linked_local_release_candidates,
    mark_oa_create_uncertain,
    mark_submission_manual_review,
    mark_upload_commit_uncertain,
    record_oa_instance,
    record_upload_cleaned,
    record_upload_committed,
    record_upload_put_done,
    remove_discarded_generated_upload,
    renew_submission_lease,
    reschedule_oa_reconciliation,
    reset_rejected_upload_commit,
)
from app.services.travel_approvals import (
    dingtalk_process_query_ranges,
    travel_accounting_options,
    travel_approval_dates,
    travel_instance_type_option,
)

logger = logging.getLogger(__name__)

_T = TypeVar("_T")
_RECONCILIATION_PAGE_SIZE = 20
_MAX_RECONCILIATION_PAGES = 100
_RECONCILIATION_CLOCK_SKEW = timedelta(minutes=5)
_JSON_FORM_COMPONENT_TYPES = frozenset({"RelateField", "DDAttachment", "DDMultiSelectField"})


class WorkHeartbeat(Protocol):
    """Lease-agnostic callback invoked around potentially slow work."""

    async def __call__(self) -> None: ...


async def _call_with_heartbeat(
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


class SubmissionStatePort(Protocol):
    """All mutations are durable CAS operations guarded by ``SubmissionLease``."""

    def claim_due(
        self,
        *,
        worker_id: str,
        lease_seconds: int,
        now: datetime,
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
        increment_attempt: bool = False,
        increment_reconciliation: bool = False,
    ) -> SubmissionLease: ...

    def ensure_generated_excel(
        self,
        lease: SubmissionLease,
        *,
        snapshot_json: str,
        snapshot_sha256: str,
    ) -> SubmissionLease: ...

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


class SubmissionMaterializer(Protocol):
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

    def read_upload(self, job: SubmissionJob, upload: SubmissionUpload) -> bytes: ...

    def approval_initiator(self, job: SubmissionJob) -> SnapshotOaInitiator: ...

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


class SnapshotSubmissionMaterializer:
    """Use only the locked snapshot and verified staging objects at execution time."""

    def __init__(
        self,
        *,
        workflow: DingTalkWorkflowClient,
        staging: ReimbursementStaging,
        excel_template_path: Path,
        file_worker_limits: dict[str, int],
        approval_url_factory: Callable[[str], str] | None = None,
    ) -> None:
        self._workflow = workflow
        self._staging = staging
        self._excel_template_path = Path(excel_template_path)
        self._file_worker_limits = file_worker_limits
        self._approval_url_factory = approval_url_factory

    async def validate(
        self,
        job: SubmissionJob,
        *,
        heartbeat: WorkHeartbeat,
    ) -> None:
        snapshot = self._snapshot(job)
        await _call_with_heartbeat(
            heartbeat,
            lambda: asyncio.to_thread(
                verify_excel_template,
                snapshot,
                self._excel_template_path,
            ),
        )
        fields = await self._validate_reimbursement_template(snapshot, heartbeat=heartbeat)
        if snapshot.kind == "general":
            await self._validate_general_approvals(snapshot, heartbeat=heartbeat)
            _validate_original_manifest(snapshot, job.uploads)
            return

        profile_by_key = {item.profile_key: item for item in snapshot.template.travel_profiles}
        schema_by_process_code = {}
        related_with_profiles = []
        for related in snapshot.related_approvals:
            profile = profile_by_key.get(related.profile_key)
            if profile is None or profile.process_code != related.process_code:
                raise ApiError(
                    "TRAVEL_APPROVAL_TEMPLATE_CHANGED",
                    "关联出差审批模板已变化，请重新选择",
                    409,
                )
            travel_schema = schema_by_process_code.get(profile.process_code)
            if travel_schema is None:
                travel_schema = await _call_with_heartbeat(
                    heartbeat,
                    lambda process_code=profile.process_code: self._workflow.get_form_schema(
                        process_code
                    ),
                )
                schema_by_process_code[profile.process_code] = travel_schema
            travel_mapping = {
                "startDate": profile.start_date_component_id,
                "endDate": profile.end_date_component_id,
                **(
                    {"company": profile.company_component_id}
                    if profile.company_component_id is not None
                    else {}
                ),
                **(
                    {"budgetCode": profile.budget_code_component_id}
                    if profile.budget_code_component_id is not None
                    else {}
                ),
                **(
                    {"travelType": profile.travel_type_component_id}
                    if profile.travel_type_component_id is not None
                    else {}
                ),
            }
            try:
                if profile.schema_contract_fingerprint is not None:
                    if (
                        schema_contract_fingerprint(
                            travel_schema,
                            mapped_component_ids=set(travel_mapping.values()),
                            include_publication_identity=profile.schema_contract_version != 2,
                        )
                        != profile.schema_contract_fingerprint
                    ):
                        raise ValueError
                elif travel_schema.fingerprint != profile.schema_fingerprint:
                    # Snapshots created before structural compatibility metadata
                    # existed retain the original fail-closed behavior.
                    raise ValueError
                validate_travel_template_mapping(travel_schema, travel_mapping)
                if profile.travel_type_mappings is not None:
                    source_component = next(
                        (
                            item
                            for item in travel_schema.components
                            if item.component_id == profile.travel_type_component_id
                        ),
                        None,
                    )
                    if source_component is None or {
                        item.value for item in source_component.options
                    } != set(profile.travel_type_mappings):
                        raise ValueError
            except (ApiError, ValueError):
                raise ApiError(
                    "TRAVEL_APPROVAL_TEMPLATE_CHANGED",
                    "关联出差审批模板已更新，请重新选择",
                    409,
                ) from None
            related_with_profiles.append((related, profile))

        membership_groups = {}
        for related, _profile in related_with_profiles:
            key = (
                related.process_code,
                related.listed_from_ms,
                related.listed_to_ms,
                snapshot.identity.user_id,
            )
            membership_groups.setdefault(key, []).append(related)
        for (
            process_code,
            listed_from_ms,
            listed_to_ms,
            user_id,
        ), related_group in membership_groups.items():
            expected_ids = {item.process_instance_id for item in related_group}
            listed_ids = await self._listed_instance_ids(
                process_code=process_code,
                listed_from_ms=listed_from_ms,
                listed_to_ms=listed_to_ms,
                user_id=user_id,
                expected_ids=expected_ids,
                heartbeat=heartbeat,
            )
            if not expected_ids.issubset(listed_ids):
                raise ApiError(
                    "TRAVEL_APPROVAL_MEMBERSHIP_CHANGED",
                    "所选出差审批已不可用，请重新选择",
                    409,
                )

        for related, profile in related_with_profiles:
            instance = await _call_with_heartbeat(
                heartbeat,
                lambda instance_id=related.process_instance_id: self._workflow.get_process_instance(
                    instance_id
                ),
            )
            dates = travel_approval_dates(
                instance,
                start_date_component_id=profile.start_date_component_id,
                end_date_component_id=profile.end_date_component_id,
            )
            if (
                instance.instance_id != related.process_instance_id
                or instance.originator_user_id != snapshot.identity.user_id
                or instance.status != "COMPLETED"
                or instance.result != "agree"
                or dates is None
                or dates[0] != related.start_date
                or dates[1] != related.end_date
            ):
                raise ApiError(
                    "TRAVEL_APPROVAL_MEMBERSHIP_CHANGED",
                    "所选出差审批状态或日期已变化，请重新选择",
                    409,
                )
            if job.operator_user_id is not None:
                if instance.executed_cc_user_ids is None:
                    raise ApiError(
                        "TRAVEL_APPROVAL_CC_UNVERIFIED",
                        "暂时无法核实出差审批的抄送记录，请重试",
                        502,
                    )
                if job.operator_user_id not in instance.executed_cc_user_ids:
                    raise ApiError(
                        "TRAVEL_APPROVAL_CC_REQUIRED",
                        "所选出差审批未抄送给当前经办人，请重新选择",
                        409,
                    )
            if (
                related.originator_department_id is not None
                and instance.originator_department_id != related.originator_department_id
            ):
                raise ApiError(
                    "TRAVEL_APPROVAL_DEPARTMENT_CHANGED",
                    "关联出差审批的发起部门已变化，请重新关联后提交",
                    409,
                )
            option, source_value, type_reason = travel_instance_type_option(
                instance,
                source_schema=schema_by_process_code[profile.process_code],
                component_id=profile.travel_type_component_id,
                mappings=(
                    {
                        key: FormOption(**value.model_dump())
                        for key, value in profile.travel_type_mappings.items()
                    }
                    if profile.travel_type_mappings is not None
                    else None
                ),
                fixed_option=FormOption(**profile.travel_type_option.model_dump()),
            )
            live_travel_type_options = [
                item
                for item in fields["travelType"].options
                if item.value == snapshot.selections.travel_type.value
            ]
            if (
                type_reason
                or source_value != related.source_travel_type_value
                or option is None
                or option.value != snapshot.selections.travel_type.value
                or len(live_travel_type_options) != 1
            ):
                raise ApiError(
                    "TRAVEL_APPROVAL_TYPE_CHANGED",
                    type_reason or "出差审批类别已变化，请重新关联后提交",
                    409,
                )
            company, budget, reason = travel_accounting_options(
                instance,
                source_schema=schema_by_process_code[profile.process_code],
                company_component_id=profile.company_component_id,
                budget_code_component_id=profile.budget_code_component_id,
                company_options=fields["company"].options,
                budget_options=fields["budgetCode"].options,
            )
            if (
                reason
                or company is None
                or budget is None
                or company.value != snapshot.selections.company.value
                or budget.value != snapshot.selections.budget_code.value
            ):
                raise ApiError(
                    "TRAVEL_APPROVAL_ACCOUNTING_CHANGED",
                    reason or "出差审批的所属公司或预算代码已变化，请重新关联后提交",
                    409,
                )
        _validate_original_manifest(snapshot, job.uploads)

    def generate_excel(self, job: SubmissionJob) -> tuple[str, str, bytes]:
        snapshot = self._snapshot(job)
        verify_excel_template(snapshot, self._excel_template_path)
        workbook_input = snapshot_excel_input(snapshot)
        result = generate_expense_workbook(
            template_path=self._excel_template_path,
            employee_name=workbook_input.employee_name,
            department_name=workbook_input.department_name,
            project=workbook_input.project,
            trip=workbook_input.trip,
            items=workbook_input.items,
            subsidy=workbook_input.subsidy,
            totals=workbook_input.totals,
            trips=workbook_input.trips,
            subsidies=workbook_input.subsidies,
            detailed_subsidies=workbook_input.detailed_subsidies,
            compact_subsidies=workbook_input.compact_subsidies,
            attendance_description_format=workbook_input.attendance_description_format,
            detail_order=workbook_input.detail_order,
            expense_labels=workbook_input.expense_labels,
            subject_labels=workbook_input.subject_labels,
        )
        from app.services.excel_generator import build_download_filename
        if result.filename != build_download_filename(
            snapshot.identity.name, snapshot.input.project.filename_component
        ):
            raise ApiError(
                "REIMBURSEMENT_EXCEL_NAME_MISMATCH",
                "报销单文件名与锁定快照不一致",
                409,
            )
        return snapshot_document_filename(snapshot), snapshot.excel.media_type, result.content

    def generate_bundle(self, job: SubmissionJob) -> tuple[str, str, bytes]:
        snapshot = self._snapshot(job)

        manifest = [ReceiptBundleEntry.from_snapshot(item) for item in snapshot.original_files]
        # The serial submission worker calls this synchronous step in a dedicated
        # thread. Its one-shot runner reaps the child before any quota is reserved.
        runner = KillableProcessRunner(max_waiters=0)
        try:
            content = asyncio.run(runner.run(
                render_receipt_bundle, manifest, self._staging, self._file_worker_limits,
                timeout_seconds=BUNDLE_TIMEOUT_SECONDS,
            ))
        except ProcessJobTimeout as exc:
            raise ApiError(
                "REIMBURSEMENT_BUNDLE_TIMEOUT", "票据汇总超时，请压缩较大的材料后重试", 422,
            ) from exc
        except ProcessJobResourceLimit as exc:
            raise ApiError(
                "REIMBURSEMENT_BUNDLE_RESOURCE_LIMIT",
                "票据汇总超过处理资源限制，请压缩较大的材料后重试", 422,
            ) from exc
        if not isinstance(content, bytes):
            raise ApiError(*content)
        return snapshot_document_filename(snapshot, pdf=True), "application/pdf", content

    def read_upload(self, _job: SubmissionJob, upload: SubmissionUpload) -> bytes:
        if not upload.local_storage_key:
            raise ApiError(
                "REIMBURSEMENT_LOCAL_FILE_MISSING",
                "待提交附件存储信息不完整，请联系管理员核对备份",
                500,
            )
        if upload.size_bytes is None or upload.sha256 is None:
            raise ApiError(
                "REIMBURSEMENT_LOCAL_FILE_INCOMPLETE",
                "待提交附件尚未准备完成",
                409,
            )
        try:
            return self._staging.read_bytes(
                upload.local_storage_key,
                expected_size=upload.size_bytes,
                expected_sha256=upload.sha256,
            )
        except (ReimbursementStagingError, OSError) as exc:
            raise attachment_read_error(exc, context="submission") from None

    def build_create_command(
        self,
        job: SubmissionJob,
        attachments: Sequence[ApprovalAttachment],
    ) -> CreateProcessInstanceCommand:
        return build_create_command(self._snapshot(job), attachments)

    def approval_initiator(self, job: SubmissionJob) -> SnapshotOaInitiator:
        return self._snapshot(job).approval_initiator

    def serialize_create_command(self, command: CreateProcessInstanceCommand) -> str:
        return serialize_create_command(command)

    def parse_create_command(
        self,
        value: str,
        *,
        expected_sha256: str,
    ) -> CreateProcessInstanceCommand:
        return parse_create_command(value, expected_sha256=expected_sha256)

    def create_command_hash(self, command: CreateProcessInstanceCommand) -> str:
        return create_command_sha256(command)

    def matches_instance(
        self,
        job: SubmissionJob,
        command: CreateProcessInstanceCommand,
        instance: WorkflowProcessInstance,
    ) -> bool:
        return matches_checkpointed_instance(command, instance, lambda: self._snapshot(job))

    def approval_url(self, process_instance_id: str) -> str | None:
        if self._approval_url_factory is None:
            return None
        value = self._approval_url_factory(process_instance_id)
        if not isinstance(value, str) or not value.strip() or len(value) > 2048:
            raise ApiError(
                "OA_APPROVAL_URL_INVALID",
                "审批详情链接配置无效",
                500,
            )
        return value.strip()

    def _snapshot(self, job: SubmissionJob) -> ReimbursementSnapshot:
        snapshot = parse_snapshot(job.snapshot_json, expected_sha256=job.snapshot_sha256)
        _validate_job_identity(job, snapshot)
        return snapshot

    async def validate_before_create(self, job: SubmissionJob, *, heartbeat: WorkHeartbeat) -> None:
        snapshot = self._snapshot(job)
        if snapshot.kind == "general":
            await self._validate_reimbursement_template(snapshot, heartbeat=heartbeat)
            await self._validate_general_approvals(snapshot, heartbeat=heartbeat)

    async def _validate_general_approvals(
        self, snapshot: ReimbursementSnapshot, *, heartbeat: WorkHeartbeat
    ) -> None:
        for instance_id in snapshot.input.general_approval_ids:
            await _call_with_heartbeat(
                heartbeat,
                lambda instance_id=instance_id: verify_general_approvals(
                    self._workflow,
                    user_id=snapshot.identity.user_id,
                    instance_ids=[instance_id],
                ),
            )

    async def _validate_reimbursement_template(
        self, snapshot: ReimbursementSnapshot, *, heartbeat: WorkHeartbeat
    ) -> dict[str, FormComponent]:
        schema = await _call_with_heartbeat(
            heartbeat,
            lambda: self._workflow.get_form_schema(snapshot.template.process_code),
        )
        stored_schema = form_schema_from_dict(json.loads(snapshot.template.schema_canonical_json))
        fields = {field.logical_key: field.component_id for field in snapshot.template.fields}
        if (
            classify_schema_change(
                stored_schema,
                schema,
                mapped_component_ids=set(fields.values()),
            )
            is SchemaChangeKind.INCOMPATIBLE
        ):
            raise ApiError(
                "OA_TEMPLATE_CHANGED",
                "审批模板已更新，请重新确认后提交",
                409,
            )
        try:
            if snapshot.kind == "general":
                if schema_bindings(schema) != fields:
                    raise ApiError("OA_TEMPLATE_CHANGED", "普通费用审批模板已变化", 409)
            else:
                validate_template_mapping(schema, fields)
        except ApiError:
            raise ApiError(
                "OA_TEMPLATE_CHANGED",
                "审批模板已更新，请重新确认后提交",
                409,
            ) from None
        components = {component.component_id: component for component in schema.components}
        mapped = {key: components[component_id] for key, component_id in fields.items()}
        if snapshot.kind == "general":
            for key, values in (
                ("company", {snapshot.selections.company.value}),
                ("budgetCode", {snapshot.selections.budget_code.value}),
                ("subjects", {item.subject_value for item in snapshot.input.items}),
            ):
                if not values.issubset({option.value for option in mapped[key].options}):
                    raise ApiError("OA_TEMPLATE_CHANGED", "普通费用报销选项已失效，请重新选择", 409)
            require_current_subject_categories(
                mapped["subjects"].options,
                ((item.subject_value, item.category) for item in snapshot.input.items),
            )
        return mapped

    async def _listed_instance_ids(
        self,
        *,
        process_code: str,
        listed_from_ms: int,
        listed_to_ms: int,
        user_id: str,
        expected_ids: set[str],
        heartbeat: WorkHeartbeat,
    ) -> frozenset[str]:
        listed_ids: set[str] = set()
        page_count = 0
        for range_start, range_end in dingtalk_process_query_ranges(
            listed_from_ms,
            listed_to_ms,
        ):
            next_token = 0
            while True:
                if page_count >= 50:
                    raise ApiError(
                        "TRAVEL_APPROVAL_RESULT_LIMIT",
                        "关联出差审批查询结果过多，请缩小日期范围",
                        422,
                    )
                page_count += 1
                page = await _call_with_heartbeat(
                    heartbeat,
                    lambda token=next_token, start=range_start, end=range_end: (
                        self._workflow.list_process_instance_ids(
                            process_code=process_code,
                            start_time=start,
                            end_time=end,
                            next_token=token,
                            max_results=20,
                            user_ids=(user_id,),
                            statuses=("COMPLETED",),
                        )
                    ),
                )
                listed_ids.update(page.instance_ids)
                if expected_ids.issubset(listed_ids):
                    return frozenset(listed_ids)
                if page.next_token is None:
                    break
                next_token = page.next_token
        return frozenset(listed_ids)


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
            )
        if claim is None:
            return None
        return replace(
            _work_lease(claim.lease, ReimbursementSubmissionStatus(claim.status)),
            operator_user_id=claim.operator_user_id,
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
                now=now,
            )
        return _work_lease(renewed, lease.status)

    def load_job(self, lease: SubmissionLease) -> SubmissionJob:
        now = _utc_now()
        with self._session_factory() as database:
            submission = database.scalar(
                select(ReimbursementSubmission).where(
                    ReimbursementSubmission.id == lease.submission_id,
                    ReimbursementSubmission.corp_id == lease.corp_id,
                    ReimbursementSubmission.originator_user_id == lease.user_id,
                    ReimbursementSubmission.status_version == lease.status_version,
                    ReimbursementSubmission.status == lease.status.value,
                    ReimbursementSubmission.lease_owner == self._worker_id,
                    ReimbursementSubmission.lease_token == lease.token,
                    ReimbursementSubmission.lease_expires_at.is_not(None),
                    ReimbursementSubmission.lease_expires_at > now,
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
        increment_attempt: bool = False,
        increment_reconciliation: bool = False,
    ) -> SubmissionLease:
        del increment_attempt, increment_reconciliation
        now = _utc_now()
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
                return _work_lease(changed, to_status)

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
        _validate_original_manifest(snapshot, job.uploads)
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
                expires_at=_utc_now() + timedelta(seconds=self._generated_reservation_seconds),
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
        return _work_lease(changed, ReimbursementSubmissionStatus.ORPHAN_CLEANUP)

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
            validate_draft_file_references(
                database,
                draft_id=submission.draft_id,
                draft_input=draft_input_from_snapshot(snapshot),
                require_terminal_disposition=True,
                require_submission_proofs=True,
                # Existing immutable submissions retain their frozen manifest.
                # New association policy is checked before preview/review/lock.
                require_linked_support_files=False,
            )
            sources = database.scalars(
                select(ReimbursementDraftFile).where(
                    ReimbursementDraftFile.draft_id == submission.draft_id,
                    ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
                )
            ).all()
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
        return _work_lease(changed, ReimbursementSubmissionStatus.OA_CREATING)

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
        return _work_lease(changed, ReimbursementSubmissionStatus.VERIFYING)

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
                now=max(_utc_now(), _as_utc(now)),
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


class LinkedLocalFileMaintenance:
    """Release safe local bytes, then CAS all affected accounting rows."""

    def __init__(
        self,
        *,
        corp_id: str,
        session_factory: sessionmaker[Session],
        staging: ReimbursementStaging,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self._corp_id = corp_id
        self._session_factory = session_factory
        self._staging = staging
        self._clock = clock or _utc_now
        self._upload_cursor: str | None = None
        self._source_cursor: str | None = None

    async def _database_call(self, operation: Callable[..., _T], **kwargs: object) -> _T:
        def run() -> _T:
            with self._session_factory() as database:
                return operation(database, **kwargs)

        return await asyncio.to_thread(run)

    async def release_linked_local_files(self, *, limit: int) -> int:
        release_at = self._clock()
        candidates, self._upload_cursor = await self._database_call(
            list_due_linked_local_release_candidates,
            corp_id=self._corp_id,
            limit=limit,
            now=release_at,
            after_id=self._upload_cursor,
        )
        released = 0
        for candidate in candidates:
            try:
                await asyncio.to_thread(
                    self._staging.delete,
                    candidate.local_storage_key,
                    expected_size=candidate.size_bytes,
                    expected_sha256=candidate.sha256,
                    missing_ok=True,
                )
                await self._database_call(
                    finalize_local_upload_release,
                    corp_id=candidate.corp_id,
                    user_id=candidate.user_id,
                    submission_id=candidate.submission_id,
                    upload_id=candidate.upload_id,
                    expected_status_version=candidate.upload_status_version,
                    now=release_at,
                )
                released += 1
            except ReimbursementSubmissionConflict:
                continue
            except Exception as exc:
                logger.error(
                    "Linked reimbursement local file could not be released",
                    extra={
                        "submission_id": candidate.submission_id,
                        "upload_id": candidate.upload_id,
                        "exception_type": type(exc).__name__,
                    },
                )
        source_candidates, self._source_cursor = await self._database_call(
            list_due_bundled_source_release_candidates,
            corp_id=self._corp_id,
            limit=limit,
            now=release_at,
            after_id=self._source_cursor,
        )
        for candidate in source_candidates:
            try:
                await asyncio.to_thread(
                    self._staging.delete,
                    candidate.storage_key,
                    expected_size=candidate.size_bytes,
                    expected_sha256=candidate.sha256,
                    missing_ok=True,
                )
                await self._database_call(
                    finalize_bundled_source_release, candidate=candidate, now=release_at
                )
                released += 1
            except ReimbursementSubmissionConflict:
                continue
            except Exception as exc:
                logger.error(
                    "Bundled reimbursement source could not be released",
                    extra={
                        "submission_id": candidate.submission_id,
                        "draft_file_id": candidate.file_id,
                        "exception_type": type(exc).__name__,
                    },
                )
        return released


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
        self._clock = clock or _utc_now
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
        self._retry_base_seconds = retry_base_seconds
        self._retry_max_seconds = retry_max_seconds
        self._reconciliation_seconds = reconciliation_seconds
        self._clock = clock or _utc_now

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

    async def _run_validation(self, lease: SubmissionLease, job: SubmissionJob) -> None:
        lease = await self._renew(lease)

        async def heartbeat() -> None:
            nonlocal lease
            lease = await self._renew(lease)

        try:
            await self._materializer.validate(job, heartbeat=heartbeat)
        except ValueError:
            logger.exception(
                "Reimbursement validation rejected invalid local data",
                extra={"submission_id": job.id},
            )
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.FAILED_FINAL,
                error_code="REIMBURSEMENT_VALIDATION_INVALID",
                error_message="报销提交校验失败，请返回检查内容后重试",
            )
            return
        except ApiError as exc:
            if _is_retryable_validation_error(exc):
                await self._schedule_retry(
                    lease,
                    resume_status=ReimbursementSubmissionStatus.VALIDATING,
                    code=exc.code,
                    message=_with_dingtalk_cause("正在重新核对钉钉审批信息", exc),
                    attempt_count=job.attempt_count,
                )
                return
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.FAILED_FINAL,
                error_code=exc.code,
                error_message=exc.message,
            )
            return
        lease = await self._transition(
            lease,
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
        try:
            lease = await self._renew(lease)
            job = await self._state_call(self._state.load_job, lease)
            # A rejected commit is checkpointed before the job enters cleanup or fails.
            # Resume that outcome if the previous worker stopped between the two writes.
            for upload in job.uploads:
                code = upload.last_error_code
                if (
                    upload.status is ReimbursementUploadStatus.PENDING and code
                    and (code == "DINGTALK_STORAGE_COMMIT_REJECTED" or dingtalk_failure_cause(code))
                ):
                    raise DingTalkStorageCommitRejected(code)
            initiator = self._materializer.approval_initiator(job)
            space = None
            for upload in job.uploads:
                if upload.status is ReimbursementUploadStatus.COMMITTED:
                    outcome = await self._storage.probe_attachment(
                        union_id=initiator.union_id,
                        expected=upload.as_attachment(),
                    )
                    if outcome is AttachmentProbe.EXACT:
                        continue
                    if outcome is AttachmentProbe.MISMATCH:
                        await self._transition(
                            lease,
                            to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                            error_code="DINGTALK_ATTACHMENT_MISMATCH",
                            error_message="已上传附件与锁定快照不一致",
                        )
                        return
                    await self._transition(
                        lease,
                        to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                        error_code="DINGTALK_COMMITTED_FILE_MISSING",
                        error_message="已提交附件在钉盘中不存在，需要人工核对",
                    )
                    return
                if upload.status is ReimbursementUploadStatus.COMMIT_UNCERTAIN:
                    await self._transition(
                        lease,
                        to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                        error_code="DINGTALK_STORAGE_COMMIT_UNKNOWN",
                        error_message="附件提交结果需要人工核对",
                    )
                    return
                if space is None:
                    space = await self._storage.get_approval_space(initiator.user_id)
                lease = await self._upload_one(lease, job, upload, space, initiator.union_id)
        except _UploadCommitUncertain:
            return
        except _RetryableUploadFailure as failure:
            # ``_upload_one`` renews the submission lease around each remote
            # mutation.  When it fails, the caller's pre-call lease is stale;
            # retry scheduling must use the latest durable lease carried out
            # with the failure.
            await self._handle_pre_create_failure(
                failure.lease,
                resume_status=ReimbursementSubmissionStatus.UPLOADING,
                error=failure.error,
                attempt_count=job.attempt_count,
            )
            return
        except ApiError as exc:
            await self._handle_pre_create_failure(
                lease,
                resume_status=ReimbursementSubmissionStatus.UPLOADING,
                error=exc,
                attempt_count=job.attempt_count,
            )
            return

        async def heartbeat() -> None:
            nonlocal lease
            lease = await self._renew(lease)

        try:
            job = await self._state_call(self._state.load_job, lease)
            attachments = tuple(upload.as_attachment() for upload in job.uploads)
            command = self._materializer.build_create_command(job, attachments)
            request_json = self._materializer.serialize_create_command(command)
            request_hash = self._materializer.create_command_hash(command)
            await self._materializer.validate_before_create(job, heartbeat=heartbeat)
            deadline = self._clock() + timedelta(seconds=self._reconciliation_seconds)
            lease = await self._state_call(
                self._state.checkpoint_oa_create,
                lease,
                request_json=request_json,
                request_hash=request_hash,
                reconciliation_deadline_at=deadline,
            )
        except ApiError as exc:
            await self._handle_pre_create_failure(
                lease,
                resume_status=ReimbursementSubmissionStatus.UPLOADING,
                error=exc,
                attempt_count=job.attempt_count,
            )
            return
        await self._create_once(lease, command)

    async def _upload_one(
        self,
        lease: SubmissionLease,
        job: SubmissionJob,
        upload: SubmissionUpload,
        space: ApprovalSpace,
        union_id: str,
    ) -> SubmissionLease:
        content = await asyncio.to_thread(self._materializer.read_upload, job, upload)
        approval_file = upload.as_approval_file(content)
        prepared = await self._storage.prepare_upload(
            space=space,
            union_id=union_id,
            file=approval_file,
        )
        lease = await self._renew(lease)
        upload = await self._state_call(self._state.begin_upload_put, lease, upload)
        try:
            await self._storage.put_prepared_upload(prepared=prepared)
        except asyncio.CancelledError:
            await self._persist_state(
                self._state.mark_upload_retryable,
                lease,
                upload,
                error_code="DINGTALK_STORAGE_PUT_INTERRUPTED",
            )
            raise
        except ApiError as exc:
            await self._state_call(
                self._state.mark_upload_retryable,
                lease,
                upload,
                error_code=exc.code,
            )
            raise _RetryableUploadFailure(lease=lease, error=exc) from None
        upload = await self._state_call(self._state.record_upload_put_done, lease, upload)
        lease = await self._renew(lease)
        upload = await self._state_call(self._state.begin_upload_commit, lease, upload)
        try:
            attachment = await self._storage.commit_prepared_upload(prepared=prepared)
            _validate_committed_attachment(approval_file, attachment)
        except asyncio.CancelledError:
            await self._persist_state(
                self._state.mark_upload_commit_uncertain,
                lease,
                upload,
                error_code="DINGTALK_STORAGE_COMMIT_INTERRUPTED",
            )
            raise
        except DingTalkStorageCommitOutcomeUnknown as exc:
            await self._state_call(
                self._state.mark_upload_commit_uncertain,
                lease,
                upload,
                error_code=exc.code,
                error_message=exc.message,
            )
            raise _UploadCommitUncertain from None
        except ApiError as exc:
            # A definitive rejection created no dentry. Persist the reason
            # before deciding how to finish the parent task.
            await self._state_call(
                self._state.mark_upload_retryable,
                lease,
                upload,
                error_code=exc.code,
            )
            raise _RetryableUploadFailure(lease=lease, error=exc) from None
        await self._state_call(
            self._state.record_upload_committed,
            lease,
            upload,
            attachment,
        )
        return lease

    async def _create_once(
        self,
        lease: SubmissionLease,
        command: CreateProcessInstanceCommand,
    ) -> None:
        lease = await self._renew(lease)
        try:
            created = await self._workflow.create_process_instance(command)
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
        except DingTalkProcessInstanceCreateRejected as exc:
            lease = await self._state_call(
                self._state.confirm_orphan_cleanup,
                lease,
                confirmation_code=exc.code,
                now=self._clock(),
            )
            job = await self._state_call(self._state.load_job, lease)
            await self._run_orphan_cleanup(lease, job)
            return
        except ApiError as exc:
            # Permission/authentication rejection is returned without an OA ID
            # and is safe for orphan cleanup; no automatic create replay occurs.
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
            return await self._state_call(
                self._state.record_oa_instance, lease, process_instance_id=instance_id,
            )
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

        async def heartbeat() -> None:
            nonlocal lease
            lease = await self._renew(lease)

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
        try:
            candidates = await self._matching_candidates(
                job,
                command,
                heartbeat=heartbeat,
                deadline=_as_utc(job.reconciliation_deadline_at),
            )
        except ApiError as exc:
            await self._reschedule_reconciliation(lease, job, exc.code)
            return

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
                    increment_reconciliation=True,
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
                increment_reconciliation=True,
            )
            return
        await self._reschedule_reconciliation(lease, job, "OA_RECONCILIATION_NOT_FOUND")

    async def _matching_candidates(
        self,
        job: SubmissionJob,
        command: CreateProcessInstanceCommand,
        *,
        heartbeat: WorkHeartbeat,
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
            result = await _call_with_heartbeat(heartbeat, read)
            require_open_window()
            return result

        started = _as_utc(job.oa_create_started_at)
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
                increment_reconciliation=True,
            )
            return
        if deadline is None or self._clock() >= _as_utc(deadline):
            message = (
                f"{cause}。安全核对期已结束，请联系管理员核对审批结果"
                if cause else "在安全核对期内未找到唯一审批，请人工处理"
            )
            await self._transition(
                lease,
                to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                error_code=cause_code if cause else error_code,
                error_message=message,
                increment_reconciliation=True,
            )
            return
        delay = _bounded_retry_delay(
            job.attempt_count,
            base=self._retry_base_seconds,
            maximum=self._retry_max_seconds,
        )
        message = "审批创建结果仍在核对"
        if cause_code == "DINGTALK_API_QUOTA_EXCEEDED":
            message = "审批创建结果仍在核对，请管理员检查额度。额度恢复后系统将继续核对"
        await self._transition(
            lease,
            to_status=ReimbursementSubmissionStatus.RECONCILING,
            next_attempt_at=min(self._clock() + timedelta(seconds=delay), _as_utc(deadline)),
            error_code=error_code,
            error_message=f"{cause}。{message}" if cause else message,
            increment_attempt=True,
            increment_reconciliation=True,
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
        try:
            instance = await self._workflow.get_process_instance(job.process_instance_id)
        except ApiError as exc:
            if _is_retryable_remote_error(exc):
                await self._schedule_retry(
                    lease,
                    resume_status=ReimbursementSubmissionStatus.VERIFYING,
                    code=exc.code,
                    message=_with_dingtalk_cause("审批已创建，正在重新核对内容", exc),
                    attempt_count=job.attempt_count,
                )
            else:
                await self._transition(
                    lease,
                    to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                    error_code=exc.code,
                    error_message=_with_dingtalk_cause(
                        "审批已创建但无法继续自动回读，需要人工核对", exc,
                    ),
                )
            return
        await self._verify_loaded_instance(lease, job, instance, command)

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
        for upload in job.uploads:
            if upload.status in {
                ReimbursementUploadStatus.CLEANED,
                ReimbursementUploadStatus.DISCARDED,
            }:
                continue
            if upload.status not in {
                ReimbursementUploadStatus.COMMITTED,
                ReimbursementUploadStatus.CLEANUP_PENDING,
            }:
                continue
            if upload.status is ReimbursementUploadStatus.COMMITTED:
                upload = await self._state_call(
                    self._state.begin_upload_cleanup,
                    lease,
                    upload,
                )
            try:
                if union_id is None:
                    union_id = self._materializer.approval_initiator(job).union_id
                outcome = await self._storage.recycle_attachment(
                    union_id=union_id,
                    attachment=upload.as_attachment(),
                )
            except ApiError as exc:
                if _is_retryable_remote_error(exc):
                    await self._schedule_retry(
                        lease,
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
                        lease,
                        to_status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
                        error_code=exc.code,
                        error_message=with_rejection(message),
                    )
                return
            if outcome is AttachmentRecycleOutcome.RETRY_LATER:
                await self._schedule_retry(
                    lease,
                    resume_status=ReimbursementSubmissionStatus.ORPHAN_CLEANUP,
                    code="DINGTALK_STORAGE_CLEANUP_PENDING",
                    message=with_rejection("未关联附件仍在清理，系统将稍后重试"),
                    attempt_count=job.attempt_count,
                )
                return
            await self._state_call(
                self._state.record_upload_cleaned,
                lease,
                upload,
                now=self._clock(),
            )
        await self._transition(
            lease,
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

    async def _schedule_retry(
        self,
        lease: SubmissionLease,
        *,
        resume_status: ReimbursementSubmissionStatus,
        code: str,
        message: str,
        attempt_count: int,
    ) -> None:
        delay = _bounded_retry_delay(
            attempt_count,
            base=self._retry_base_seconds,
            maximum=self._retry_max_seconds,
        )
        await self._transition(
            lease,
            to_status=ReimbursementSubmissionStatus.FAILED_RETRYABLE,
            resume_status=resume_status,
            next_attempt_at=self._clock() + timedelta(seconds=delay),
            error_code=code,
            error_message=message,
            increment_attempt=True,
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
        increment_attempt: bool = False,
        increment_reconciliation: bool = False,
    ) -> SubmissionLease:
        return await self._state_call(
            self._state.transition,
            lease,
            to_status=to_status,
            next_attempt_at=next_attempt_at,
            resume_status=resume_status,
            error_code=error_code,
            error_message=error_message,
            increment_attempt=increment_attempt,
            increment_reconciliation=increment_reconciliation,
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
                    errorCode=code if isinstance(code, str) else None,
                    nextAttemptAt=(
                        _as_utc(next_attempt_at).isoformat()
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
        task = asyncio.create_task(self._state_call(function, *args, **kwargs))
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            await task
            raise


class _UploadCommitUncertain(RuntimeError):
    pass


class _RetryableUploadFailure(RuntimeError):
    """Retryable remote failure paired with the latest renewed DB lease."""

    def __init__(self, *, lease: SubmissionLease, error: ApiError) -> None:
        super().__init__(error.code)
        self.lease = lease
        self.error = error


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
        or committed.file_size != source.size
        or not type_matches_source
        or not name_matches_type
    ):
        raise DingTalkStorageCommitOutcomeUnknown(
            http_status=200,
            possible_space_id=(committed.space_id if isinstance(committed.space_id, str) else None),
            possible_file_id=(committed.file_id if isinstance(committed.file_id, str) else None),
        )


def matches_checkpointed_instance(
    command: CreateProcessInstanceCommand,
    instance: WorkflowProcessInstance,
    load_snapshot: Callable[[], ReimbursementSnapshot],
) -> bool:
    empty_relation = None
    if not any(field.component_type == "RelateField" for field in command.form_values):
        snapshot = load_snapshot()
        if snapshot.kind == "general" and not snapshot.input.general_approval_ids:
            empty_relation = next(
                field for field in snapshot.template.fields
                if field.logical_key == "relatedApprovals"
            )
    return strict_instance_matches_command(command, instance, empty_relation=empty_relation)


def strict_instance_matches_command(
    command: CreateProcessInstanceCommand,
    instance: WorkflowProcessInstance,
    *,
    empty_relation: SnapshotTemplateField | None = None,
) -> bool:
    """Fail closed unless every submitted form value is present and exact."""

    if instance.originator_user_id != command.originator_user_id:
        return False
    if instance.originator_department_id != str(command.department_id):
        return False

    by_id = {
        value.component_id: value
        for value in instance.form_values
        if value.component_id is not None
    }
    by_name: dict[str, list[WorkflowFormValue]] = {}
    for value in instance.form_values:
        by_name.setdefault(value.name, []).append(value)
    if empty_relation is not None:
        relations = [
            value
            for value in instance.form_values
            if value.component_id == empty_relation.component_id
            or (value.component_id is None and value.name == empty_relation.name)
        ]
        if len(relations) > 1 or any(not _empty_relate_field_matches(value) for value in relations):
            return False
    for expected in command.form_values:
        if expected.component_id is not None:
            actual = by_id.get(expected.component_id)
        else:
            named = by_name.get(expected.name, [])
            actual = named[0] if len(named) == 1 else None
        if actual is None:
            return False
        if actual.name != expected.name or not _form_value_matches(expected, actual):
            return False
        if expected.component_type is not None and actual.component_type != expected.component_type:
            return False
        if expected.biz_alias is not None and actual.biz_alias != expected.biz_alias:
            return False
    return True


def _empty_relate_field_matches(actual: WorkflowFormValue) -> bool:
    """Accept an omitted or genuinely empty relation, including DingTalk's empty extValue."""
    try:
        value = _strict_json_value(actual.value) if actual.value and actual.value.strip() else None
        ext = (
            _strict_json_value(actual.ext_value)
            if actual.ext_value and actual.ext_value.strip()
            else None
        )
    except ValueError:
        return False
    return value in (None, []) and ext in (None, [], {"list": []})


def _form_value_matches(
    expected: CreateWorkflowFormValue,
    actual: WorkflowFormValue,
) -> bool:
    """Compare structured controls semantically and plain controls byte-for-byte."""

    if expected.component_type == "RelateField":
        return _relate_field_matches(expected.value, actual)
    if expected.component_type == "DDDateRangeField":
        from app.services.oa_date_range import parse_date_range

        dates = parse_date_range(expected.value)
        return dates is not None and dates == parse_date_range(actual.value)
    if expected.component_type not in _JSON_FORM_COMPONENT_TYPES:
        return actual.value == expected.value
    if actual.value is None:
        return False
    try:
        return _strict_json_value(actual.value) == _strict_json_value(expected.value)
    except ValueError:
        return False


def _relate_field_matches(expected_raw: str, actual: WorkflowFormValue) -> bool:
    """Accept DingTalk's title display value only when extValue proves the exact IDs."""

    try:
        expected = _strict_json_value(expected_raw)
        if (
            not isinstance(expected, list)
            or any(not isinstance(item, str) or not item for item in expected)
            or len(expected) != len(set(expected))
        ):
            return False
        display = _strict_json_value(actual.value) if actual.value is not None else None
        if actual.ext_value is None:
            # Older responses can echo IDs directly. An explicit relation list
            # is authoritative whenever present, even if the display matches.
            return display == expected
        ext_value = _strict_json_value(actual.ext_value)
        if not isinstance(ext_value, dict) or set(ext_value) != {"list"}:
            return False
        entries = ext_value["list"]
        if not isinstance(entries, list):
            return False
        actual_ids = []
        for entry in entries:
            if not isinstance(entry, dict):
                return False
            instance_id = entry.get("procInstId")
            if not isinstance(instance_id, str) or not instance_id:
                return False
            actual_ids.append(instance_id)
        return actual_ids == expected
    except ValueError:
        return False


def _strict_json_value(raw: str) -> object:
    def object_pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
        value: dict[str, object] = {}
        for key, item in pairs:
            if key in value:
                raise ValueError("duplicate JSON key")
            value[key] = item
        return value

    try:
        return json.loads(
            raw,
            object_pairs_hook=object_pairs,
            parse_constant=lambda _value: (_ for _ in ()).throw(ValueError()),
        )
    except (TypeError, ValueError):
        raise ValueError("invalid JSON form value") from None


def _with_dingtalk_cause(message: str, error: ApiError) -> str:
    cause = dingtalk_failure_cause(error.code)
    return f"{cause}。{message}" if cause else message


def _is_retryable_validation_error(error: ApiError) -> bool:
    if error.code == "TRAVEL_APPROVAL_CC_UNVERIFIED":
        return True
    if not isinstance(error, DingTalkOpenAPIError):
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


def _is_retryable_pre_create_error(error: ApiError) -> bool:
    """Allow retries only for explicitly transient local or remote failures."""

    if error.code in {
        "REIMBURSEMENT_EXCEL_GENERATION_PENDING",
        "REIMBURSEMENT_STAGING_UNAVAILABLE",
    }:
        return True
    return _is_retryable_remote_error(error)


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


def _validate_job_identity(
    job: SubmissionJob,
    snapshot: ReimbursementSnapshot,
) -> None:
    if (
        snapshot.draft_id != job.draft_id
        or snapshot.template.process_code != job.process_code
        or snapshot.identity.user_id != job.originator_user_id
        or snapshot.identity.union_id != job.originator_union_id
        or snapshot.identity.department_id != str(job.department_id)
        or (
            snapshot.oa_initiator is not None
            and snapshot.oa_initiator.user_id != job.operator_user_id
        )
    ):
        raise ApiError(
            "REIMBURSEMENT_SNAPSHOT_IDENTITY_MISMATCH",
            "报销提交身份与锁定快照不一致",
            409,
        )


def _validate_original_manifest(
    snapshot: ReimbursementSnapshot,
    uploads: Sequence[SubmissionUpload],
) -> None:
    expected = {(role.value, order) for role, order in generated_upload_manifest(snapshot)}
    if any((item.role, item.sort_order) not in expected for item in uploads):
        raise ApiError(
            "REIMBURSEMENT_ATTACHMENT_MANIFEST_CHANGED",
            "附件清单与锁定的报销内容不一致，请联系管理员",
            409,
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
) -> SubmissionLease:
    return SubmissionLease(
        submission_id=lease.submission_id,
        corp_id=lease.corp_id,
        user_id=lease.user_id,
        token=lease.lease_token,
        status_version=lease.expected_status_version,
        status=status,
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


def _bounded_retry_delay(attempt_count: int, *, base: int, maximum: int) -> int:
    exponent = max(0, min(int(attempt_count), 20))
    return min(maximum, base * (2**exponent))


def _utc_now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(UTC).replace(tzinfo=None)


def _epoch_millis(value: datetime) -> int:
    aware = value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
    return int(aware.timestamp() * 1000)
