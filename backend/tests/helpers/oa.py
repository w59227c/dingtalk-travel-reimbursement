"""Synthetic DingTalk workflow, storage, draft and worker builders for OA tests."""

from __future__ import annotations

import asyncio
import hashlib
import json
from dataclasses import dataclass
from datetime import date, timedelta

from app.core.errors import ApiError
from app.integrations.dingtalk.approval_summary import approval_summary_fields
from app.integrations.dingtalk.storage import (
    ApprovalAttachment,
    ApprovalFile,
    ApprovalSpace,
    AttachmentProbe,
    AttachmentRecycleOutcome,
    DingTalkStorageClient,
    DingTalkStorageCommitOutcomeUnknown,
    DingTalkStorageUploadError,
)
from app.integrations.dingtalk.workflow import (
    CreatedProcessInstance,
    CreateProcessInstanceCommand,
    FormComponent,
    FormOption,
    FormSchema,
    RelatedTemplatePolicy,
    WorkflowApprovalSummary,
    WorkflowFormValue,
    WorkflowInstanceIdPage,
    WorkflowProcessInstance,
    schema_fingerprint,
)
from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementDraftFileRole,
    ReimbursementDraftFileStatus,
    ReimbursementDraftRelatedApproval,
    ReimbursementDraftStatus,
    ReimbursementOcrStatus,
    utc_now,
)
from app.schemas.reimbursements import ReimbursementDraftInput
from app.services.materials.reimbursement_staging import StagingArea
from app.services.oa.oa_reimbursement import (
    DurableOAReimbursementWorker,
    OAReimbursementProcessor,
)
from app.services.oa.oa_submission_materials import SnapshotSubmissionMaterializer
from app.services.oa.oa_submission_state import DatabaseSubmissionState
from app.services.oa.oa_template_profiles import (
    TravelProfileConfirmation,
    confirm_template_catalog,
    require_submission_ready_catalog,
)
from app.services.oa.travel_approvals import TravelApprovalQueryWindow
from app.services.reimbursement.reimbursement_drafts import DraftActor, validate_and_calculate_input
from app.services.submission.reimbursement_submission_cleanup import LinkedLocalFileMaintenance
from tests.helpers.receipts import image_bytes, pdf_bytes

REIMBURSEMENT_PROCESS_CODE = "PROC-INTEGRATION-REIMBURSEMENT"
TRAVEL_PROCESS_CODE = "PROC-INTEGRATION-TRAVEL"
TRAVEL_INSTANCE_ID = "travel-instance-1"
TRAVEL_INSTANCE_ID_2 = "travel-instance-2"
OA_INSTANCE_ID = "oa-instance-1"
OA_BUSINESS_ID = "OA-202609040001"
PERSONAL_ACTOR = DraftActor("corp-fixed", "mock-user", "100", "测试部门")
APPROVAL_WINDOW = TravelApprovalQueryWindow.from_dates(date(2026, 8, 15), date(2026, 9, 5))
MAPPINGS = {
    "company": "company-id",
    "budgetCode": "budget-id",
    "travelType": "travel-type-id",
    "startDate": "start-id",
    "endDate": "end-id",
    "durationDays": "duration-id",
    "description": "description-id",
    "reimbursementAmount": "amount-id",
    "relatedApprovals": "related-id",
    "attachments": "attachment-id",
}


def oa_component(
    component_id: str,
    component_type: str,
    label: str,
    *,
    options: tuple[FormOption, ...] = (),
    related_policy: RelatedTemplatePolicy | None = None,
) -> FormComponent:
    return FormComponent(
        component_id=component_id,
        component_type=component_type,
        label=label,
        biz_alias=f"alias-{component_id}",
        required=True,
        disabled=False,
        hidden=False,
        ancestor_disabled=False,
        ancestor_hidden=False,
        nested=False,
        in_subtable=False,
        unsupported_container_ancestor=False,
        value_format="yyyy-MM-dd" if component_type == "DDDateField" else None,
        unit=None,
        options=options,
        parent_component_id=None,
        related_template_policy=related_policy,
    )


