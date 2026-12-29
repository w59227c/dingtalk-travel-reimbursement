"""Validate frozen inputs and build OA attachments and requests from the same snapshot."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable, Sequence
from pathlib import Path

from app.core.errors import ApiError
from app.integrations.dingtalk.storage import ApprovalAttachment
from app.integrations.dingtalk.workflow import (
    CreateProcessInstanceCommand,
    DingTalkWorkflowClient,
    FormComponent,
    FormOption,
    WorkflowProcessInstance,
    form_schema_from_dict,
)
from app.services.excel_generator import build_download_filename
from app.services.materials.receipt_bundle import (
    BUNDLE_TIMEOUT_SECONDS,
    ReceiptBundleEntry,
    render_receipt_bundle,
)
from app.services.materials.reimbursement_file_errors import attachment_read_error
from app.services.materials.reimbursement_staging import (
    ReimbursementStaging,
    ReimbursementStagingError,
)
from app.services.oa.general_approvals import verify_general_approvals
from app.services.oa.oa_reimbursement_payload import (
    ReimbursementSnapshot,
    SnapshotOaInitiator,
    build_create_command,
    create_command_sha256,
    generated_upload_manifest,
    parse_create_command,
    parse_snapshot,
    serialize_create_command,
    snapshot_document_filename,
    snapshot_excel_input,
    verify_excel_template,
)
from app.services.oa.oa_submission_job import (
    SubmissionJob,
    SubmissionUpload,
    WorkHeartbeat,
    call_with_heartbeat,
    read_related_approval,
)
from app.services.oa.oa_submission_readback import matches_checkpointed_instance
from app.services.oa.oa_template_compatibility import (
    SchemaChangeKind,
    classify_schema_change,
    schema_contract_fingerprint,
)
from app.services.oa.oa_template_profiles import (
    validate_template_mapping,
    validate_travel_template_mapping,
)
from app.services.oa.travel_approvals import (
    dingtalk_process_query_ranges,
    travel_accounting_options,
    travel_approval_dates,
    travel_instance_type_option,
)
from app.services.process_jobs import (
    KillableProcessRunner,
    ProcessJobResourceLimit,
    ProcessJobTimeout,
)
from app.services.reimbursement.general_reimbursement import (
    require_current_subject_categories,
    schema_bindings,
)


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
        await call_with_heartbeat(
            heartbeat,
            lambda: asyncio.to_thread(
                verify_excel_template,
                snapshot,
                self._excel_template_path,
            ),
        )
        await self._validate_live_approvals(job, snapshot, heartbeat=heartbeat)
        validate_original_manifest(snapshot, job.uploads)

    async def validate_before_create(self, job: SubmissionJob, *, heartbeat: WorkHeartbeat) -> None:
        # UPLOADING can resume long after validation. Recheck even on the first
        # attempt, since an approval may have changed while attaching files.
        await self._validate_live_approvals(job, self._snapshot(job), heartbeat=heartbeat)

    async def _validate_live_approvals(
        self,
        job: SubmissionJob,
        snapshot: ReimbursementSnapshot,
        *,
        heartbeat: WorkHeartbeat,
    ) -> None:
        fields = await self._validate_reimbursement_template(snapshot, heartbeat=heartbeat)
        if snapshot.kind == "general":
            await self._validate_general_approvals(snapshot, heartbeat=heartbeat)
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
                travel_schema = await call_with_heartbeat(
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

        for position, (related, profile) in enumerate(related_with_profiles, 1):
            instance = await read_related_approval(
                heartbeat,
                position,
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
            related.require_current_category(
                schema_by_process_code[profile.process_code],
                profile.travel_type_component_id,
                frozen_target_label=snapshot.selections.travel_type.label,
                current_target_label=live_travel_type_options[0].label,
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

    def generate_excel(self, job: SubmissionJob) -> tuple[str, str, bytes]:
        snapshot = self._snapshot(job)
        verify_excel_template(snapshot, self._excel_template_path)
        workbook_input = snapshot_excel_input(snapshot)
        result = workbook_input.render(self._excel_template_path)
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

    async def _validate_general_approvals(
        self, snapshot: ReimbursementSnapshot, *, heartbeat: WorkHeartbeat
    ) -> None:
        for position, instance_id in enumerate(snapshot.input.general_approval_ids, 1):
            await read_related_approval(
                heartbeat,
                position,
                lambda instance_id=instance_id: verify_general_approvals(
                    self._workflow,
                    user_id=snapshot.identity.user_id,
                    instance_ids=[instance_id],
                ),
            )

    async def _validate_reimbursement_template(
        self, snapshot: ReimbursementSnapshot, *, heartbeat: WorkHeartbeat
    ) -> dict[str, FormComponent]:
        schema = await call_with_heartbeat(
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
                page = await call_with_heartbeat(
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


def validate_original_manifest(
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