def oa_schema(process_code: str, components: tuple[FormComponent, ...]) -> FormSchema:
    modified_at = "2026-09-04T00:00:00Z"
    status = "PUBLISHED"
    form_uuid = f"uuid-{process_code}"
    return FormSchema(
        process_code=process_code,
        form_code=process_code,
        form_uuid=form_uuid,
        modified_at=modified_at,
        status=status,
        template_name=f"{process_code}申请",
        title=f"{process_code}申请",
        components=components,
        fingerprint=schema_fingerprint(
            process_code,
            process_code,
            form_uuid,
            modified_at,
            status,
            components,
        ),
    )


def oa_schemas(travel_type: FormOption | None = None) -> tuple[FormSchema, FormSchema, FormOption]:
    company = FormOption(value="北京", label="北京公司", key="company-beijing")
    budget = FormOption(value="DEMO-001 项目", label="DEMO-001 项目", key="budget-DEMO-001")
    travel_type = travel_type or FormOption(
        value="市外项目出差（短期）",
        label="市外项目出差（短期）",
        key="short-project",
    )
    reimbursement = oa_schema(
        REIMBURSEMENT_PROCESS_CODE,
        (
            oa_component("company-id", "DDSelectField", "所属公司", options=(company,)),
            oa_component("budget-id", "DDSelectField", "预算代码", options=(budget,)),
            oa_component(
                "travel-type-id",
                "DDSelectField",
                "出差类别",
                options=(travel_type,),
            ),
            oa_component("start-id", "DDDateField", "开始时间"),
            oa_component("end-id", "DDDateField", "结束时间"),
            oa_component("duration-id", "NumberField", "时长（天）"),
            oa_component("description-id", "TextareaField", "明细说明"),
            oa_component("amount-id", "NumberField", "报销金额"),
            oa_component(
                "related-id",
                "RelateField",
                "关联审批单",
                related_policy=RelatedTemplatePolicy(
                    mode="RESTRICTED",
                    process_codes=(TRAVEL_PROCESS_CODE,),
                ),
            ),
            oa_component("attachment-id", "DDAttachment", "附件"),
        ),
    )
    travel = oa_schema(
        TRAVEL_PROCESS_CODE,
        (
            oa_component("travel-start-id", "DDDateField", "开始日期"),
            oa_component("travel-end-id", "DDDateField", "结束日期"),
            oa_component("travel-company-id", "TextField", "所属公司"),
            oa_component("travel-budget-id", "TextField", "预算代码"),
        ),
    )
    return reimbursement, travel, travel_type


class LocalWorkflowBoundary:
    def __init__(
        self,
        reimbursement: FormSchema,
        travel: FormSchema,
        *,
        membership_pages: tuple[tuple[str, ...], ...] | None = None,
        advance_validation_clock=None,
    ) -> None:
        self.schemas = {
            reimbursement.process_code: reimbursement,
            travel.process_code: travel,
        }
        self.created_command: CreateProcessInstanceCommand | None = None
        self.create_calls = 0
        self.query_calls = 0
        self.travel_detail_calls = 0
        self.membership_pages = membership_pages or ((TRAVEL_INSTANCE_ID,),)
        self.advance_validation_clock = advance_validation_clock

    async def get_form_schema(self, process_code: str) -> FormSchema:
        if self.advance_validation_clock is not None:
            self.advance_validation_clock(timedelta(seconds=2))
        return self.schemas[process_code]

    async def list_process_instance_ids(
        self,
        *,
        process_code: str,
        next_token: int,
        **_kwargs,
    ):
        assert process_code == TRAVEL_PROCESS_CODE
        self.query_calls += 1
        if self.advance_validation_clock is not None:
            self.advance_validation_clock(timedelta(seconds=2))
        instance_ids = self.membership_pages[next_token]
        following = next_token + 1
        return WorkflowInstanceIdPage(
            instance_ids,
            following if following < len(self.membership_pages) else None,
        )

    async def create_process_instance(
        self,
        command: CreateProcessInstanceCommand,
    ) -> CreatedProcessInstance:
        self.create_calls += 1
        assert self.created_command is None
        self.created_command = command
        return CreatedProcessInstance(OA_INSTANCE_ID)

    async def get_process_instance_summary(self, instance_id: str) -> WorkflowApprovalSummary:
        instance = await self.get_process_instance(instance_id)
        return WorkflowApprovalSummary(
            instance_id=instance.instance_id,
            title=instance.title,
            business_id=instance.business_id,
            originator_user_id=instance.originator_user_id,
            status=instance.status,
            result=instance.result,
            created_at=instance.created_at,
            summary_fields=approval_summary_fields([
                {"name": field.name, "value": field.value, "componentType": field.component_type}
                for field in instance.form_values
            ]),
        )

    async def get_process_instance(self, instance_id: str) -> WorkflowProcessInstance:
        if instance_id in {TRAVEL_INSTANCE_ID, TRAVEL_INSTANCE_ID_2}:
            self.travel_detail_calls += 1
            if self.advance_validation_clock is not None:
                self.advance_validation_clock(timedelta(seconds=2))
            itinerary = next(
                (
                    component
                    for component in self.schemas[TRAVEL_PROCESS_CODE].components
                    if component.component_type in {"TableField", "DDTableField"}
                ),
                None,
            )
            form_values = (
                (
                    WorkflowFormValue(
                        component_id=itinerary.component_id,
                        name="行程",
                        component_type=itinerary.component_type,
                        value=json.dumps(
                            [
                                {
                                    "rowValue": [
                                        {
                                            "bizAlias": "startTime",
                                            "key": "DDDateField-start",
                                            "value": "2026-09-01 上午",
                                        },
                                        {
                                            "bizAlias": "endTime",
                                            "key": "DDDateField-end",
                                            "value": "2026-09-03 下午",
                                        },
                                    ]
                                }
                            ]
                        ),
                        ext_value=None,
                        biz_alias="itinerary",
                    ),
                )
                if itinerary is not None
                else (
                    WorkflowFormValue(
                        component_id="travel-start-id",
                        name="开始日期",
                        component_type="DDDateField",
                        value="2026-09-01",
                        ext_value=None,
                        biz_alias="alias-travel-start-id",
                    ),
                    WorkflowFormValue(
                        component_id="travel-end-id",
                        name="结束日期",
                        component_type="DDDateField",
                        value="2026-09-03",
                        ext_value=None,
                        biz_alias="alias-travel-end-id",
                    ),
                )
            )
            return WorkflowProcessInstance(
                instance_id=instance_id,
                title="境内出差申请",
                business_id=f"TRAVEL-{instance_id}",
                originator_user_id="mock-user",
                originator_department_id="100",
                status="COMPLETED",
                result="agree",
                created_at="2026-08-20T01:02:03Z",
                finished_at="2026-08-20T02:02:03Z",
                form_values=(
                    *form_values,
                    WorkflowFormValue(
                        "travel-company-id", "所属公司", "TextField", "北京", None, None
                    ),
                    WorkflowFormValue(
                        "travel-budget-id", "预算代码", "TextField", "DEMO-001 项目", None, None
                    ),
                ),
            )
        assert instance_id == OA_INSTANCE_ID
        assert self.created_command is not None
        command = self.created_command
        return WorkflowProcessInstance(
            instance_id=OA_INSTANCE_ID,
            title="差旅费报销申请",
            business_id=OA_BUSINESS_ID,
            originator_user_id=command.originator_user_id,
            originator_department_id=str(command.department_id),
            status="RUNNING",
            result=None,
            created_at="2026-09-04T08:00:01Z",
            finished_at=None,
            form_values=tuple(
                WorkflowFormValue(
                    component_id=value.component_id,
                    name=value.name,
                    component_type=value.component_type,
                    value=value.value,
                    ext_value=None,
                    biz_alias=value.biz_alias,
                )
                for value in command.form_values
            ),
        )


@dataclass(frozen=True, slots=True)
class LocalPreparedUpload:
    file: ApprovalFile


class LocalStorageBoundary:
    def __init__(
        self,
        *,
        auto_rename_first: bool = False,
        reject_put_at: int | None = None,
        rejected_commits: int = 0,
        unknown_commit_at: int | None = None,
    ) -> None:
        self.put_files: list[ApprovalFile] = []
        self.committed: list[ApprovalAttachment] = []
        self.auto_rename_first = auto_rename_first
        self.reject_put_at = reject_put_at
        self.rejected_commits = rejected_commits
        self.unknown_commit_at = unknown_commit_at
        self.commit_calls = 0
        self.probed: list[ApprovalAttachment] = []
        self.recycled: list[ApprovalAttachment] = []

    async def get_approval_space(self, user_id: str) -> ApprovalSpace:
        assert user_id == "mock-user"
        return ApprovalSpace("space-integration")

    async def prepare_upload(
        self,
        *,
        space: ApprovalSpace,
        union_id: str,
        file: ApprovalFile,
    ) -> LocalPreparedUpload:
        assert space.space_id == "space-integration"
        assert union_id == "mock-union-id:mock-user"
        return LocalPreparedUpload(file)

    async def put_prepared_upload(self, *, prepared: LocalPreparedUpload, before_request) -> None:
        await before_request()
        self.put_files.append(prepared.file)
        if len(self.put_files) == self.reject_put_at:
            raise DingTalkStorageUploadError(http_status=503)

    async def commit_prepared_upload(
        self,
        *,
        prepared: LocalPreparedUpload,
    ) -> ApprovalAttachment:
        assert prepared.file is self.put_files[-1]
        self.commit_calls += 1
        if self.commit_calls == self.unknown_commit_at:
            raise DingTalkStorageCommitOutcomeUnknown(http_status=None)
        if self.rejected_commits:
            self.rejected_commits -= 1
            raise ApiError(
                "DINGTALK_STORAGE_COMMIT_REJECTED",
                "commit was definitively rejected",
                400,
            )
        committed_name = prepared.file.file_name
        if self.auto_rename_first and not self.committed:
            stem, extension = committed_name.rsplit(".", 1)
            committed_name = f"{stem}(1).{extension}"
        attachment = ApprovalAttachment(
            space_id="space-integration",
            file_id=f"remote-file-{len(self.committed)}",
            file_name=committed_name,
            file_size=prepared.file.size,
            file_type=prepared.file.file_type,
        )
        self.committed.append(attachment)
        return attachment

    async def probe_attachment(
        self,
        *,
        union_id: str,
        expected: ApprovalAttachment,
    ) -> AttachmentProbe:
        assert union_id == "mock-union-id:mock-user"
        self.probed.append(expected)
        return AttachmentProbe.EXACT

    async def recycle_attachment(
        self,
        *,
        union_id: str,
        attachment: ApprovalAttachment,
    ) -> AttachmentRecycleOutcome:
        assert union_id == "mock-union-id:mock-user"
        self.recycled.append(attachment)
        return AttachmentRecycleOutcome.CLEANED


def make_draft_input(
    *, source_file_id: str | None = None, excluded_periods: list | None = None
) -> ReimbursementDraftInput:
    return ReimbursementDraftInput.model_validate(
        {
            "ocrDispositionVersion": 1,
            "companyValue": "北京",
            "budgetCodeValue": "DEMO-001 项目",
            "project": {"mode": "manual", "text": "DEMO-001 示例项目"},
            "trip": {
                "tripType": "short_term_project",
                "excludedPeriods": excluded_periods or [],
                "startDate": "2026-09-01",
                "startTime": "08:00",
                "endDate": "2026-09-03",
                "endTime": "18:00",
            },
            "items": [
                {
                    "category": "local_transport",
                    "date": "2026-09-01",
                    "displayDate": "9月1日",
                    "description": "机场到酒店",
                    "amount": "44.89",
                    "receiptCount": 1 if source_file_id else 2,
                    **({"sourceFileId": source_file_id} if source_file_id else {}),
                },
                {
                    "category": "rail_fare",
                    "date": "2026-09-03",
                    "displayDate": "9月3日",
                    "description": "北京南-合肥南",
                    "amount": "473.50",
                    "receiptCount": 1,
                },
            ],
            "dismissedOcrFileIds": [],
        }
    )


def persist_ready_draft(
    client,
    workflow: LocalWorkflowBoundary,
    travel_type: FormOption,
    *,
    travel_instance_ids: tuple[str, ...] = (TRAVEL_INSTANCE_ID,),
    source_type: FormOption | None = None,
    excluded_periods: list | None = None,
    subsidy_only: bool = False,
    with_materials: bool = True,
    actor: DraftActor = PERSONAL_ACTOR,
    mappings: dict[str, str] | None = None,
    query_window: TravelApprovalQueryWindow = APPROVAL_WINDOW,
):
    client.app.state.dingtalk_workflow = workflow
    settings = client.app.state.settings
    now = utc_now()
    with client.app.state.database_session_factory() as database:
        reimbursement_schema = workflow.schemas[REIMBURSEMENT_PROCESS_CODE]
        travel_schema = workflow.schemas[TRAVEL_PROCESS_CODE]
        itinerary = next(
            (
                component
                for component in travel_schema.components
                if component.component_type in {"TableField", "DDTableField"}
            ),
            None,
        )
        asyncio.run(
            confirm_template_catalog(
                database,
                workflow,
                reimbursement_process_code=REIMBURSEMENT_PROCESS_CODE,
                expected_config_version=None,
                reimbursement_schema_fingerprint=reimbursement_schema.fingerprint,
                reimbursement_mappings=MAPPINGS if mappings is None else mappings,
                travel_profiles=[
                    TravelProfileConfirmation(
                        profile_key="domestic",
                        display_name="境内出差",
                        process_code=TRAVEL_PROCESS_CODE,
                        schema_fingerprint=travel_schema.fingerprint,
                        mappings=(
                            {
                                "startDate": itinerary.component_id,
                                "endDate": itinerary.component_id,
                            }
                            if itinerary is not None
                            else {
                                "startDate": "travel-start-id",
                                "endDate": "travel-end-id",
                            }
                        ) | ({"travelType": "source-type"} if source_type else {}),
                        travel_type_option=travel_type,
                        travel_type_mappings=(
                            {source_type.value: travel_type} if source_type else None
                        ),
                    )
                ],
                administrator_user_id="mock-user",
            )
        )
        catalog = require_submission_ready_catalog(database)
        calculation = validate_and_calculate_input(
            database,
            catalog=catalog,
            draft_input=make_draft_input(excluded_periods=excluded_periods).model_copy(
                update={
                    "accounting_source_verified": True, **({"items": []} if subsidy_only else {}),
                }
            ),
            max_items=settings.expense_max_items,
        )
        draft = ReimbursementDraft(
            corp_id=actor.corp_id,
            owner_user_id=actor.user_id,
            operator_user_id=actor.operator_user_id,
            status=ReimbursementDraftStatus.REVIEW_READY.value,
            revision=4,
            department_id=actor.department_id,
            department_name=actor.department_name,
            template_process_code=REIMBURSEMENT_PROCESS_CODE,
            template_config_version=catalog.config_version,
            schema_fingerprint=reimbursement_schema.fingerprint,
            input_json=calculation.canonical_json,
            related_instance_ids_json=json.dumps(list(travel_instance_ids)),
            expires_at=now + timedelta(days=7),
        )
        database.add(draft)
        database.flush()
        database.add_all(
            [
                ReimbursementDraftRelatedApproval(
                    draft_id=draft.id,
                    corp_id=draft.corp_id,
                    owner_user_id=draft.owner_user_id,
                    sort_order=sort_order,
                    process_instance_id=instance_id,
                    travel_profile_key="domestic",
                    source_travel_type_value=source_type.value if source_type else None,
                    process_code=TRAVEL_PROCESS_CODE,
                    catalog_config_version=catalog.config_version,
                    travel_schema_fingerprint=travel_schema.fingerprint,
                    listed_from_ms=query_window.start_time_ms,
                    listed_to_ms=query_window.end_time_ms,
                    travel_start_date=date(2026, 9, 1),
                    travel_end_date=date(2026, 9, 3),
                    originator_department_id=actor.department_id,
                    title="境内出差申请",
                    business_id=f"TRAVEL-{instance_id}",
                    instance_created_at=now,
                    verified_at=now,
                )
                for sort_order, instance_id in enumerate(travel_instance_ids)
            ]
        )
        files: list[ReimbursementDraftFile] = []
        for sort_order, role, name, extension, media_type, content in (
            (3, "EXPENSE_SOURCE", "发票.pdf", "pdf", "application/pdf", pdf_bytes("Invoice")),
            (8, "ATTACHMENT_ONLY", "行程单.png", "png", "image/png", image_bytes()),
        ):
            if not with_materials or (subsidy_only and role == "EXPENSE_SOURCE"):
                continue
            reservation = client.app.state.reimbursement_staging.new_reservation(
                StagingArea.DRAFTS,
                draft.id,
                extension,
                reserved_bytes=len(content),
            )
            staged = client.app.state.reimbursement_staging.write_bytes(
                reservation,
                content,
                expected_size=len(content),
                expected_sha256=hashlib.sha256(content).hexdigest(),
            )
            files.append(
                ReimbursementDraftFile(
                    draft_id=draft.id,
                    sort_order=sort_order,
                    processing_role=role,
                    file_status=ReimbursementDraftFileStatus.ACTIVE.value,
                    storage_key=staged.storage_key,
                    part_storage_key=None,
                    reserved_bytes=staged.size_bytes,
                    reservation_expires_at=None,
                    original_name=name,
                    extension=extension,
                    media_type=media_type,
                    size_bytes=staged.size_bytes,
                    sha256=staged.sha256,
                    ocr_status=(
                        ReimbursementOcrStatus.COMPLETE.value
                        if role == ReimbursementDraftFileRole.EXPENSE_SOURCE.value
                        else ReimbursementOcrStatus.NOT_REQUESTED.value
                    ),
                    ocr_result_json=(
                        "{}" if role == ReimbursementDraftFileRole.EXPENSE_SOURCE.value else None
                    ),
                )
            )
        database.add_all(files)
        database.flush()
        linked_calculation = validate_and_calculate_input(
            database,
            catalog=catalog,
            draft_input=make_draft_input(
                source_file_id=files[0].id if files else None, excluded_periods=excluded_periods
            ).model_copy(update={
                "accounting_source_verified": True, **({"items": []} if subsidy_only else {}),
            }),
            max_items=settings.expense_max_items,
        )
        draft.input_json = linked_calculation.canonical_json
        database.commit()
        return draft.id, tuple(item.id for item in files)


def build_worker(
    client,
    workflow: LocalWorkflowBoundary,
    storage: LocalStorageBoundary | DingTalkStorageClient,
    *,
    clock=None,
    lease_seconds: int = 180,
):
    settings = client.app.state.settings
    worker_id = "phase6d-integration-worker"
    materializer = SnapshotSubmissionMaterializer(
        workflow=workflow,
        staging=client.app.state.reimbursement_staging,
        excel_template_path=settings.excel_template_path,
        file_worker_limits=settings.file_worker_limits,
        approval_url_factory=settings.dingtalk_approval_url,
    )
    state = DatabaseSubmissionState(
        corp_id=client.app.state.settings.dingtalk_corp_id,
        session_factory=client.app.state.database_session_factory,
        worker_id=worker_id,
        quota=client.app.state.reimbursement_quota,
        staging=client.app.state.reimbursement_staging,
        materializer=materializer,
        generated_reservation_seconds=300,
    )
    processor = OAReimbursementProcessor(
        state=state,
        materializer=materializer,
        workflow=workflow,
        storage=storage,
        lease_seconds=lease_seconds,
        clock=clock,
    )
    maintenance = LinkedLocalFileMaintenance(
        corp_id=client.app.state.settings.dingtalk_corp_id,
        session_factory=client.app.state.database_session_factory,
        staging=client.app.state.reimbursement_staging,
    )
    return DurableOAReimbursementWorker(
        worker_id=worker_id,
        state=state,
        processor=processor,
        maintenance=maintenance,
        lease_seconds=lease_seconds,
        poll_interval_seconds=0.01,
        clock=clock,
        diagnostics=client.app.state.request_diagnostics,
    )
