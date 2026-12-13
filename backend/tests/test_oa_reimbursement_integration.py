from __future__ import annotations

import asyncio
import hashlib
import io
import json
import threading
from dataclasses import dataclass, replace
from datetime import UTC, date, timedelta

import httpx
import pytest
from conftest import create_test_app, mock_login
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from pypdf import PdfReader
from sqlalchemy import delete, event, select, update
from test_dingtalk_storage import dentry_payload, no_sleep, upload_info_payload
from test_receipt_bundle import image_bytes, pdf_bytes
from test_reimbursement_submission_api import _persist_submission_for_mock_user

from app.api import reimbursement_submissions as submission_api
from app.core.errors import ApiError
from app.core.logging import JsonFormatter
from app.core.request_id import current_request_id
from app.domain.categories import CATEGORY_BY_ID, ExpenseCategory
from app.domain.subsidy import TripType
from app.integrations.dingtalk.approval_summary import approval_summary_fields
from app.integrations.dingtalk.client import DingTalkOpenAPIClient, DingTalkOpenAPIError
from app.integrations.dingtalk.storage import (
    ApprovalAttachment,
    ApprovalFile,
    ApprovalSpace,
    AttachmentProbe,
    AttachmentRecycleOutcome,
    DingTalkStorageClient,
    DingTalkStorageCommitOutcomeUnknown,
    DingTalkStorageCommitRejected,
    DingTalkStorageUploadError,
)
from app.integrations.dingtalk.workflow import (
    CreatedProcessInstance,
    CreateProcessInstanceCommand,
    DingTalkProcessInstanceCreateOutcomeUnknown,
    DingTalkProcessInstanceCreateRejected,
    DingTalkWorkflowClient,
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
from app.models.oa_template_profile import OaTemplateProfile
from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementDraftFileRole,
    ReimbursementDraftFileStatus,
    ReimbursementDraftRelatedApproval,
    ReimbursementDraftStatus,
    ReimbursementOcrStatus,
    ReimbursementSubmission,
    ReimbursementSubmissionStatus,
    ReimbursementUpload,
    ReimbursementUploadLocalStatus,
    ReimbursementUploadRole,
    ReimbursementUploadStatus,
    utc_now,
)
from app.models.session import UserSession
from app.models.setting import Setting
from app.schemas.reimbursements import ReimbursementDraftInput
from app.services import (
    oa_submission_materials,
    oa_submission_state,
    reimbursement_submission_uploads,
)
from app.services.application_settings import RATE_KEYS
from app.services.dingtalk import DepartmentIdentity, DingTalkIdentity
from app.services.excel_generator import EXCEL_TEMPLATE
from app.services.oa_reimbursement import (
    DurableOAReimbursementWorker,
    OAReimbursementProcessor,
)
from app.services.oa_reimbursement_payload import (
    ReimbursementSnapshot,
    build_snapshot,
    collect_snapshot_source,
    parse_snapshot,
    serialize_snapshot,
    snapshot_sha256,
)
from app.services.oa_submission_materials import SnapshotSubmissionMaterializer
from app.services.oa_submission_state import DatabaseSubmissionState
from app.services.oa_template_profiles import (
    TravelProfileConfirmation,
    confirm_template_catalog,
    load_fresh_submission_catalog,
    require_submission_ready_catalog,
)
from app.services.reimbursement_drafts import DraftActor, validate_and_calculate_input
from app.services.reimbursement_staging import StagingArea
from app.services.reimbursement_submission_cleanup import LinkedLocalFileMaintenance
from app.services.reimbursement_submissions import create_submission
from app.services.travel_approvals import TravelApprovalQueryWindow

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


def _component(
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


def _schema(process_code: str, components: tuple[FormComponent, ...]) -> FormSchema:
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


def _schemas(travel_type: FormOption | None = None) -> tuple[FormSchema, FormSchema, FormOption]:
    company = FormOption(value="北京", label="北京公司", key="company-beijing")
    budget = FormOption(value="DEMO-001 项目", label="DEMO-001 项目", key="budget-DEMO-001")
    travel_type = travel_type or FormOption(
        value="市外项目出差（短期）",
        label="市外项目出差（短期）",
        key="short-project",
    )
    reimbursement = _schema(
        REIMBURSEMENT_PROCESS_CODE,
        (
            _component("company-id", "DDSelectField", "所属公司", options=(company,)),
            _component("budget-id", "DDSelectField", "预算代码", options=(budget,)),
            _component(
                "travel-type-id",
                "DDSelectField",
                "出差类别",
                options=(travel_type,),
            ),
            _component("start-id", "DDDateField", "开始时间"),
            _component("end-id", "DDDateField", "结束时间"),
            _component("duration-id", "NumberField", "时长（天）"),
            _component("description-id", "TextareaField", "明细说明"),
            _component("amount-id", "NumberField", "报销金额"),
            _component(
                "related-id",
                "RelateField",
                "关联审批单",
                related_policy=RelatedTemplatePolicy(
                    mode="RESTRICTED",
                    process_codes=(TRAVEL_PROCESS_CODE,),
                ),
            ),
            _component("attachment-id", "DDAttachment", "附件"),
        ),
    )
    travel = _schema(
        TRAVEL_PROCESS_CODE,
        (
            _component("travel-start-id", "DDDateField", "开始日期"),
            _component("travel-end-id", "DDDateField", "结束日期"),
            _component("travel-company-id", "TextField", "所属公司"),
            _component("travel-budget-id", "TextField", "预算代码"),
        ),
    )
    return reimbursement, travel, travel_type


def _itinerary_schema() -> FormSchema:
    return _schema(
        TRAVEL_PROCESS_CODE,
        (
            _component("travel-itinerary-id", "TableField", "行程"),
            _component("travel-company-id", "TextField", "所属公司"),
            _component("travel-budget-id", "TextField", "预算代码"),
        ),
    )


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


def _draft_input(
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


def _persist_ready_draft(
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
            draft_input=_draft_input(excluded_periods=excluded_periods).model_copy(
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
            draft_input=_draft_input(
                source_file_id=files[0].id if files else None, excluded_periods=excluded_periods
            ).model_copy(update={
                "accounting_source_verified": True, **({"items": []} if subsidy_only else {}),
            }),
            max_items=settings.expense_max_items,
        )
        draft.input_json = linked_calculation.canonical_json
        database.commit()
        return draft.id, tuple(item.id for item in files)


def _worker(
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


@pytest.mark.parametrize(
    "mode", ["match", "mismatch", "long_business_id", "duplicate", "duplicate_reconcile"],
)
def test_reported_oa_instance_goes_to_strict_readback(
    enabled_manual_worker_client, mode,
):
    client = enabled_manual_worker_client
    reads = []
    creates = []

    def upstream(request):
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"accessToken": "synthetic-token"})
        assert request.method == "POST" and request.url.path.endswith("/processInstances")
        creates.append(request.url.path)
        if mode == "duplicate_reconcile":
            raise httpx.ReadTimeout("synthetic create timeout", request=request)
        return httpx.Response(403, json={
            "code": "Forbidden.AccessDenied.PermissionDenied", "instanceId": OA_INSTANCE_ID,
        })

    openapi = DingTalkOpenAPIClient(
        client.app.state.settings, transport=httpx.MockTransport(upstream),
    )
    remote_workflow = DingTalkWorkflowClient(openapi)

    class ReportedInstanceWorkflow(LocalWorkflowBoundary):
        async def create_process_instance(self, command):
            await super().create_process_instance(command)
            return await remote_workflow.create_process_instance(command)

        async def list_process_instance_ids(self, *, process_code, **kwargs):
            if process_code == REIMBURSEMENT_PROCESS_CODE:
                assert mode == "duplicate_reconcile"
                return WorkflowInstanceIdPage((OA_INSTANCE_ID,), None)
            return await super().list_process_instance_ids(process_code=process_code, **kwargs)

        async def get_process_instance(self, instance_id):
            instance = await super().get_process_instance(instance_id)
            if instance_id == OA_INSTANCE_ID:
                reads.append(instance_id)
                if mode == "mismatch":
                    return replace(instance, originator_department_id="999")
                if mode == "long_business_id":
                    return replace(instance, business_id="x" * 129)
            return instance

    reimbursement, travel, travel_type = _schemas()
    workflow = ReportedInstanceWorkflow(reimbursement, travel)
    storage = LocalStorageBoundary()
    csrf = str(mock_login(client)["csrfToken"])
    previous_id = None
    if mode.startswith("duplicate"):
        _, previous_id = _persist_submission_for_mock_user(client)
        with client.app.state.database_session_factory() as database:
            previous = database.get(ReimbursementSubmission, previous_id)
            previous.status = "MANUAL_REVIEW"
            previous.process_instance_id = OA_INSTANCE_ID
            database.commit()
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit", json={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "acacacac-acac-4cac-8cac-acacacacacac"},
    )
    assert submitted.status_code == 202, submitted.text
    submission_id = submitted.json()["data"]["submissionId"]
    tick = [utc_now()]
    worker = _worker(client, workflow, storage, clock=lambda: tick[0])

    async def process_once():
        try:
            assert await worker.run_once()
            if mode == "duplicate_reconcile":
                tick[0] += timedelta(seconds=30)
                assert await worker.run_once()
            assert not await worker.run_once()
        finally:
            await openapi.close()

    asyncio.run(process_once())
    status = client.get(f"/api/oa/reimbursements/submissions/{submission_id}").json()["data"]
    assert status["processInstanceId"] == (None if previous_id else OA_INSTANCE_ID)
    assert status["status"] == ("SUBMITTED" if mode == "match" else "MANUAL_REVIEW")
    if mode != "match":
        code = {
            "mismatch": "OA_READBACK_MISMATCH",
            "long_business_id": "OA_READBACK_BUSINESS_ID_INVALID",
            "duplicate": "OA_INSTANCE_ALREADY_BOUND",
            "duplicate_reconcile": "OA_INSTANCE_ALREADY_BOUND",
        }[mode]
        assert status["error"]["code"] == code
        assert status["error"]["requestId"].startswith("oa-")
        with client.app.state.database_session_factory() as database:
            rows = database.scalars(select(ReimbursementUpload).where(
                ReimbursementUpload.submission_id == submission_id,
            )).all()
            assert [row.upload_status for row in rows] == ["COMMITTED", "COMMITTED"]
            if previous_id:
                previous = database.get(ReimbursementSubmission, previous_id)
                assert previous.process_instance_id == OA_INSTANCE_ID
                assert previous.status == "MANUAL_REVIEW"
    assert reads == ([] if mode == "duplicate" else [OA_INSTANCE_ID])
    assert len(creates) == workflow.create_calls == 1
    assert storage.recycled == []


def test_queued_oa_completion_rechecks_lease_at_execution(
    enabled_manual_worker_client, monkeypatch,
):
    client = enabled_manual_worker_client
    reimbursement, travel, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit", json={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "acacacac-acac-4cac-8cac-acacacacacac"},
    )
    assert submitted.status_code == 202, submitted.text
    submission_id = submitted.json()["data"]["submissionId"]
    tick = utc_now()
    wall_clock = tick
    lease_seconds = 180
    worker = _worker(
        client, workflow, LocalStorageBoundary(), clock=lambda: tick, lease_seconds=lease_seconds,
    )
    complete = DatabaseSubmissionState.complete_submission

    def complete_after_queue_delay(state, lease, **kwargs):
        nonlocal wall_clock
        wall_clock = tick + timedelta(seconds=lease_seconds + 1)
        return complete(state, lease, **kwargs)

    monkeypatch.setattr(oa_submission_state, "utc_now", lambda: wall_clock)
    with monkeypatch.context() as delayed:
        delayed.setattr(DatabaseSubmissionState, "complete_submission", complete_after_queue_delay)
        assert asyncio.run(worker.run_once())

    with client.app.state.database_session_factory() as database:
        job = database.get(ReimbursementSubmission, submission_id)
        assert job.status == "VERIFYING"
        assert job.process_instance_id == OA_INSTANCE_ID
        uploads = database.scalars(select(ReimbursementUpload).where(
            ReimbursementUpload.submission_id == submission_id,
        )).all()
        assert [upload.upload_status for upload in uploads] == ["COMMITTED", "COMMITTED"]

    tick = wall_clock
    assert not asyncio.run(worker.run_once())
    with client.app.state.database_session_factory() as database:
        waiting = database.get(ReimbursementSubmission, submission_id)
        assert (waiting.status, waiting.resume_status) == ("FAILED_RETRYABLE", "VERIFYING")
        assert waiting.process_instance_id == OA_INSTANCE_ID
        assert waiting.next_attempt_at > tick
        tick = wall_clock = waiting.next_attempt_at
    assert asyncio.run(worker.run_once())
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementSubmission, submission_id).status == "SUBMITTED"
    assert workflow.create_calls == 1


@pytest.mark.parametrize("status,upstream_code,error_code,explanation", [
    (429, "Forbidden.AccessDenied.PermissionDenied", "DINGTALK_PERMISSION_MISSING", "权限不足"),
    (503, "Forbidden.AccessDenied.IpNotInWhiteList", "DINGTALK_IP_NOT_ALLOWED", "白名单"),
])
def test_orphan_cleanup_configuration_denial_stays_pending_without_a_retry(
    enabled_manual_worker_client, monkeypatch, caplog,
    status, upstream_code, error_code, explanation,
):
    client = enabled_manual_worker_client
    upstream_id = "ce" * 16
    calls = []
    attachments = []
    monkeypatch.setattr(caplog.handler, "formatter", JsonFormatter())

    def upstream(request):
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"accessToken": "synthetic-token"})
        calls.append(request.method)
        if calls == ["POST"]:
            attachment = attachments[0]
            return httpx.Response(200, json=dentry_payload(
                space_id=attachment.space_id, file_id=attachment.file_id,
                name=attachment.file_name, size=attachment.file_size,
                extension=attachment.file_type,
            ))
        if request.method == "DELETE":
            return httpx.Response(202, json={"taskId": "synthetic-task"})
        return httpx.Response(status, json={"code": upstream_code, "requestId": upstream_id})

    settings = client.app.state.settings
    openapi = DingTalkOpenAPIClient(settings, transport=httpx.MockTransport(upstream))
    remote_storage = DingTalkStorageClient(openapi, settings)

    class RejectCreateWorkflow(LocalWorkflowBoundary):
        async def create_process_instance(self, command):
            await super().create_process_instance(command)
            raise DingTalkProcessInstanceCreateRejected(
                http_status=400, upstream_code="invalidParameter",
            )

    class DeniedRecycleStorage(LocalStorageBoundary):
        async def recycle_attachment(self, *, union_id, attachment):
            attachments.append(attachment)
            return await remote_storage.recycle_attachment(union_id=union_id, attachment=attachment)

    reimbursement, travel, travel_type = _schemas()
    workflow = RejectCreateWorkflow(reimbursement, travel)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit", json={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd"},
    )
    assert submitted.status_code == 202, submitted.text
    submission_id = submitted.json()["data"]["submissionId"]
    tick = [utc_now()]
    worker = _worker(client, workflow, DeniedRecycleStorage(), clock=lambda: tick[0])

    async def process_once():
        try:
            assert await worker.run_once()
            tick[0] += timedelta(minutes=10)
            assert not await worker.run_once()
        finally:
            await remote_storage.close()
            await openapi.close()

    asyncio.run(process_once())
    result = client.get(f"/api/oa/reimbursements/submissions/{submission_id}").json()["data"]
    assert result["status"] == "MANUAL_REVIEW"
    assert result["error"]["code"] == error_code
    assert explanation in result["error"]["message"]
    assert "需要人工核对" in result["error"]["message"]
    assert result["error"]["requestId"].startswith("oa-")
    logged = [json.loads(line) for line in caplog.text.splitlines()
              if line.startswith("{") and upstream_code in line]
    assert any(entry["requestId"] == result["error"]["requestId"]
               and entry.get("upstreamRequestId") == upstream_id for entry in logged)
    assert calls == ["POST", "DELETE", "POST"]
    assert workflow.create_calls == 1
    with client.app.state.database_session_factory() as database:
        uploads = database.scalars(select(ReimbursementUpload).where(
            ReimbursementUpload.submission_id == submission_id,
        ).order_by(ReimbursementUpload.sort_order)).all()
        assert uploads[0].upload_status == ReimbursementUploadStatus.CLEANUP_PENDING
        assert uploads[1].upload_status == ReimbursementUploadStatus.COMMITTED


@pytest.mark.parametrize(("boundary", "outcome"), [
    ("list", "early_quota"), ("list", "quota"), ("detail", "quota"),
    ("list", "permission"), ("detail", "ip"),
    ("list", "timeout"), ("detail", "timeout"), ("token", "timeout"),
    ("list", "invalid_token"), ("detail", "pacing"), ("list", "early_timeout"),
])
def test_oa_reconciliation_http_attempts_respect_deadline_and_report_cause(
    enabled_manual_worker_client, monkeypatch, caplog, boundary, outcome,
) -> None:
    tick = []
    attempts = []
    upstream_request_id = "a5" * 16
    quota_code = "Forbidden.AccessDenied.ApiCountLimitForOrg"
    configuration_failures = {
        "permission": (
            429, "Forbidden.AccessDenied.PermissionDenied",
            "DINGTALK_PERMISSION_MISSING", "钉钉应用权限不足",
        ),
        "ip": (
            503, "Forbidden.AccessDenied.IpNotInWhiteList",
            "DINGTALK_IP_NOT_ALLOWED", "服务器出口 IP 不在钉钉应用白名单",
        ),
    }

    def upstream(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            operation = "token"
        elif request.url.path.endswith("/instanceIds/query"):
            operation = "list"
        else:
            assert request.url.path.endswith("/processInstances")
            operation = "detail"
        attempts.append((operation, tick[0], current_request_id()))
        if operation == boundary:
            if outcome in configuration_failures:
                status, upstream_code, _, _ = configuration_failures[outcome]
                return httpx.Response(status, json={
                    "code": upstream_code, "requestId": upstream_request_id,
                })
            if outcome not in {"early_quota", "early_timeout"}:
                tick[0] = deadline
            if outcome in {"early_quota", "quota"}:
                return httpx.Response(403, json={
                    "code": quota_code, "requestId": upstream_request_id,
                })
            if outcome == "invalid_token":
                return httpx.Response(401, json={"code": "InvalidAuthentication"})
            if outcome != "early_timeout" or sum(p[0] == operation for p in attempts) == 1:
                raise httpx.ReadTimeout("synthetic reconciliation timeout")
        if operation == "token":
            return httpx.Response(200, json={"accessToken": "synthetic-token"})
        assert operation == "list"
        return httpx.Response(200, json={"success": True, "result": {
            "list": [OA_INSTANCE_ID] if boundary == "detail" else [],
        }})

    class ReconciliationWorkflow(LocalWorkflowBoundary):

        async def create_process_instance(self, command):
            await super().create_process_instance(command)
            raise DingTalkProcessInstanceCreateOutcomeUnknown(http_status=None, upstream_code=None)

        async def list_process_instance_ids(self, *, process_code, **kwargs):
            if process_code == REIMBURSEMENT_PROCESS_CODE:
                return await remote_workflow.list_process_instance_ids(
                    process_code=process_code, **kwargs,
                )
            return await super().list_process_instance_ids(process_code=process_code, **kwargs)

        async def get_process_instance(self, instance_id):
            if instance_id == OA_INSTANCE_ID:
                return await remote_workflow.get_process_instance(instance_id)
            return await super().get_process_instance(instance_id)

    client = enabled_manual_worker_client
    monkeypatch.setattr(caplog.handler, "formatter", JsonFormatter())
    remote_client = DingTalkOpenAPIClient(
        client.app.state.settings, transport=httpx.MockTransport(upstream),
    )
    remote_workflow = DingTalkWorkflowClient(remote_client)
    if outcome == "pacing":
        async def wait_until_deadline():
            tick[0] = deadline

        monkeypatch.setattr(
            remote_client._workflow_instance_read_pacer, "wait", wait_until_deadline,
        )

    headers = {"X-CSRF-Token": str(mock_login(client)["csrfToken"])}
    reimbursement, travel, travel_type = _schemas()
    workflow = ReconciliationWorkflow(reimbursement, travel)
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={**headers, "Idempotency-Key": "a5a5a5a5-a5a5-45a5-85a5-a5a5a5a5a5a5"},
    )
    assert submitted.status_code == 202, submitted.text
    submission_id = submitted.json()["data"]["submissionId"]
    status_path = f"/api/oa/reimbursements/submissions/{submission_id}"
    tick.append(utc_now())
    worker = _worker(client, workflow, LocalStorageBoundary(), clock=lambda: tick[0])
    assert asyncio.run(worker.run_once())
    uncertain = client.get(status_path).json()["data"]
    assert uncertain["status"] == "RECONCILING"
    request_id = uncertain["error"]["requestId"]
    assert request_id.startswith("oa-")
    with client.app.state.database_session_factory() as database:
        deadline = database.get(ReimbursementSubmission, submission_id).reconciliation_deadline_at

    async def read_before_deadline():
        try:
            return await worker.run_once()
        finally:
            await remote_client.close()

    tick[0] = deadline - timedelta(seconds=1)
    assert asyncio.run(read_before_deadline())
    if outcome in {"early_quota", "early_timeout"}:
        waiting = client.get(status_path).json()["data"]
        assert waiting["status"] == "RECONCILING"
        if outcome == "early_quota":
            assert waiting["error"]["code"] == "DINGTALK_API_QUOTA_EXCEEDED"
            assert "额度恢复后系统将继续核对" in waiting["error"]["message"]
        else:
            assert [attempt[0] for attempt in attempts] == ["token", "list", "list"]
        assert waiting["error"]["requestId"] == request_id
        assert not asyncio.run(worker.run_once())
        tick[0] = deadline
        assert asyncio.run(worker.run_once())

    manual = client.get(status_path).json()["data"]
    assert manual["status"] == "MANUAL_REVIEW"
    assert manual["processInstanceId"] is None
    if outcome in {"early_quota", "quota"}:
        assert manual["error"]["code"] == "DINGTALK_API_QUOTA_EXCEEDED"
        assert "钉钉企业 API 调用额度已用尽" in manual["error"]["message"]
        assert "请联系管理员核对审批结果" in manual["error"]["message"]
        logged = [json.loads(line) for line in caplog.text.splitlines()
                  if line.startswith("{") and quota_code in line]
        assert any(entry["requestId"] == request_id and entry.get("upstreamRequestId")
                   == upstream_request_id for entry in logged)
    if outcome in configuration_failures:
        _, upstream_code, expected_code, expected_message = configuration_failures[outcome]
        assert manual["error"]["code"] == expected_code
        assert expected_message in manual["error"]["message"]
        assert "请联系管理员检查应用配置并核对审批结果" in manual["error"]["message"]
        assert [attempt[0] for attempt in attempts] == (
            ["token", "list"] if boundary == "list" else ["token", "list", "detail"]
        )
        logged = [json.loads(line) for line in caplog.text.splitlines()
                  if line.startswith("{") and upstream_code in line]
        assert any(entry["requestId"] == request_id and entry.get("upstreamRequestId")
                   == upstream_request_id for entry in logged)
    assert manual["error"]["requestId"] == request_id
    rejected = client.post(f"{status_path}/recheck", headers=headers)
    assert rejected.status_code == 409
    assert rejected.json()["error"]["code"] == "OA_RECHECK_NOT_ALLOWED"
    assert not asyncio.run(worker.run_once())
    assert workflow.create_calls == 1
    assert attempts
    assert all(at < deadline and diagnostic == request_id for _, at, diagnostic in attempts)
    if outcome == "pacing":
        assert [attempt[0] for attempt in attempts] == ["token", "list"]


@pytest.mark.parametrize(
    "mode",
    ["personal", "delegated", "upload_retry", "response_lost", "create_rejected",
     "missing_fields", "login_ended", "same_name_departments", "map_existing_personal",
     "map_existing_delegated", "renamed_operator_department", "no_eligible_department"],
)
def test_submit_freezes_the_beneficiary_and_the_actual_oa_initiator(
    enabled_manual_worker_client, monkeypatch, mode,
):
    client = enabled_manual_worker_client
    is_delegate = mode not in {"personal", "map_existing_personal"}
    add_mappings_later = mode in {"map_existing_personal", "map_existing_delegated"}
    same_name_departments = mode in {
        "same_name_departments", "renamed_operator_department", "no_eligible_department",
    }
    actor = (
        DraftActor("corp-fixed", "beneficiary", "200", "费用部门", operator_user_id="mock-user")
        if is_delegate else PERSONAL_ACTOR
    )
    employee_name = "被代报员工" if is_delegate else client.app.state.settings.auth_mock_user_name
    if is_delegate or add_mappings_later:
        client.app.state.settings.admin_user_ids = "mock-user"
    second_department_name = "测试部门" if same_name_departments else "第二部门"
    if is_delegate:
        client.app.state.settings.auth_mock_departments = (
            f"100:测试部门,101:{second_department_name}"
        )

    async def employee_identity(user_id, *, fresh=False):
        if user_id == "mock-user":
            assert fresh
            departments = (
                DepartmentIdentity("100", "测试部门"),
                DepartmentIdentity("101", second_department_name),
            )
            if mode in {"renamed_operator_department", "no_eligible_department"}:
                departments = (
                    DepartmentIdentity("100", " 其他旧组织 "),
                    DepartmentIdentity("invalid", "新组织"),
                    DepartmentIdentity(
                        "101", "新组织" if mode == "renamed_operator_department" else " ",
                    ),
                )
            elif same_name_departments:
                departments = departments[::-1]
            elif mode == "delegated":
                departments = (DepartmentIdentity("99", "其他合成部门"), *departments)
            return DingTalkIdentity(
                user_id, "mock-union-id:mock-user", "实际经办人", departments,
            )
        assert user_id == actor.user_id
        return DingTalkIdentity(
            user_id, "beneficiary-union", employee_name,
            (DepartmentIdentity(actor.department_id, actor.department_name),),
        )

    monkeypatch.setattr(
        client.app.state.dingtalk_service, "get_employee_identity", employee_identity,
    )
    login = mock_login(client)
    headers = {
        "X-CSRF-Token": login["csrfToken"],
        "Idempotency-Key": "1b58c349-b856-46df-a488-bf7e5a45658d",
    }
    if is_delegate:
        assert login["selectedDepartment"] == (
            {"id": "100", "name": "测试部门"} if same_name_departments else None
        )
        policy_path = "/api/admin/reimbursement-delegation"
        policy = client.get(policy_path).json()["data"]
        configured = client.put(
            policy_path, headers=headers,
            json={"expectedRevision": policy["revision"], "employeeUserIds": ["mock-user"],
                  "departmentIds": []},
        )
        assert configured.status_code == 200, configured.text
        context = client.post(
            "/api/me/reimbursement-context", headers=headers, json={"userId": actor.user_id}
        )
        assert context.status_code == 200, context.text
        headers["X-Reimbursement-Context"] = context.json()["data"]["reimbursementContext"]

    approval_created = utc_now().replace(tzinfo=UTC) - timedelta(days=1)
    approval_created_ms = int(approval_created.timestamp() * 1000)

    class InitiatorWorkflow(LocalWorkflowBoundary):
        end_login_on_schema_read = False

        async def get_form_schema(self, process_code):
            if self.end_login_on_schema_read:
                self.end_login_on_schema_read = False
                with client.app.state.database_session_factory() as database:
                    database.execute(
                        delete(UserSession).where(UserSession.dingtalk_user_id == "mock-user")
                    )
                    database.commit()
            return await super().get_form_schema(process_code)

        async def list_process_instance_ids(self, *, process_code, user_ids, **kwargs):
            if process_code == REIMBURSEMENT_PROCESS_CODE:
                assert user_ids == ("mock-user",)
                return WorkflowInstanceIdPage((OA_INSTANCE_ID,), None)
            assert user_ids == (actor.user_id,)
            if not kwargs["start_time"] <= approval_created_ms <= kwargs["end_time"]:
                return WorkflowInstanceIdPage((), None)
            return await super().list_process_instance_ids(process_code=process_code, **kwargs)

        async def create_process_instance(self, command):
            created = await super().create_process_instance(command)
            if mode == "response_lost":
                raise DingTalkProcessInstanceCreateOutcomeUnknown(
                    http_status=None, upstream_code=None
                )
            if mode == "create_rejected":
                raise DingTalkProcessInstanceCreateRejected(
                    http_status=400, upstream_code="invalidParameter"
                )
            return created

        async def get_process_instance(self, instance_id):
            instance = await super().get_process_instance(instance_id)
            if instance_id == TRAVEL_INSTANCE_ID:
                return replace(
                    instance, originator_user_id=actor.user_id,
                    originator_department_id=actor.department_id,
                    executed_cc_user_ids=("mock-user",) if is_delegate else (),
                    created_at=approval_created.isoformat(),
                    finished_at=(approval_created + timedelta(hours=12)).isoformat(),
                )
            return instance

    base_reimbursement, travel, travel_type = _schemas()
    reimbursement = base_reimbursement
    mappings = MAPPINGS
    if mode != "missing_fields":
        reimbursement = _schema(
            REIMBURSEMENT_PROCESS_CODE,
            (
                *reimbursement.components,
                replace(_component("employee-id", "TextField", "报销人"), required=False),
                replace(_component("department-id", "TextField", "报销部门"), required=False),
            ),
        )
        mappings = {
            **MAPPINGS, "reimbursementEmployee": "employee-id",
            "reimbursementDepartment": "department-id",
        }
    workflow = InitiatorWorkflow(
        base_reimbursement if add_mappings_later else reimbursement, travel
    )
    draft_id, original_ids = _persist_ready_draft(
        client, workflow, travel_type, actor=actor,
        mappings=MAPPINGS if add_mappings_later else mappings,
        query_window=TravelApprovalQueryWindow.latest(),
    )
    if add_mappings_later:
        workflow.schemas[REIMBURSEMENT_PROCESS_CODE] = reimbursement
        updated_catalog = client.put(
            "/api/admin/oa/templates/catalog", headers=headers,
            json={
                "expectedConfigVersion": 1,
                "reimbursement": {
                    "processCode": REIMBURSEMENT_PROCESS_CODE,
                    "schemaFingerprint": reimbursement.fingerprint,
                    "mappings": mappings,
                },
                "travelProfiles": [{
                    "profileKey": "domestic",
                    "displayName": "境内出差",
                    "processCode": TRAVEL_PROCESS_CODE,
                    "schemaFingerprint": travel.fingerprint,
                    "mappings": {"startDate": "travel-start-id", "endDate": "travel-end-id"},
                    "travelTypeOption": travel_type.as_dict(),
                }],
            },
        )
        assert updated_catalog.status_code == 200, updated_catalog.text
        assert updated_catalog.json()["data"]["configVersion"] == 2
        options = client.get("/api/oa/reimbursements/options", headers=headers)
        assert options.status_code == 200, options.text
        assert options.json()["data"]["templateConfigVersion"] == 1
        files = client.get(f"/api/reimbursements/drafts/{draft_id}/files", headers=headers)
        assert files.status_code == 200, files.text
        assert files.json()["data"]["revision"] == 4
        assert {file["id"] for file in files.json()["data"]["items"]} == set(original_ids)
    workflow.end_login_on_schema_read = mode == "login_ended"
    if mode == "delegated":
        editable_bundle = client.post(
            f"/api/reimbursements/drafts/{draft_id}/attachment-preview/bundle",
            json={"expectedRevision": 4}, headers=headers,
        )
        assert editable_bundle.status_code == 200, editable_bundle.text
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4}, headers=headers,
    )
    preflight_errors = {
        "missing_fields": (409, "OA_DELEGATED_FIELDS_NOT_CONFIGURED"),
        "login_ended": (401, "UNAUTHORIZED"),
        "no_eligible_department": (409, "OA_INITIATOR_DEPARTMENT_UNAVAILABLE"),
    }
    if mode in preflight_errors:
        status, code = preflight_errors[mode]
        assert submitted.status_code == status, submitted.text
        assert submitted.json()["error"]["code"] == code
        with client.app.state.database_session_factory() as database:
            assert database.get(ReimbursementDraft, draft_id).locked_at is None
            assert database.scalars(select(ReimbursementSubmission)).all() == []
        return

    assert submitted.status_code == 202, submitted.text
    submission_id = submitted.json()["data"]["submissionId"]
    if mode == "delegated":
        async def unexpected_approval_query(**_kwargs):
            pytest.fail("Locked receipt bundle must use the frozen snapshot")

        with client.app.state.database_session_factory() as database:
            locked_revision = database.get(ReimbursementDraft, draft_id).revision
        with monkeypatch.context() as patch:
            patch.setattr(workflow, "list_process_instance_ids", unexpected_approval_query)
            locked_bundle = client.post(
                f"/api/reimbursements/drafts/{draft_id}/attachment-preview/bundle",
                json={"expectedRevision": locked_revision}, headers=headers,
            )
        assert locked_bundle.status_code == 200, locked_bundle.text
        for bundle in (editable_bundle, locked_bundle):
            pages = PdfReader(io.BytesIO(bundle.content)).pages
            assert len(pages) == 2 and pages[0].extract_text() == "Invoice"
    status_path = f"/api/oa/reimbursements/submissions/{submission_id}"
    storage = LocalStorageBoundary(reject_put_at=2 if mode == "upload_retry" else None)
    tick = [utc_now()]
    worker = _worker(client, workflow, storage, clock=lambda: tick[0])
    assert asyncio.run(worker.run_once())
    if mode == "upload_retry":
        retry_status = client.get(status_path, headers=headers).json()["data"]["status"]
        assert retry_status == "FAILED_RETRYABLE"
        assert len(storage.committed) == 1 and workflow.create_calls == 0
        tick[0] += timedelta(minutes=2)
        assert asyncio.run(worker.run_once())
        assert storage.probed == storage.committed[:1]
    if mode == "response_lost":
        assert client.get(status_path, headers=headers).json()["data"]["status"] == "RECONCILING"
        tick[0] += timedelta(seconds=5)
        assert asyncio.run(worker.run_once())
    polled = client.get(status_path, headers=headers)
    if mode == "create_rejected":
        assert polled.json()["data"]["status"] == "FAILED_FINAL", polled.text
        assert polled.json()["data"]["processInstanceId"] is None
        assert workflow.create_calls == 1
        assert storage.recycled == storage.committed
        assert len(storage.recycled) == 2
        return
    assert polled.json()["data"]["status"] == "SUBMITTED", polled.text
    assert workflow.create_calls == 1

    history = client.get("/api/reimbursements/submission-history")
    assert history.status_code == 200, history.text
    entry, = history.json()["data"]
    assert entry["id"] == draft_id
    assert entry.get("beneficiaryName") == (employee_name if is_delegate else None)
    draft_path = f"/api/reimbursements/drafts/{draft_id}"
    historical = client.get(f"{draft_path}?history=true")
    assert historical.status_code == 200, historical.text
    assert historical.json()["data"]["submittedDetails"]["employeeName"] == employee_name
    files = client.get(f"{draft_path}/files?history=true").json()["data"]["items"]
    assert {file["id"] for file in files} == set(original_ids)
    assert all(file["ocrResult"] is None for file in files)
    status = client.get(f"/api/oa/reimbursements/drafts/{draft_id}/submission?history=true")
    assert status.status_code == 200, status.text
    desktop = client.post(
        f"{draft_path}/excel-preview?history=true",
        headers={"X-CSRF-Token": login["csrfToken"]},
        json={"expectedRevision": historical.json()["data"]["revision"]},
    )
    assert desktop.status_code == 200, desktop.text
    ticket = client.post(
        f"{draft_path}/excel-preview-ticket?history=true",
        headers={"X-CSRF-Token": login["csrfToken"]},
        json={"expectedRevision": historical.json()["data"]["revision"]},
    )
    assert ticket.status_code == 200, ticket.text
    ticket_data = ticket.json()["data"]
    mobile = client.get(
        ticket_data["downloadUrl"],
        headers={"X-Reimbursement-Download-Token": ticket_data["downloadToken"]},
    )
    assert mobile.status_code == 200, mobile.text
    for download in (desktop, mobile):
        historical_workbook = load_workbook(io.BytesIO(download.content))
        try:
            assert (
                historical_workbook.active[EXCEL_TEMPLATE.employee_name_cell].value
                == employee_name
            )
        finally:
            historical_workbook.close()

    command = workflow.created_command
    assert command.originator_user_id == "mock-user"
    assert command.department_id == (101 if mode == "renamed_operator_department" else 100)
    values = {field.component_id: field.value for field in command.form_values}
    assert values["employee-id"] == employee_name
    assert values["department-id"] == actor.department_name
    assert values["company-id"] == "北京"
    assert values["budget-id"] == "DEMO-001 项目"
    assert json.loads(values["related-id"]) == [TRAVEL_INSTANCE_ID]
    assert json.loads(values["attachment-id"]) == [item.as_oa_value() for item in storage.committed]
    assert [item.file_type for item in storage.committed] == ["pdf", "xlsx"]
    pages = PdfReader(io.BytesIO(storage.put_files[0].content)).pages
    assert len(pages) == 2 and pages[0].extract_text() == "Invoice"
    workbook = load_workbook(io.BytesIO(storage.put_files[-1].content))
    try:
        assert workbook.active[EXCEL_TEMPLATE.employee_name_cell].value == employee_name
        assert workbook.active[EXCEL_TEMPLATE.department_cell].value == actor.department_name
    finally:
        workbook.close()
    with client.app.state.database_session_factory() as database:
        row = database.get(ReimbursementSubmission, submission_id)
        snapshot = parse_snapshot(row.form_snapshot_json, expected_sha256=row.snapshot_sha256)
        assert snapshot.identity.user_id == actor.user_id
        assert snapshot.identity.department_id == actor.department_id
        assert (snapshot.oa_initiator is not None) == is_delegate
        assert snapshot.approval_initiator.union_id == "mock-union-id:mock-user"


@pytest.mark.parametrize("with_materials", [False, True])
@pytest.mark.parametrize("retry_put", [False, True])
def test_subsidy_only_submission_manifest_readback_retry_and_cleanup(
    enabled_manual_worker_client, with_materials, retry_put,
):
    reimbursement, travel, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    storage = LocalStorageBoundary(reject_put_at=1 if retry_put else None)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, source_ids = _persist_ready_draft(
        client, workflow, travel_type, subsidy_only=True, with_materials=with_materials,
    )
    headers = {"X-CSRF-Token": csrf, "Idempotency-Key": "39393939-3939-4939-8939-393939393939"}
    reviewed = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": 4}, headers=headers,
    )
    assert reviewed.status_code == 200, reviewed.text
    assert reviewed.json()["data"]["totals"]["receiptCount"] == 0
    revision = reviewed.json()["data"]["revision"]
    preview = client.post(
        f"/api/reimbursements/drafts/{draft_id}/excel-preview",
        json={"expectedRevision": revision}, headers=headers,
    )
    assert preview.status_code == 200, preview.text
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": revision}, headers=headers,
    )
    assert submitted.status_code == 202, submitted.text
    submission_id = submitted.json()["data"]["submissionId"]
    tick = [utc_now()]
    worker = _worker(client, workflow, storage, clock=lambda: tick[0])
    assert asyncio.run(worker.run_once())
    if retry_put:
        status = client.get(f"/api/oa/reimbursements/submissions/{submission_id}").json()["data"]
        assert status["status"] == "FAILED_RETRYABLE"
        assert workflow.create_calls == 0
        tick[0] += timedelta(minutes=2)
        assert asyncio.run(worker.run_once())
    status = client.get(f"/api/oa/reimbursements/submissions/{submission_id}").json()["data"]
    assert status["status"] == "SUBMITTED", status
    assert workflow.create_calls == 1
    attachments = json.loads(workflow.created_command.form_values[-1].value)
    assert [item["fileType"] for item in attachments] == (
        ["pdf", "xlsx"] if with_materials else ["xlsx"]
    )
    if not with_materials:
        assert all(file.file_name.endswith(".xlsx") for file in storage.put_files)
    workbook = load_workbook(io.BytesIO(storage.put_files[-1].content))
    assert workbook.active["G4"].value == workbook.active["G55"].value == 300
    assert workbook.active["I55"].value == 0
    workbook.close()
    assert not asyncio.run(worker.run_once())
    restored = client.get(f"/api/reimbursements/drafts/{draft_id}")
    assert restored.status_code == 200, restored.text
    assert restored.json()["data"]["attachmentMode"] == (
        "bundle_and_excel" if with_materials else "excel_only"
    )
    files_response = client.get(f"/api/reimbursements/drafts/{draft_id}/files")
    assert files_response.status_code == 200, files_response.text
    assert [(file["id"], file["status"]) for file in files_response.json()["data"]["items"]] == [
        (file_id, "PURGED") for file_id in source_ids
    ]
    with client.app.state.database_session_factory() as database:
        submission = database.get(ReimbursementSubmission, submission_id)
        snapshot = json.loads(submission.form_snapshot_json)
        assert restored.json()["data"]["submittedDetails"] == {
            "employeeName": snapshot["identity"]["name"],
            "companyLabel": snapshot["selections"]["company"]["label"],
            "budgetLabel": snapshot["selections"]["budgetCode"]["label"],
            "travelTypeLabel": snapshot["selections"]["travelType"]["label"],
        }
        assert snapshot["snapshotVersion"] == 13
        assert snapshot["documentNaming"]["sequence"] == 1
        assert snapshot["excel"]["fileName"].startswith("差旅费报销单-开发测试用户-")
        assert snapshot["attachmentMode"] == (
            "bundle_and_excel" if with_materials else "excel_only"
        )
        uploads = database.scalars(select(ReimbursementUpload).where(
            ReimbursementUpload.submission_id == submission_id,
        ).order_by(ReimbursementUpload.sort_order)).all()
        assert [(row.role, row.sort_order) for row in uploads] == (
            [("GENERATED_PDF", 0), ("GENERATED_EXCEL", 1)]
            if with_materials else [("GENERATED_EXCEL", 0)]
        )
        assert all(
            row.upload_status == "LINKED" and row.local_status == "DELETED" for row in uploads
        )
        assert all(
            database.get(ReimbursementDraftFile, file_id).file_status == "PURGED"
            for file_id in source_ids
        )
    repeated = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 999}, headers=headers,
    )
    assert repeated.json()["data"]["submissionId"] == submission_id
    assert workflow.create_calls == 1


@pytest.mark.parametrize("invalid", [
    "no_subsidy", "incomplete_expense", "pending_material",
    "unassigned_material", "unconfirmed_purpose",
])
def test_subsidy_does_not_bypass_invalid_content_or_lock_rejected_drafts(
    enabled_manual_worker_client, invalid,
):
    reimbursement, travel, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    client = enabled_manual_worker_client
    headers = {
        "X-CSRF-Token": str(mock_login(client)["csrfToken"]),
        "Idempotency-Key": "59595959-5959-4959-8959-595959595959",
    }
    draft_id, source_ids = _persist_ready_draft(
        client, workflow, travel_type, subsidy_only=True,
        with_materials=invalid in {
            "pending_material", "unassigned_material", "unconfirmed_purpose",
        },
    )
    current = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    value = current["input"]
    if invalid == "no_subsidy":
        value.update(trip=None, trips=[])
    elif invalid == "incomplete_expense":
        value["items"] = [{
            **_draft_input().model_dump(mode="json", by_alias=True)["items"][0],
            "amount": None,
        }]
    else:
        with client.app.state.database_session_factory() as database:
            file = database.get(ReimbursementDraftFile, source_ids[0])
            if invalid == "unconfirmed_purpose":
                file.ocr_result_json = json.dumps({"_materialClassification": {
                    "status": "needs_confirmation", "kind": "unknown",
                }})
            else:
                file.processing_role = "EXPENSE_SOURCE"
                file.ocr_status = (
                    "COMPLETE" if invalid == "unassigned_material" else "NOT_REQUESTED"
                )
            database.commit()
    saved = client.put(
        f"/api/reimbursements/drafts/{draft_id}",
        json={"expectedRevision": current["revision"], "input": value}, headers=headers,
    )
    assert saved.status_code == 200, saved.text
    revision = saved.json()["data"]["revision"]
    rejected_paths = [
        f"/api/reimbursements/drafts/{draft_id}/review",
        f"/api/oa/reimbursements/{draft_id}/submit",
    ]
    rejected_paths.append(f"/api/reimbursements/drafts/{draft_id}/excel-preview")
    for path in rejected_paths:
        rejected = client.post(path, json={"expectedRevision": revision}, headers=headers)
        assert rejected.status_code == 409, rejected.headers.get("content-type")
    direct_preview = client.get(
        f"/api/reimbursements/drafts/{draft_id}/excel-preview",
        params={"expectedRevision": revision},
    )
    assert direct_preview.status_code == 409
    ticket = client.post(
        f"/api/reimbursements/drafts/{draft_id}/excel-preview-ticket",
        json={"expectedRevision": revision}, headers=headers,
    )
    assert ticket.status_code == 200
    native_preview = client.get(
        f"/api/reimbursements/drafts/{draft_id}/excel-preview/native",
        headers={"X-Reimbursement-Download-Token": ticket.json()["data"]["downloadToken"]},
    )
    assert native_preview.status_code == 409
    restored = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    assert restored["status"] == "DRAFT" and restored["lockedAt"] is None
    assert restored["revision"] == revision
    with client.app.state.database_session_factory() as database:
        assert database.scalar(select(ReimbursementSubmission).where(
            ReimbursementSubmission.draft_id == draft_id,
        )) is None
    assert workflow.create_calls == 0


def test_subsidy_only_unknown_commit_retains_excel_and_never_recreates_oa(
    enabled_manual_worker_client,
):
    reimbursement, travel, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    storage = LocalStorageBoundary(unknown_commit_at=1)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(
        client, workflow, travel_type, subsidy_only=True, with_materials=False,
    )
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit", json={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "49494949-4949-4949-8949-494949494949"},
    )
    assert submitted.status_code == 202, submitted.text
    assert asyncio.run(_worker(client, workflow, storage).run_once())
    submission_id = submitted.json()["data"]["submissionId"]
    status = client.get(f"/api/oa/reimbursements/submissions/{submission_id}").json()["data"]
    assert status["status"] == "MANUAL_REVIEW"
    diagnostics = client.app.state.request_diagnostics.search(
        client.app.state.settings.dingtalk_corp_id, "integration-admin",
        status["error"]["requestId"], None,
    )
    assert any(
        event.get("phase") == "MANUAL_REVIEW" and event.get("errorCode") == status["error"]["code"]
        for event in diagnostics["events"]
    )
    assert workflow.create_calls == 0
    assert storage.commit_calls == 1
    with client.app.state.database_session_factory() as database:
        uploads = database.scalars(select(ReimbursementUpload).where(
            ReimbursementUpload.submission_id == submission_id,
        )).all()
        assert len(uploads) == 1
        assert uploads[0].role == "GENERATED_EXCEL"
        assert uploads[0].local_status == "READY"
    assert not asyncio.run(_worker(client, workflow, storage).run_once())
    assert storage.commit_calls == 1


def test_disabled_worker_rejects_new_submission_without_locking_draft(
    client_factory, monkeypatch
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    client = client_factory(auth_mock_enabled=True, dingtalk_oa_worker_enabled=False)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _source_file_ids = _persist_ready_draft(client, workflow, travel_type)
    snapshot_calls = []
    original_collect = submission_api.collect_snapshot_source

    def collect_snapshot(*args, **kwargs):
        snapshot_calls.append(kwargs["draft_id"])
        return original_collect(*args, **kwargs)

    monkeypatch.setattr(submission_api, "collect_snapshot_source", collect_snapshot)
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "88888888-8888-4888-8888-888888888888",
        },
    )

    assert submitted.status_code == 503, submitted.text
    assert submitted.json()["error"]["code"] == "OA_SUBMISSION_DISABLED"
    assert snapshot_calls == []
    assert workflow.create_calls == 0
    with client.app.state.database_session_factory() as database:
        assert database.scalars(select(ReimbursementSubmission)).all() == []
        assert database.scalars(select(ReimbursementUpload)).all() == []
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft.status == ReimbursementDraftStatus.REVIEW_READY.value
        assert draft.revision == 4
        assert draft.locked_at is None
        edited_input = json.loads(draft.input_json)
        edited_input["items"][0]["description"] = "修改后的交通费用说明"

    edited = client.put(
        f"/api/reimbursements/drafts/{draft_id}",
        json={
            "expectedRevision": 4,
            "input": edited_input,
        },
        headers={"X-CSRF-Token": csrf},
    )
    assert edited.status_code == 200, edited.text
    assert edited.json()["data"]["revision"] == 5


def test_overlapping_absences_in_an_existing_draft_block_preview_review_and_submission(
    enabled_manual_worker_client,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    periods = [
        {
            "startDate": "2026-09-01", "startTime": "18:00",
            "endDate": "2026-09-03", "endTime": "09:00",
        },
        {
            "startDate": "2026-09-02", "startTime": "18:00",
            "endDate": "2026-09-03", "endTime": "09:00",
        },
    ]
    # Simulate a previously saved draft from the version that permitted overlaps.
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        raw = json.loads(draft.input_json)
        raw["trip"]["excludedPeriods"] = periods
        draft.input_json = json.dumps(raw, ensure_ascii=False)
        database.commit()
    restored = client.get(f"/api/reimbursements/drafts/{draft_id}")
    assert restored.status_code == 200
    assert restored.json()["data"]["input"]["trip"]["excludedPeriods"] == periods
    for path in (
        f"/api/reimbursements/drafts/{draft_id}/excel-preview",
        f"/api/reimbursements/drafts/{draft_id}/review",
        f"/api/oa/reimbursements/{draft_id}/submit",
    ):
        response = client.post(
            path,
            json={"expectedRevision": 4},
            headers={
                "X-CSRF-Token": csrf,
                "Idempotency-Key": "99999999-9999-4999-8999-999999999999",
            },
        )
        assert response.status_code == 422, response.text
        assert response.json()["error"]["code"] == "OVERLAPPING_EXCLUDED_PERIODS"
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft.locked_at is None
        assert draft.revision == 4
        assert database.scalar(select(ReimbursementSubmission.id)) is None
    assert workflow.create_calls == 0


def test_overlapping_approval_cannot_hide_a_reversed_trip_in_a_reviewed_draft(
    enabled_manual_worker_client,
) -> None:
    client = enabled_manual_worker_client
    headers = {
        "X-CSRF-Token": mock_login(client)["csrfToken"],
        "Idempotency-Key": "49105325-c784-44eb-9372-55d3c81325c0",
    }
    reimbursement, travel, travel_type = _schemas()
    ids = (TRAVEL_INSTANCE_ID, TRAVEL_INSTANCE_ID_2)
    workflow = LocalWorkflowBoundary(reimbursement, travel, membership_pages=(ids,))
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type, travel_instance_ids=ids)
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        second = database.scalar(select(ReimbursementDraftRelatedApproval).where(
            ReimbursementDraftRelatedApproval.process_instance_id == ids[1]
        ))
        second.travel_start_date = second.travel_end_date = date(2026, 9, 2)
        raw = json.loads(draft.input_json)
        trip = raw.pop("trip")
        raw["trips"] = [
            dict(trip, relatedApprovalId=ids[0]),
            dict(trip, relatedApprovalId=ids[1], startDate="2026-09-02", endDate="2026-09-02",
                 startTime="18:00", endTime="09:00"),
        ]
        draft.input_json = json.dumps(raw)
        database.commit()

    base = f"/api/reimbursements/drafts/{draft_id}"
    assert client.get(base).json()["data"]["input"]["trips"][1]["startTime"] == "18:00"
    for trips in (raw["trips"], raw["trips"][::-1]):
        response = client.post(
            "/api/calculate/totals", headers=headers, json={"trips": trips, "items": []}
        )
        assert response.status_code == 422, response.text
        assert response.json()["error"]["code"] == "INVALID_DATE_RANGE"
    for url in (
        f"{base}/excel-preview", f"{base}/review", f"/api/oa/reimbursements/{draft_id}/submit",
    ):
        response = client.post(url, headers=headers, json={"expectedRevision": 4})
        assert response.status_code == 422, response.text
        assert response.json()["error"]["code"] == "INVALID_DATE_RANGE"
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementDraft, draft_id).revision == 4
        assert database.scalar(select(ReimbursementSubmission.id)) is None


def test_submit_detects_live_template_drift_before_locking_draft(
    enabled_manual_worker_client,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    workflow.schemas[REIMBURSEMENT_PROCESS_CODE] = replace(
        reimbursement_schema,
        fingerprint="f" * 64,
    )

    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "99999999-9999-4999-8999-999999999999",
        },
    )

    assert response.status_code == 409, response.text
    assert response.json()["error"]["code"] == "OA_TEMPLATE_CONFIRMATION_REQUIRED"
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft.status == ReimbursementDraftStatus.REVIEW_READY.value
        assert draft.locked_at is None
        with pytest.raises(ApiError) as caught:
            require_submission_ready_catalog(database)
        assert caught.value.code == "OA_TEMPLATE_CONFIRMATION_REQUIRED"


@pytest.mark.parametrize("target", [REIMBURSEMENT_PROCESS_CODE, TRAVEL_PROCESS_CODE])
@pytest.mark.parametrize("already_locked", [False, True])
def test_budget_republication_preserves_draft_preview_and_submission(
    enabled_manual_worker_client, target, already_locked,
) -> None:
    reimbursement, travel, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    client = enabled_manual_worker_client
    headers = {"X-CSRF-Token": str(mock_login(client)["csrfToken"])}
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)

    def submit():
        return client.post(
            f"/api/oa/reimbursements/{draft_id}/submit",
            json={"expectedRevision": 4},
            headers={**headers, "Idempotency-Key": "96969696-9696-4969-8969-969696969697"},
        )

    submitted = submit() if already_locked else None
    with client.app.state.database_session_factory() as database:
        original_input = database.get(ReimbursementDraft, draft_id).input_json
        original_file_count = (
            database.query(ReimbursementDraftFile).filter_by(draft_id=draft_id).count()
        )
        submission = database.scalar(select(ReimbursementSubmission))
        frozen = submission.form_snapshot_json if submission else None
    original = workflow.schemas[target]
    components = tuple(
        replace(component, options=(*component.options, FormOption("NEW-002", "NEW-002", None)))
        if component.component_id == "budget-id" else component
        for component in original.components
    )
    publication = f"{original.form_uuid}-new-publication"
    workflow.schemas[target] = replace(
        original, components=components, form_uuid=publication,
        fingerprint=schema_fingerprint(
            original.process_code, original.form_code, publication,
            original.modified_at, original.status, components,
        ),
    )
    if not already_locked:
        preview = client.post(
            f"/api/reimbursements/drafts/{draft_id}/excel-preview",
            json={"expectedRevision": 4}, headers=headers,
        )
        assert preview.status_code == 200, preview.text
        with client.app.state.database_session_factory() as database:
            draft = database.get(ReimbursementDraft, draft_id)
            assert draft.revision == 4
            assert draft.input_json == original_input
            assert (
                database.query(ReimbursementDraftFile).filter_by(draft_id=draft_id).count()
                == original_file_count
            )
            assert database.get(OaTemplateProfile, "reimbursement").config_version == 1
        submitted = submit()
    assert submitted.status_code == 202, submitted.text
    assert asyncio.run(_worker(client, workflow, LocalStorageBoundary()).run_once()) is True
    submission_id = submitted.json()["data"]["submissionId"]
    polled = client.get(f"/api/oa/reimbursements/submissions/{submission_id}")
    assert polled.json()["data"]["status"] == ReimbursementSubmissionStatus.SUBMITTED.value
    assert workflow.create_calls == 1
    if frozen is not None:
        with client.app.state.database_session_factory() as database:
            assert database.scalar(select(ReimbursementSubmission)).form_snapshot_json == frozen


@pytest.mark.parametrize(("component_id", "error"), [
    ("budget-id", "REIMBURSEMENT_BUDGET_OPTION_INVALID"),
    ("company-id", "REIMBURSEMENT_COMPANY_OPTION_INVALID"),
])
def test_removed_travel_option_allows_saving_expenses_before_reselecting_approvals(
    enabled_manual_worker_client, component_id, error,
) -> None:
    reimbursement, travel, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    client = enabled_manual_worker_client
    headers = {"X-CSRF-Token": str(mock_login(client)["csrfToken"])}
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    components = tuple(
        replace(component, options=(FormOption("NEW-002", "NEW-002", None),))
        if component.component_id == component_id else component
        for component in reimbursement.components
    )
    workflow.schemas[REIMBURSEMENT_PROCESS_CODE] = _schema(REIMBURSEMENT_PROCESS_CODE, components)
    path = f"/api/reimbursements/drafts/{draft_id}"
    original = client.get(path).json()["data"]["input"]
    files = client.get(path + "/files").json()["data"]["items"]
    preview = client.post(path + "/excel-preview", json={"expectedRevision": 4}, headers=headers)
    assert preview.status_code == 422, preview.text
    assert preview.json()["error"]["code"] == error
    assert client.get("/api/oa/reimbursements/options").status_code == 200
    with client.app.state.database_session_factory() as database:
        assert database.get(OaTemplateProfile, "reimbursement").compatibility_status == "COMPATIBLE"
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft.revision == 4
        assert draft.locked_at is None

    edited = dict(original, companyValue="NEW-002", budgetCodeValue="NEW-002", project=None)
    edited["items"][0]["description"] = "已核对车费"
    saved = client.put(path, json={"expectedRevision": 4, "input": edited}, headers=headers)
    assert saved.status_code == 200, saved.text
    persisted = client.get(path).json()["data"]
    assert persisted["revision"] == 5
    for key in ("companyValue", "budgetCodeValue", "project"):
        assert persisted["input"][key] == original[key]
    blocked = client.post(path + "/review", json={"expectedRevision": 5}, headers=headers)
    assert blocked.status_code == 422 and blocked.json()["error"]["code"] == error
    cleared = client.put(
        path + "/related-approvals", headers=headers,
        json={"expectedRevision": 5, "selections": []},
    )
    assert cleared.status_code == 200, cleared.text
    data = cleared.json()["data"]["input"]
    assert not data["companyValue"] and not data["budgetCodeValue"] and not data["project"]
    assert data["items"][0]["description"] == "已核对车费"
    assert client.get(path + "/files").json()["data"]["items"] == files


def test_travel_review_timeout_keeps_the_same_editable_revision(
    enabled_manual_worker_client, monkeypatch,
):
    client = enabled_manual_worker_client
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    reimbursement, travel, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    url = f"/api/reimbursements/drafts/{draft_id}/review"

    async def delayed_schema(_process_code):
        await asyncio.sleep(1)
        raise AssertionError("review did not respect its preflight deadline")

    with monkeypatch.context() as patch:
        patch.setattr(workflow, "get_form_schema", delayed_schema)
        patch.setattr("app.services.reimbursement_drafts.GENERAL_PREFLIGHT_TIMEOUT_SECONDS", 0)
        response = client.post(url, headers=headers, json={"expectedRevision": 4})
    assert response.status_code == 504, response.text
    assert response.json()["error"]["code"] == "DINGTALK_REQUEST_TIMEOUT"
    retried = client.post(url, headers=headers, json={"expectedRevision": 4})
    assert retried.status_code == 200, retried.text
    assert retried.json()["data"]["revision"] == 5


def test_submit_auto_syncs_budget_option_label_without_reconfirming_catalog(
    enabled_manual_worker_client,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    changed_components = tuple(
        replace(
            component,
            options=tuple(
                replace(option, label="DEMO-001 新项目名称") for option in component.options
            ),
        )
        if component.component_id == "budget-id"
        else component
        for component in reimbursement_schema.components
    )
    workflow.schemas[REIMBURSEMENT_PROCESS_CODE] = _schema(
        REIMBURSEMENT_PROCESS_CODE,
        changed_components,
    )

    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "96969696-9696-4969-8969-969696969696",
        },
    )

    assert response.status_code == 202, response.text
    with client.app.state.database_session_factory() as database:
        profile = database.get(OaTemplateProfile, "reimbursement")
        assert profile is not None
        assert profile.config_version == 1
        assert profile.schema_fingerprint != profile.confirmed_schema_fingerprint
        submission = database.scalar(select(ReimbursementSubmission))
        assert submission is not None
        snapshot = parse_snapshot(submission.form_snapshot_json)
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft is not None
        assert submission.schema_fingerprint == snapshot.template.schema_fingerprint
        assert submission.schema_fingerprint != draft.schema_fingerprint
        assert snapshot.selections.budget_code.label == "DEMO-001 新项目名称"
        assert snapshot.input.project.display_text == "DEMO-001 新项目名称"
    assert asyncio.run(_worker(client, workflow, LocalStorageBoundary()).run_once()) is True
    polled = client.get(
        f"/api/oa/reimbursements/submissions/{response.json()['data']['submissionId']}"
    )
    assert polled.json()["data"]["status"] == ReimbursementSubmissionStatus.SUBMITTED.value, (
        polled.json()
    )


def test_locked_submission_allows_unused_option_addition(
    enabled_manual_worker_client,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "97979797-9797-4979-8979-979797979797",
        },
    )
    assert submitted.status_code == 202, submitted.text
    changed_components = tuple(
        replace(
            component,
            options=(
                *component.options,
                FormOption("99001 新项目", "99001 新项目", "budget-99001"),
            ),
        )
        if component.component_id == "budget-id"
        else component
        for component in reimbursement_schema.components
    )
    workflow.schemas[REIMBURSEMENT_PROCESS_CODE] = _schema(
        REIMBURSEMENT_PROCESS_CODE,
        changed_components,
    )

    assert asyncio.run(_worker(client, workflow, LocalStorageBoundary()).run_once()) is True

    polled = client.get(
        f"/api/oa/reimbursements/submissions/{submitted.json()['data']['submissionId']}"
    )
    assert polled.json()["data"]["status"] == ReimbursementSubmissionStatus.SUBMITTED.value
    assert workflow.create_calls == 1


def test_locked_submission_allows_selected_option_display_changes(
    enabled_manual_worker_client,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "97979797-9797-4979-8979-979797979798",
        },
    )
    assert submitted.status_code == 202, submitted.text
    changed_components = tuple(
        replace(
            component,
            options=tuple(
                replace(
                    option,
                    label=f"{option.label}（新名称）",
                    key=f"{option.key}-renamed" if option.key else None,
                )
                for option in component.options
            ),
        )
        if component.component_id in {"company-id", "budget-id", "travel-type-id"}
        else component
        for component in reimbursement_schema.components
    )
    workflow.schemas[REIMBURSEMENT_PROCESS_CODE] = _schema(
        REIMBURSEMENT_PROCESS_CODE,
        changed_components,
    )

    assert asyncio.run(_worker(client, workflow, LocalStorageBoundary()).run_once()) is True

    polled = client.get(
        f"/api/oa/reimbursements/submissions/{submitted.json()['data']['submissionId']}"
    )
    assert polled.json()["data"]["status"] == ReimbursementSubmissionStatus.SUBMITTED.value
    assert workflow.create_calls == 1


class ProjectWorkflow(LocalWorkflowBoundary):
    def __init__(self, option: FormOption, source: FormOption | None):
        reimbursement, travel, _ = _schemas(option)
        self.source = source
        if source:
            travel = _schema(TRAVEL_PROCESS_CODE, (
                *travel.components,
                _component("source-type", "DDSelectField", "出差类别", options=(source,)),
            ))
        super().__init__(reimbursement, travel)

    async def get_process_instance(self, instance_id):
        instance = await super().get_process_instance(instance_id)
        if instance_id != TRAVEL_INSTANCE_ID or not self.source:
            return instance
        field = WorkflowFormValue(
            "source-type", "出差类别", "DDSelectField", self.source.label, None, None,
        )
        return replace(instance, form_values=(*instance.form_values, field))


@pytest.mark.parametrize(("source_label", "target_label", "amount"), [
    ("市外项目出差（长/短期）", "市外项目出差（长期）", 450),
    ("市外项目出差（长期/短期）", "市外项目出差（短期）", 300),
])
def test_combined_duration_uses_mapped_amount_for_preview_and_oa(
    enabled_manual_worker_client, source_label, target_label, amount,
):
    client = enabled_manual_worker_client
    option = FormOption("G1", target_label, "project")
    source = FormOption("P", source_label, "source")
    workflow = ProjectWorkflow(option, source)
    headers = {
        "X-CSRF-Token": mock_login(client)["csrfToken"],
        "Idempotency-Key": "21212121-2121-4121-8212-212121212121",
    }
    draft_id, _ = _persist_ready_draft(
        client, workflow, option, source_type=source, subsidy_only=True, with_materials=False,
    )
    path = f"/api/reimbursements/drafts/{draft_id}"
    options = client.get("/api/oa/reimbursements/options").json()["data"]["travelProfiles"][0]
    value = client.get(path).json()["data"]["input"]
    value["trip"]["tripType"] = options["subsidyTripTypeMappings"][source.value]
    saved = client.put(path, json={"expectedRevision": 4, "input": value}, headers=headers)
    assert saved.status_code == 200, saved.text
    preview = client.get(path + "/excel-preview", params={"expectedRevision": 5})
    assert preview.status_code == 200, preview.text
    workbook = load_workbook(io.BytesIO(preview.content))
    assert workbook.active["G4"].value == workbook.active["G55"].value == amount
    workbook.close()
    reviewed = client.post(path + "/review", json={"expectedRevision": 5}, headers=headers)
    assert reviewed.status_code == 200, reviewed.text
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit", headers=headers,
        json={"expectedRevision": 6, "expectedTotalAmount": f"{amount}.00"},
    )
    assert submitted.status_code == 202, submitted.text
    assert asyncio.run(_worker(client, workflow, LocalStorageBoundary()).run_once())
    status = client.get(
        f"/api/oa/reimbursements/submissions/{submitted.json()['data']['submissionId']}"
    )
    assert status.json()["data"]["status"] == "SUBMITTED"
    fields = {item.component_id: item.value for item in workflow.created_command.form_values}
    assert fields["amount-id"] == f"{amount}.00"


@pytest.mark.parametrize(("source_label", "after_upload", "expect_success"), [
    (None, False, False),
    ("市外项目出差", True, False),
    ("市外项目出差（长/短期）", False, False),
    ("市外项目出差（长期/短期）", True, False),
    ("市外项目出差（短期）", True, True),
])
def test_locked_submission_rechecks_effective_category_when_target_value_is_reused(
    enabled_manual_worker_client, source_label, after_upload, expect_success,
):
    client = enabled_manual_worker_client
    option = FormOption("G1", "市外项目出差（短期）", "project")
    changed, _, _ = _schemas(replace(option, label="市外项目出差（长期）"))
    source = FormOption("P", source_label, "source") if source_label else None
    storage = LocalStorageBoundary()

    class Workflow(ProjectWorkflow):
        async def get_form_schema(self, process_code):
            if process_code == REIMBURSEMENT_PROCESS_CODE and storage.committed:
                return changed
            return await super().get_form_schema(process_code)

    workflow = Workflow(option, source)
    headers = {
        "X-CSRF-Token": mock_login(client)["csrfToken"],
        "Idempotency-Key": "32323232-3232-4232-8232-323232323232",
    }
    draft_id, _ = _persist_ready_draft(
        client, workflow, option, source_type=source, subsidy_only=True, with_materials=False,
    )
    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit", headers=headers,
        json={"expectedRevision": 4, "expectedTotalAmount": "300.00"},
    )
    assert response.status_code == 202, response.text
    if not after_upload:
        workflow.schemas[REIMBURSEMENT_PROCESS_CODE] = changed
    assert asyncio.run(_worker(client, workflow, storage).run_once())
    result = client.get(
        f"/api/oa/reimbursements/submissions/{response.json()['data']['submissionId']}"
    ).json()["data"]
    assert len(storage.committed) == int(after_upload)
    if expect_success:
        assert result["status"] == "SUBMITTED"
        assert workflow.create_calls == 1
    else:
        assert result["status"] == "FAILED_FINAL"
        assert result["error"]["code"] == "TRAVEL_APPROVAL_TYPE_CHANGED"
        assert workflow.create_calls == 0
        assert storage.recycled == storage.committed


def test_submit_auto_syncs_travel_template_timestamp_for_existing_relation(
    enabled_manual_worker_client,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    modified_at = "2026-09-05T00:00:00Z"
    workflow.schemas[TRAVEL_PROCESS_CODE] = replace(
        travel_schema,
        modified_at=modified_at,
        fingerprint=schema_fingerprint(
            travel_schema.process_code,
            travel_schema.form_code,
            travel_schema.form_uuid,
            modified_at,
            travel_schema.status,
            travel_schema.components,
        ),
    )

    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "98989898-9898-4989-8989-989898989898",
        },
    )
    assert submitted.status_code == 202, submitted.text
    assert asyncio.run(_worker(client, workflow, LocalStorageBoundary()).run_once()) is True

    polled = client.get(
        f"/api/oa/reimbursements/submissions/{submitted.json()['data']['submissionId']}"
    )
    assert polled.json()["data"]["status"] == ReimbursementSubmissionStatus.SUBMITTED.value


@pytest.mark.parametrize("operation", ["submit", "review", "desktop_excel", "native_excel"])
@pytest.mark.parametrize("mutation", ["logout", "expire", "identity"])
def test_sensitive_response_rechecks_login_after_live_schema_read(
    enabled_manual_worker_client, operation, mutation,
):
    client = enabled_manual_worker_client
    headers = {
        "X-CSRF-Token": mock_login(client)["csrfToken"],
        "Idempotency-Key": "41414141-4141-4141-8141-414141414141",
    }
    reimbursement, travel, travel_type = _schemas()
    schema_reads = []
    change_login = False

    class ChangingSessionWorkflow(LocalWorkflowBoundary):
        async def get_form_schema(self, process_code):
            schema_reads.append(process_code)
            if change_login and len(schema_reads) == 1:
                with client.app.state.database_session_factory() as database:
                    login = database.scalar(select(UserSession))
                    assert login is not None
                    if mutation == "logout":
                        database.delete(login)
                    elif mutation == "expire":
                        login.expires_at = utc_now() - timedelta(seconds=1)
                    else:
                        login.dingtalk_union_id = "changed-synthetic-union"
                    database.commit()
            return await super().get_form_schema(process_code)

    workflow = ChangingSessionWorkflow(reimbursement, travel)
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    draft_path = f"/api/reimbursements/drafts/{draft_id}"
    body = {"expectedRevision": 4}
    if operation == "native_excel":
        ticket_response = client.post(
            f"{draft_path}/excel-preview-ticket", json=body, headers=headers,
        )
        assert ticket_response.status_code == 200, ticket_response.text
        ticket = ticket_response.json()["data"]
    schema_reads.clear()
    change_login = True
    if operation == "submit":
        response = client.post(
            f"/api/oa/reimbursements/{draft_id}/submit", json=body, headers=headers,
        )
    elif operation == "review":
        response = client.post(f"{draft_path}/review", json=body, headers=headers)
    elif operation == "desktop_excel":
        response = client.post(f"{draft_path}/excel-preview", json=body, headers=headers)
    else:
        response = client.get(
            ticket["downloadUrl"],
            headers={"X-Reimbursement-Download-Token": ticket["downloadToken"]},
        )
    assert response.status_code == 401, response.text
    assert response.json()["error"]["code"] == "UNAUTHORIZED"
    assert schema_reads == [REIMBURSEMENT_PROCESS_CODE, TRAVEL_PROCESS_CODE]
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft.status == ReimbursementDraftStatus.REVIEW_READY.value
        assert draft.revision == 4 and draft.locked_at is None
        assert database.query(ReimbursementSubmission).count() == 0
    assert workflow.create_calls == 0


@pytest.mark.parametrize("concurrent_change", [False, True])
@pytest.mark.parametrize("operation", ["submit", "review"])
def test_submission_revision_checks_bracket_live_schema_reads(
    enabled_manual_worker_client, concurrent_change, operation,
):
    client = enabled_manual_worker_client
    headers = {
        "X-CSRF-Token": mock_login(client)["csrfToken"],
        "Idempotency-Key": "40404040-4040-4040-8040-404040404040",
    }
    reimbursement, travel, travel_type = _schemas()
    draft_to_change = None
    schema_reads = []

    class CountingWorkflow(LocalWorkflowBoundary):
        async def get_form_schema(self, process_code):
            schema_reads.append(process_code)
            if draft_to_change and len(schema_reads) == 1:
                with client.app.state.database_session_factory() as database:
                    draft = database.get(ReimbursementDraft, draft_to_change)
                    draft.revision += 1
                    database.commit()
            return await super().get_form_schema(process_code)

    workflow = CountingWorkflow(reimbursement, travel)
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    schema_reads.clear()
    if concurrent_change:
        draft_to_change = draft_id
    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit" if operation == "submit"
        else f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": 4 if concurrent_change else 3},
        headers=headers,
    )

    assert response.status_code == 409, response.text
    assert response.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_REVISION_CONFLICT"
    expected_reads = [REIMBURSEMENT_PROCESS_CODE, TRAVEL_PROCESS_CODE] if concurrent_change else []
    assert schema_reads == expected_reads
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft.status == ReimbursementDraftStatus.REVIEW_READY.value
        assert draft.revision == (5 if concurrent_change else 4)
        assert database.query(ReimbursementSubmission).count() == 0
        assert database.query(ReimbursementUpload).count() == 0
    assert workflow.create_calls == 0


def _review_near_total_limit(client):
    headers = {
        "X-CSRF-Token": mock_login(client)["csrfToken"],
        "Idempotency-Key": "12121212-1212-4212-8212-121212121212",
    }
    reimbursement, travel, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    path = f"/api/reimbursements/drafts/{draft_id}"
    data = client.get(path).json()["data"]["input"]
    data["items"][1]["amount"] = "999999999505.11"
    saved = client.put(path, headers=headers, json={"expectedRevision": 4, "input": data})
    assert saved.status_code == 200, saved.text
    assert saved.json()["data"]["totals"]["totalAmount"] == "999999999850.00"
    reviewed = client.post(f"{path}/review", headers=headers, json={"expectedRevision": 5})
    assert reviewed.status_code == 200, reviewed.text
    return headers, workflow, reviewed.json()["data"]


def _raise_daily_rate(client):
    with client.app.state.database_session_factory() as database:
        database.merge(Setting(key=RATE_KEYS[TripType.SHORT_TERM_PROJECT], value="150.00"))
        database.commit()


def test_rate_change_allows_recovery_and_retry_before_correcting_the_excess(
    enabled_manual_worker_client,
):
    client = enabled_manual_worker_client
    headers, workflow, before = _review_near_total_limit(client)
    source = before["id"]
    path = f"/api/reimbursements/drafts/{source}"
    submit = client.post(
        f"/api/oa/reimbursements/{source}/submit", headers=headers, json={"expectedRevision": 6},
    )
    assert submit.status_code == 202, submit.text
    workflow.membership_pages = ((),)
    assert asyncio.run(_worker(client, workflow, LocalStorageBoundary()).run_once())
    _raise_daily_rate(client)
    locked = client.get(path).json()["data"]
    assert locked["totals"]["totalAmount"] == "999999999850.00"
    body = {"expectedRevision": locked["revision"]}
    restored = client.post(path + "/recover", headers=headers, json=body)
    assert restored.status_code == 200, restored.text
    target = restored.json()["data"]
    assert target["id"] != source and not target["recoveryPending"]
    assert target["totals"]["totalExceeded"] is True
    replay = client.post(path + "/recover", headers=headers, json=body)
    assert replay.status_code == 200, replay.text
    assert replay.json()["data"] == target
    target_path = f"/api/reimbursements/drafts/{target['id']}"
    assert len(client.get(target_path + "/files").json()["data"]["items"]) == 2
    save = {"expectedRevision": target["revision"], "input": target["input"]}
    assert client.put(target_path, headers=headers, json=save).status_code == 422
    save["input"]["items"][1]["amount"] = "999999999505.10"
    corrected = client.put(target_path, headers=headers, json=save)
    assert corrected.status_code == 200, corrected.text
    assert corrected.json()["data"]["totals"]["totalAmount"] == "999999999999.99"
    after_edit = client.post(path + "/recover", headers=headers, json=body)
    assert after_edit.json()["data"] == corrected.json()["data"]
    assert client.get(path).json()["data"]["totals"] == locked["totals"]
    assert workflow.create_calls == 0


def test_bundle_rechecks_rate_change_before_delivery_and_before_render(
    enabled_manual_worker_client, monkeypatch,
):
    client = enabled_manual_worker_client
    headers, _, before = _review_near_total_limit(client)
    path = f"/api/reimbursements/drafts/{before['id']}/attachment-preview/bundle"
    renders = 0

    async def render(*args, **kwargs):
        nonlocal renders
        renders += 1
        _raise_daily_rate(client)
        return b"synthetic preview"

    monkeypatch.setattr(client.app.state.bundle_preview_runner, "run", render)
    for _ in range(2):
        response = client.post(path, headers=headers, json={"expectedRevision": 6})
        assert response.status_code == 422
        assert response.json()["error"]["code"] == "REIMBURSEMENT_TOTAL_EXCEEDED"
    assert renders == 1


def test_exceeded_total_after_rate_change_keeps_draft_readable_for_correction(
    enabled_manual_worker_client,
):
    client = enabled_manual_worker_client
    headers, workflow, before = _review_near_total_limit(client)
    draft_id = before["id"]
    path = f"/api/reimbursements/drafts/{draft_id}"
    data = before["input"]
    _raise_daily_rate(client)
    reused = client.post("/api/reimbursements/drafts", headers=headers, json={
        "expectedRevision": 0, "reuseExisting": True, "input": {"items": []},
    })
    assert reused.status_code == 201, reused.text
    assert reused.json()["data"]["id"] == draft_id
    assert reused.json()["data"]["totals"]["totalExceeded"] is True

    reopened = client.get(path)
    assert reopened.status_code == 200, reopened.text
    draft = reopened.json()["data"]
    assert draft["status"] == before["status"] == "REVIEW_READY"
    assert draft["input"] == before["input"]
    assert draft["revision"] == before["revision"] == 6
    totals = draft["totals"]
    assert totals["expenseTotal"] == "999999999550.00"
    assert totals["subsidyTotal"] == "450.00"
    assert totals["totalExceeded"] is True
    assert totals["totalAmount"] is None and totals["uppercaseAmount"] is None
    revision = {"expectedRevision": 6}
    for rejected in (
        client.put(path, headers=headers, json={**revision, "input": data}),
        client.get(f"{path}/excel-preview", params=revision),
        client.post(f"{path}/review", headers=headers, json=revision),
        client.post(f"/api/oa/reimbursements/{draft_id}/submit", headers=headers, json=revision),
    ):
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["error"]["code"] == "REIMBURSEMENT_TOTAL_EXCEEDED"
    assert workflow.create_calls == 0
    data["items"][1]["amount"] = "999999999505.10"
    corrected = client.put(path, headers=headers, json={**revision, "input": data})
    assert corrected.status_code == 200, corrected.text
    totals = corrected.json()["data"]["totals"]
    assert totals["totalAmount"] == "999999999999.99"
    assert totals["uppercaseAmount"] and "totalExceeded" not in totals


@pytest.mark.parametrize("with_materials", [False, True])
def test_submission_requires_the_confirmed_total_when_daily_rates_change(
    enabled_manual_worker_client,
    with_materials,
):
    client = enabled_manual_worker_client
    client.app.state.settings.admin_user_ids = "mock-user"
    headers = {
        "X-CSRF-Token": mock_login(client)["csrfToken"],
        "Idempotency-Key": "12121212-1212-4212-8212-121212121212",
    }
    reimbursement, travel, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    draft_id, _ = _persist_ready_draft(
        client,
        workflow,
        travel_type,
        subsidy_only=True,
        with_materials=with_materials,
    )
    reviewed = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    assert reviewed["totals"]["totalAmount"] == "300.00"
    settings = client.get("/api/admin/settings").json()["data"]
    changed = client.put(
        "/api/admin/settings",
        headers=headers,
        json={
            "expectedRevision": settings["revision"],
            "appTitle": settings["appTitle"],
            "adminUserIds": settings["adminUserIds"],
            "calculationMode": settings["calculationMode"],
            "subsidyRates": {**settings["subsidyRates"], "short_term_project": "200.00"},
        },
    )
    assert changed.status_code == 200, changed.text
    url = f"/api/oa/reimbursements/{draft_id}/submit"
    payload = {"expectedRevision": reviewed["revision"], "expectedTotalAmount": "300.00"}
    rejected = client.post(url, headers=headers, json=payload)
    assert rejected.status_code == 409, rejected.text
    assert rejected.json()["error"]["code"] == "REIMBURSEMENT_TOTAL_CHANGED"
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft.revision == reviewed["revision"] and draft.status == "REVIEW_READY"
        assert draft.locked_at is None
        assert database.query(ReimbursementSubmission).count() == 0
        assert database.query(ReimbursementUpload).count() == 0
    accepted = client.post(url, headers=headers, json={**payload, "expectedTotalAmount": "600.00"})
    assert accepted.status_code == 202, accepted.text
    replay = client.post(url, headers=headers, json=payload)
    assert replay.status_code == 202, replay.text
    assert replay.json()["data"]["submissionId"] == accepted.json()["data"]["submissionId"]
    with client.app.state.database_session_factory() as database:
        task = database.query(ReimbursementSubmission).one()
        assert json.loads(task.form_snapshot_json)["totals"]["totalAmount"] == "600.00"


@pytest.mark.parametrize(
    ("change", "error_code"),
    [
        ("switch", "REIMBURSEMENT_DRAFT_TEMPLATE_CHANGED"),
        ("identity_mapping", "REIMBURSEMENT_SNAPSHOT_INVALID"),
        ("drift", "OA_TEMPLATE_CONFIRMATION_REQUIRED"),
        ("remove_budget", "REIMBURSEMENT_SNAPSHOT_INVALID"),
        ("add_budget", None),
    ],
)
def test_travel_submission_rechecks_catalog_after_collecting_sources(
    enabled_manual_worker_client, monkeypatch, change, error_code,
):
    client = enabled_manual_worker_client
    headers = {
        "X-CSRF-Token": mock_login(client)["csrfToken"],
        "Idempotency-Key": "f3856d79-eef0-4902-b1ff-341de223ac01",
    }
    reimbursement, travel, travel_type = _schemas()
    if change == "identity_mapping":
        employee = replace(_component("employee-id", "TextField", "报销人"), required=False)
        reimbursement = _schema(
            REIMBURSEMENT_PROCESS_CODE, (*reimbursement.components, employee),
        )
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type, subsidy_only=True)
    factory = client.app.state.database_session_factory

    def update_catalog_after_collection(*args, **kwargs):
        source = collect_snapshot_source(*args, **kwargs)
        if change in {"switch", "identity_mapping"}:
            replacement = reimbursement
            mappings = dict(MAPPINGS)
            if change == "switch":
                replacement = _schema("PROC-REIMBURSEMENT-SECOND", reimbursement.components)
            else:
                mappings["reimbursementEmployee"] = "employee-id"
            workflow.schemas[replacement.process_code] = replacement
            with factory() as admin:
                asyncio.run(confirm_template_catalog(
                    admin, workflow,
                    reimbursement_process_code=replacement.process_code,
                    expected_config_version=1,
                    reimbursement_schema_fingerprint=replacement.fingerprint,
                    reimbursement_mappings=mappings,
                    travel_profiles=[TravelProfileConfirmation(
                        profile_key="domestic", display_name="境内出差",
                        process_code=TRAVEL_PROCESS_CODE, schema_fingerprint=travel.fingerprint,
                        mappings={"startDate": "travel-start-id", "endDate": "travel-end-id"},
                        travel_type_option=travel_type,
                    )],
                    administrator_user_id="mock-user",
                ))
        elif change == "drift":
            workflow.schemas[REIMBURSEMENT_PROCESS_CODE] = replace(
                reimbursement, fingerprint="f" * 64,
            )
            with pytest.raises(ApiError) as caught:
                asyncio.run(load_fresh_submission_catalog(factory, workflow))
            assert caught.value.code == "OA_TEMPLATE_CONFIRMATION_REQUIRED"
        else:
            new = FormOption("NEW-002", "NEW-002", None)
            components = tuple(
                replace(c, options=(new,) if change == "remove_budget" else (*c.options, new))
                if c.component_id == "budget-id" else c
                for c in reimbursement.components
            )
            workflow.schemas[REIMBURSEMENT_PROCESS_CODE] = _schema(
                REIMBURSEMENT_PROCESS_CODE, components,
            )
            asyncio.run(load_fresh_submission_catalog(factory, workflow))
        return source

    url = f"/api/oa/reimbursements/{draft_id}/submit"
    payload = {"expectedRevision": 4}
    with monkeypatch.context() as patch:
        patch.setattr(submission_api, "collect_snapshot_source", update_catalog_after_collection)
        response = client.post(url, headers=headers, json=payload)
    if error_code is None:
        assert response.status_code == 202, response.text
        replay = client.post(url, headers=headers, json=payload)
        assert replay.json()["data"]["submissionId"] == response.json()["data"]["submissionId"]
    else:
        assert response.status_code == 409, response.text
        assert response.json()["error"]["code"] == error_code
        with factory() as database:
            draft = database.get(ReimbursementDraft, draft_id)
            assert draft.revision == 4 and draft.status == "REVIEW_READY"
            assert draft.locked_at is None
            assert database.scalar(select(ReimbursementSubmission.id)) is None
        if change == "identity_mapping":
            # The draft can still be submitted after rebuilding with the added field.
            retried = client.post(url, headers=headers, json=payload)
            assert retried.status_code == 202, retried.text
            with factory() as database:
                task = database.scalar(select(ReimbursementSubmission))
                snapshot = parse_snapshot(
                    task.form_snapshot_json, expected_sha256=task.snapshot_sha256,
                )
                assert "reimbursementEmployee" in {
                    field.logical_key for field in snapshot.template.fields
                }


def test_submission_rechecks_subsidies_when_rates_change_during_preflight(
    enabled_manual_worker_client, monkeypatch,
):
    client = enabled_manual_worker_client
    headers = {
        "X-CSRF-Token": mock_login(client)["csrfToken"],
        "Idempotency-Key": "12121212-1212-4212-8212-121212121212",
    }
    reimbursement, travel, travel_type = _schemas()
    draft_id, _ = _persist_ready_draft(
        client, LocalWorkflowBoundary(reimbursement, travel), travel_type, subsidy_only=True,
    )
    url = f"/api/oa/reimbursements/{draft_id}/submit"
    reviewed = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    payload = {"expectedRevision": reviewed["revision"], "expectedTotalAmount": "300.00"}
    factory = client.app.state.database_session_factory

    def change_rate_after_calculation(*args, **kwargs):
        source = collect_snapshot_source(*args, **kwargs)
        assert source.totals_data["totalAmount"] == "300.00"
        with factory() as admin:
            admin.merge(Setting(key=RATE_KEYS[TripType.SHORT_TERM_PROJECT], value="200.00"))
            admin.commit()
        return source

    with monkeypatch.context() as patch:
        patch.setattr(submission_api, "collect_snapshot_source", change_rate_after_calculation)
        rejected = client.post(url, headers=headers, json=payload)
    assert rejected.status_code == 409
    assert rejected.json()["error"]["code"] == "REIMBURSEMENT_TOTAL_CHANGED"
    with factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft.revision == reviewed["revision"] and draft.status == "REVIEW_READY"
        assert draft.locked_at is None
        assert database.query(ReimbursementSubmission).count() == 0
    accepted = client.post(url, headers=headers, json={**payload, "expectedTotalAmount": "600.00"})
    assert accepted.status_code == 202, accepted.text
    replay = client.post(url, headers=headers, json=payload)
    assert replay.json()["data"]["submissionId"] == accepted.json()["data"]["submissionId"]


def test_submit_allows_other_event_loop_work_while_hashing_and_locking(
    enabled_manual_worker_client, monkeypatch,
):
    client = enabled_manual_worker_client
    headers = {
        "X-CSRF-Token": mock_login(client)["csrfToken"],
        "Idempotency-Key": "12121212-1212-4212-8212-121212121212",
    }
    reimbursement, travel, travel_type = _schemas()
    draft_id, _ = _persist_ready_draft(
        client, LocalWorkflowBoundary(reimbursement, travel), travel_type,
    )
    loop = client.portal.call(asyncio.get_running_loop)
    progress = []

    def allow_other_work():
        completed = threading.Event()
        loop.call_soon_threadsafe(completed.set)
        progress.append(completed.wait(timeout=2))

    def collect(*args, **kwargs):
        allow_other_work()
        return collect_snapshot_source(*args, **kwargs)

    def before_write(_conn, _cursor, statement, *_args):
        if statement.startswith("UPDATE reimbursement_drafts "):
            allow_other_work()

    monkeypatch.setattr(submission_api, "collect_snapshot_source", collect)
    engine = client.app.state.database_engine
    event.listen(engine, "before_cursor_execute", before_write)
    try:
        response = client.post(
            f"/api/oa/reimbursements/{draft_id}/submit",
            headers=headers, json={"expectedRevision": 4},
        )
    finally:
        event.remove(engine, "before_cursor_execute", before_write)
    assert response.status_code == 202, response.text
    assert progress == [True, True]


@pytest.fixture
def enabled_manual_worker_client(client_factory, monkeypatch):
    async def wait_for_manual_worker(_self, stop: asyncio.Event) -> None:
        # These tests execute run_once explicitly against local OA boundaries.
        await stop.wait()

    monkeypatch.setattr(DurableOAReimbursementWorker, "run", wait_for_manual_worker)
    return client_factory(auth_mock_enabled=True, dingtalk_oa_worker_enabled=True)


@pytest.mark.parametrize("changed_field", ["travel-company-id", "travel-budget-id"])
def test_worker_rechecks_source_accounting_before_any_upload(
    enabled_manual_worker_client,
    changed_field,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()

    class ChangedAccountingWorkflow(LocalWorkflowBoundary):
        async def get_process_instance(self, instance_id):
            instance = await super().get_process_instance(instance_id)
            return replace(
                instance,
                form_values=tuple(
                    replace(value, value="不再可用")
                    if value.component_id == changed_field
                    else value
                    for value in instance.form_values
                ),
            )

    workflow = ChangedAccountingWorkflow(reimbursement_schema, travel_schema)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "77777777-7777-4777-8777-777777777777"},
    )
    assert response.status_code == 202, response.text
    storage = LocalStorageBoundary()
    assert asyncio.run(_worker(client, workflow, storage).run_once()) is True
    result = client.get(
        f"/api/oa/reimbursements/submissions/{response.json()['data']['submissionId']}"
    )
    assert result.json()["data"]["error"]["code"] == "TRAVEL_APPROVAL_ACCOUNTING_CHANGED"
    assert storage.put_files == []
    assert workflow.create_calls == 0


@pytest.mark.parametrize(
    ("recipients", "changed_during_upload", "error", "expected_status"),
    [
        (None, False, "TRAVEL_APPROVAL_CC_UNVERIFIED", "FAILED_RETRYABLE"),
        (("mock-user", "different-operator"), False, "TRAVEL_APPROVAL_CC_REQUIRED", "FAILED_FINAL"),
        (("synthetic-operator",), False, None, "SUBMITTED"),
        ((), True, "TRAVEL_APPROVAL_CC_REQUIRED", "FAILED_FINAL"),
        (None, True, "TRAVEL_APPROVAL_CC_UNVERIFIED", "FAILED_RETRYABLE"),
    ],
)
def test_worker_checks_executed_copy_for_the_delegate_before_upload_and_create(
    enabled_manual_worker_client, recipients, changed_during_upload, error, expected_status,
):
    reimbursement_schema, travel_schema, travel_type = _schemas()
    storage = LocalStorageBoundary()

    class CcWorkflow(LocalWorkflowBoundary):
        async def get_process_instance(self, instance_id):
            instance = await super().get_process_instance(instance_id)
            if instance_id == TRAVEL_INSTANCE_ID:
                current = (
                    ("synthetic-operator",)
                    if changed_during_upload and not storage.committed else recipients
                )
                return replace(instance, executed_cc_user_ids=current)
            return instance

    client = enabled_manual_worker_client
    workflow = CcWorkflow(reimbursement_schema, travel_schema)
    actor = DraftActor(
        "corp-fixed", "mock-user", "100", "测试部门", operator_user_id="synthetic-operator"
    )
    draft_id, _ = _persist_ready_draft(
        client, workflow, travel_type, actor=actor
    )
    settings = client.app.state.settings
    with client.app.state.database_session_factory() as database:
        snapshot = build_snapshot(collect_snapshot_source(
            database,
            staging=client.app.state.reimbursement_staging,
            actor=actor,
            originator_union_id="mock-union-id:mock-user",
            originator_name="测试员工",
            draft_id=draft_id,
            expected_revision=4,
            microapp_agent_id=settings.dingtalk_agent_id,
            excel_template_path=settings.excel_template_path,
            max_items=settings.expense_max_items,
            ocr_timeout_seconds=settings.ocr_operation_timeout_seconds,
        ))
        result = create_submission(
            database,
            actor=actor,
            draft_id=draft_id,
            expected_revision=4,
            originator_union_id=snapshot.identity.union_id,
            originator_name=snapshot.identity.name,
            idempotency_key="77777777-7777-4777-8777-777777777777",
            snapshot_version=snapshot.snapshot_version,
            schema_fingerprint=snapshot.template.schema_fingerprint,
            form_snapshot_json=serialize_snapshot(snapshot),
            snapshot_sha256=snapshot_sha256(snapshot),
        )
    tick = [utc_now()]
    worker = _worker(client, workflow, storage, clock=lambda: tick[0])
    assert asyncio.run(worker.run_once())
    with client.app.state.database_session_factory() as database:
        task = database.get(ReimbursementSubmission, result.submission_id)
        assert task.operator_user_id == "synthetic-operator"
        assert task.last_error_code == error
        assert task.status == expected_status
    if error:
        if changed_during_upload:
            assert len(storage.committed) == 2
            expected_recycled = storage.committed if expected_status == "FAILED_FINAL" else []
            assert storage.recycled == expected_recycled
        else:
            assert storage.put_files == []
        assert workflow.create_calls == 0
    else:
        assert workflow.created_command.originator_user_id == "mock-user"
    if expected_status == "FAILED_RETRYABLE":
        recipients = ("synthetic-operator",)
        tick[0] += timedelta(minutes=2)
        assert asyncio.run(worker.run_once())
        assert workflow.create_calls == 1
        assert storage.commit_calls == 2
        with client.app.state.database_session_factory() as database:
            assert database.get(ReimbursementSubmission, result.submission_id).status == "SUBMITTED"


def test_worker_rechecks_the_saved_travel_approval_department_before_upload(
    enabled_manual_worker_client,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()

    class ChangedDepartmentWorkflow(LocalWorkflowBoundary):
        async def get_process_instance(self, instance_id):
            instance = await super().get_process_instance(instance_id)
            if instance_id == OA_INSTANCE_ID:
                return instance
            return replace(instance, originator_department_id="changed-department")

    workflow = ChangedDepartmentWorkflow(reimbursement_schema, travel_schema)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "78787878-7878-4787-8787-787878787878",
        },
    )
    assert response.status_code == 202, response.text
    storage = LocalStorageBoundary()

    assert asyncio.run(_worker(client, workflow, storage).run_once()) is True

    result = client.get(
        f"/api/oa/reimbursements/submissions/{response.json()['data']['submissionId']}"
    )
    assert result.json()["data"]["error"]["code"] == ("TRAVEL_APPROVAL_DEPARTMENT_CHANGED")
    assert storage.put_files == []
    assert workflow.create_calls == 0


@pytest.mark.parametrize("status", ["DRAFT", "REVIEW_READY"])
def test_old_mutable_accounting_requires_reconfirmation_before_lock(
    enabled_manual_worker_client,
    status,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        value = json.loads(draft.input_json)
        value.pop("accountingSourceVerified")
        value["companyValue"] = "旧手填公司"
        draft.input_json = json.dumps(value)
        draft.status = status
        database.commit()
    path = (
        f"/api/reimbursements/drafts/{draft_id}/review"
        if status == "DRAFT"
        else f"/api/oa/reimbursements/{draft_id}/submit"
    )
    response = client.post(
        path,
        json={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "77777777-7777-4777-8777-777777777779"},
    )
    assert response.status_code == 409, response.text
    assert "重新确认关联出差审批" in response.json()["error"]["message"]
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementDraft, draft_id).locked_at is None
        assert database.scalar(select(ReimbursementSubmission)) is None


@pytest.mark.parametrize(("trip_type", "label"), [
    ("same_city_project", "境内市内项目出差（长/短期）"),
    ("short_term_overseas", "境外商务出差（短期）"),
])
def test_zero_subsidy_requires_expenses_to_overlap_an_approval(
    enabled_manual_worker_client, trip_type, label,
):
    from test_attendance_subsidy import install_calendar

    client = enabled_manual_worker_client
    reimbursement, travel, option = _schemas(FormOption(trip_type, label, "travel"))
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    headers = {
        "X-CSRF-Token": mock_login(client)["csrfToken"],
        "Idempotency-Key": "9cb26c9b-669e-43c6-abab-e628fa197b88",
    }
    draft_id, _ = _persist_ready_draft(client, workflow, option)
    if trip_type == "same_city_project":
        install_calendar(client)
    base = f"/api/reimbursements/drafts/{draft_id}"
    submit = f"/api/oa/reimbursements/{draft_id}/submit"
    # A review completed before zero-value trips required expense date checks.
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        value = json.loads(draft.input_json)
        expense = dict(value["items"][0], date="2026-11-20", displayDate="11月20日")
        trip = dict(value["trip"], tripType=trip_type, relatedApprovalId=TRAVEL_INSTANCE_ID)
        if trip_type == "same_city_project":
            trip["attendanceDates"] = []
        value.update(trip=None, trips=[trip], items=[expense])
        draft.input_json = json.dumps(
            value, ensure_ascii=False, separators=(",", ":"), sort_keys=True,
        )
        database.commit()

    revision = {"expectedRevision": 4}
    for response in (
        client.get(f"{base}/excel-preview", params=revision),
        client.post(f"{base}/excel-preview-ticket", json=revision, headers=headers),
        client.post(submit, json=revision, headers=headers),
        client.post(f"{base}/review", json=revision, headers=headers),
    ):
        assert response.status_code == 409, response.request.url.path
        assert response.json()["error"]["code"] == "REIMBURSEMENT_TRAVEL_DATE_MISMATCH"
    assert client.get(base).json()["data"]["status"] == "REVIEW_READY"
    expense.update(date="2026-09-02", displayDate="9月2日")
    saved = client.put(base, json={**revision, "input": value}, headers=headers)
    assert saved.status_code == 200, saved.text
    reviewed = client.post(f"{base}/review", json={"expectedRevision": 5}, headers=headers)
    assert reviewed.status_code == 200, reviewed.text
    assert reviewed.json()["data"]["totals"]["subsidyTotal"] == "0.00"
    assert client.post(submit, json={"expectedRevision": 6}, headers=headers).status_code == 202


def test_expense_only_travel_rechecks_an_old_review_in_an_approval_gap_before_lock(
    enabled_manual_worker_client,
) -> None:
    reimbursement, travel, travel_type = _schemas()
    ids = (TRAVEL_INSTANCE_ID, TRAVEL_INSTANCE_ID_2)
    workflow = LocalWorkflowBoundary(reimbursement, travel, membership_pages=(ids,))
    client = enabled_manual_worker_client
    headers = {
        "X-CSRF-Token": mock_login(client)["csrfToken"],
        "Idempotency-Key": "190a76c4-dc13-4391-bfb1-99e7ae273fe2",
    }
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type, travel_instance_ids=ids)
    base = f"/api/reimbursements/drafts/{draft_id}"
    submit = f"/api/oa/reimbursements/{draft_id}/submit"
    revision = {"expectedRevision": 4}
    # Simulate a previously issued ticket and a REVIEW_READY draft from the
    # old span-only check. Monday and Wednesday do not cover Tuesday's taxi.
    ticket = client.post(f"{base}/excel-preview-ticket", json=revision, headers=headers)
    assert ticket.status_code == 200, ticket.text
    credential = ticket.json()["data"]
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        value = json.loads(draft.input_json)
        taxi = dict(value["items"][0], description="出租车费", transportType="taxi")
        assert taxi["date"] == "2026-09-01"
        value.update(trip=None, items=[taxi])
        draft.input_json = json.dumps(
            value, ensure_ascii=False, separators=(",", ":"), sort_keys=True,
        )
        approvals = database.scalars(
            select(ReimbursementDraftRelatedApproval)
            .where(ReimbursementDraftRelatedApproval.draft_id == draft_id)
            .order_by(ReimbursementDraftRelatedApproval.sort_order)
        )
        for row, day in zip(approvals, (date(2026, 8, 31), date(2026, 9, 2)), strict=True):
            row.travel_start_date = row.travel_end_date = day
        database.commit()

    for response in (
        client.post(f"{base}/excel-preview-ticket", json=revision, headers=headers),
        client.get(f"{base}/excel-preview", params=revision),
        client.get(credential["downloadUrl"], headers={
            "X-Reimbursement-Download-Token": credential["downloadToken"],
        }),
        client.post(f"{base}/excel-preview", json=revision, headers=headers),
        client.post(f"{base}/attachment-preview/excel", json=revision, headers=headers),
        client.post(f"{base}/review", json=revision, headers=headers),
        client.post(submit, json=revision, headers=headers),
    ):
        assert response.status_code == 409, response.request.url.path
        error = response.json()["error"]
        assert error["code"] == "REIMBURSEMENT_TRAVEL_DATE_MISMATCH"
        assert "补选" in error["message"] and "核对费用日期" in error["message"]
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft.revision == 4 and draft.locked_at is None
        assert database.scalar(select(ReimbursementSubmission)) is None
        assert database.scalar(select(ReimbursementUpload)) is None

    taxi.update(date="2026-09-02", displayDate="9月2日")
    saved = client.put(base, json={**revision, "input": value}, headers=headers)
    assert saved.status_code == 200, saved.text
    reviewed = client.post(f"{base}/review", json={"expectedRevision": 5}, headers=headers)
    assert reviewed.status_code == 200, reviewed.text
    accepted = client.post(submit, json={"expectedRevision": 6}, headers=headers)
    assert accepted.status_code == 202, accepted.text
    with client.app.state.database_session_factory() as database:
        submission = database.scalars(select(ReimbursementSubmission)).one()
        snapshot = parse_snapshot(
            submission.form_snapshot_json, expected_sha256=submission.snapshot_sha256,
        )
        assert snapshot.travel_period.duration_days == 3
        assert snapshot.subsidy is None and not snapshot.subsidies
    assert workflow.create_calls == 0


@pytest.mark.parametrize("change", [
    "no_longer_listed", "terminated", "temporary_error", "busy",
    "empty_body", "empty_result", "persistent_empty", "invalid_detail",
])
def test_expense_only_travel_rechecks_each_approval_after_upload_retry(
    enabled_manual_worker_client, change,
) -> None:
    client = enabled_manual_worker_client
    reimbursement, travel, travel_type = _schemas()
    approvals = (TRAVEL_INSTANCE_ID, TRAVEL_INSTANCE_ID_2)
    storage = LocalStorageBoundary(reject_put_at=2)

    def read_upstream(request):
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"accessToken": "synthetic-token"})
        assert request.method == "GET" and request.url.path.endswith("/processInstances")
        if change == "empty_body":
            return httpx.Response(200, content=b"")
        if change in {"empty_result", "persistent_empty"}:
            return httpx.Response(200, json={"success": True, "result": {}})
        if change == "invalid_detail":
            return httpx.Response(200, json={"success": True, "result": {"instanceId": "wrong"}})
        return httpx.Response(200, json={"errcode": -1})

    class ChangedWorkflow(LocalWorkflowBoundary):
        async def get_process_instance(self, instance_id):
            instance = await super().get_process_instance(instance_id)
            if instance_id == TRAVEL_INSTANCE_ID_2 and len(storage.committed) == 2:
                if change == "terminated":
                    return replace(instance, status="TERMINATED", result=None)
                if change == "temporary_error":
                    raise DingTalkOpenAPIError(http_status=503)
                if change in {"busy", "empty_body", "empty_result", "persistent_empty",
                              "invalid_detail"}:
                    api = DingTalkOpenAPIClient(
                        client.app.state.settings, transport=httpx.MockTransport(read_upstream),
                    )
                    try:
                        return await DingTalkWorkflowClient(api).get_process_instance(instance_id)
                    finally:
                        await api.close()
            return instance

    workflow = ChangedWorkflow(reimbursement, travel, membership_pages=(approvals,))
    headers = {"X-CSRF-Token": str(mock_login(client)["csrfToken"])}
    draft_id, _ = _persist_ready_draft(
        client, workflow, travel_type, travel_instance_ids=approvals,
    )
    path = f"/api/reimbursements/drafts/{draft_id}"
    value = client.get(path).json()["data"]["input"]
    value.pop("trip")
    assert client.put(
        path, headers=headers, json={"expectedRevision": 4, "input": value},
    ).status_code == 200
    assert client.post(
        path + "/review", headers=headers, json={"expectedRevision": 5},
    ).status_code == 200
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        headers={**headers, "Idempotency-Key": "77777777-7777-4777-8777-777777777777"},
        json={"expectedRevision": 6},
    )
    assert submitted.status_code == 202, submitted.text
    status_url = f"/api/oa/reimbursements/submissions/{submitted.json()['data']['submissionId']}"
    now = [utc_now()]
    worker = _worker(client, workflow, storage, clock=lambda: now[0])
    assert asyncio.run(worker.run_once())
    assert client.get(status_url).json()["data"]["status"] == "FAILED_RETRYABLE"
    assert len(storage.committed) == 1
    if change == "no_longer_listed":
        workflow.membership_pages = ((TRAVEL_INSTANCE_ID,),)
    now[0] += timedelta(hours=1)
    assert asyncio.run(worker.run_once())
    assert workflow.create_calls == 0
    assert len(storage.committed) == 2
    status = client.get(status_url).json()["data"]
    if change in {"temporary_error", "busy", "empty_body", "empty_result", "persistent_empty"}:
        assert status["status"] == "FAILED_RETRYABLE"
        assert not storage.recycled
        if change == "persistent_empty":
            # An empty detail can be transient. One scheduled reread is enough
            # to distinguish it from a permanently unusable upstream response.
            assert not asyncio.run(worker.run_once())
            now[0] += timedelta(minutes=10)
            assert asyncio.run(worker.run_once())
            assert client.get(status_url).json()["data"]["status"] == "FAILED_FINAL"
            assert workflow.create_calls == 0 and storage.commit_calls == 2
            assert storage.recycled == storage.committed
            return
        if change == "busy":
            assert status["error"]["code"] == "DINGTALK_UPSTREAM_BUSY"
            assert not asyncio.run(worker.run_once())
            now[0] += timedelta(minutes=10)
            assert asyncio.run(worker.run_once())
            assert client.get(status_url).json()["data"]["status"] == "FAILED_RETRYABLE"
            assert workflow.create_calls == 0
        assert not storage.recycled
        change = "recovered"
        now[0] += timedelta(minutes=10)
        assert asyncio.run(worker.run_once())
        assert client.get(status_url).json()["data"]["status"] == "SUBMITTED"
        assert workflow.create_calls == 1
        assert storage.commit_calls == 2
    else:
        assert status["status"] == "FAILED_FINAL"
        assert status["error"]["code"] == (
            "DINGTALK_WORKFLOW_INSTANCE_INVALID" if change == "invalid_detail"
            else "TRAVEL_APPROVAL_MEMBERSHIP_CHANGED"
        )
        assert storage.recycled == storage.committed


@pytest.mark.parametrize("phase", ["validation", "readback"])
@pytest.mark.parametrize("recovers", [True, False])
def test_empty_approval_detail_retries_the_original_phase_once_across_worker_restart(
    enabled_manual_worker_client, phase, recovers,
) -> None:
    client = enabled_manual_worker_client
    target = TRAVEL_INSTANCE_ID if phase == "validation" else OA_INSTANCE_ID
    reads = []

    def upstream(request):
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"accessToken": "synthetic-token"})
        assert request.method == "GET" and request.url.path.endswith("/processInstances")
        # Alternating empty envelopes must not restart the retry budget.
        if len(reads) == 1:
            return httpx.Response(200, content=b" ")
        return httpx.Response(200, json={"success": True, "result": {}})

    class EmptyDetailWorkflow(LocalWorkflowBoundary):
        async def get_process_instance(self, instance_id):
            if instance_id == target and (not reads or not recovers):
                reads.append(instance_id)
                api = DingTalkOpenAPIClient(
                    client.app.state.settings, transport=httpx.MockTransport(upstream),
                )
                try:
                    return await DingTalkWorkflowClient(api).get_process_instance(instance_id)
                finally:
                    await api.close()
            return await super().get_process_instance(instance_id)

    reimbursement, travel, travel_type = _schemas()
    workflow = EmptyDetailWorkflow(reimbursement, travel)
    storage = LocalStorageBoundary()
    csrf = mock_login(client)["csrfToken"]
    draft_id, _ = _persist_ready_draft(
        client, workflow, travel_type, subsidy_only=True, with_materials=False,
    )
    accepted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit", json={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "ccaaccaa-1111-4111-8111-111111111111"},
    )
    assert accepted.status_code == 202
    url = f"/api/oa/reimbursements/submissions/{accepted.json()['data']['submissionId']}"
    now = utc_now()
    assert asyncio.run(_worker(client, workflow, storage, clock=lambda: now).run_once())
    waiting = client.get(url).json()["data"]
    assert waiting["status"] == "FAILED_RETRYABLE"
    assert waiting["error"]["code"] == "DINGTALK_OA_EMPTY_DETAIL_RETRY"
    assert waiting["processInstanceId"] == (OA_INSTANCE_ID if phase == "readback" else None)
    assert workflow.create_calls == storage.commit_calls == int(phase == "readback")

    now += timedelta(minutes=10)
    restarted = _worker(client, workflow, storage, clock=lambda: now)
    assert asyncio.run(restarted.run_once())
    terminal = client.get(url).json()["data"]
    if recovers:
        assert terminal["status"] == "SUBMITTED"
    else:
        assert terminal["status"] == ("MANUAL_REVIEW" if phase == "readback" else "FAILED_FINAL")
    assert workflow.create_calls == storage.commit_calls == int(recovers or phase == "readback")
    assert not storage.recycled
    now += timedelta(minutes=10)
    assert not asyncio.run(restarted.run_once())


def test_validation_shares_membership_pages_across_related_approvals(
    enabled_manual_worker_client,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    clock_value = [utc_now()]

    def advance_validation_clock(delta: timedelta) -> None:
        clock_value[0] += delta

    workflow = LocalWorkflowBoundary(
        reimbursement_schema,
        travel_schema,
        membership_pages=(
            ("unrelated-travel-instance",),
            (TRAVEL_INSTANCE_ID, TRAVEL_INSTANCE_ID_2),
        ),
        advance_validation_clock=advance_validation_clock,
    )
    storage = LocalStorageBoundary()
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _source_file_ids = _persist_ready_draft(
        client,
        workflow,
        travel_type,
        travel_instance_ids=(TRAVEL_INSTANCE_ID, TRAVEL_INSTANCE_ID_2),
    )
    workflow.query_calls = 0
    workflow.travel_detail_calls = 0

    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "66666666-6666-4666-8666-666666666666",
        },
    )
    assert submitted.status_code == 202, submitted.text

    worker = _worker(
        client,
        workflow,
        storage,
        clock=lambda: clock_value[0],
        lease_seconds=5,
    )
    assert asyncio.run(worker.run_once()) is True

    polled = client.get(
        f"/api/oa/reimbursements/submissions/{submitted.json()['data']['submissionId']}"
    )
    assert polled.status_code == 200
    assert polled.json()["data"]["status"] == ReimbursementSubmissionStatus.SUBMITTED.value
    # Each fresh check shares the two membership pages across both approvals.
    assert workflow.query_calls == 4
    assert workflow.travel_detail_calls == 4
    assert workflow.create_calls == 1
    assert asyncio.run(worker.run_once()) is False
    assert workflow.query_calls == 4
    assert workflow.travel_detail_calls == 4


def test_validation_splits_a_legacy_180_day_membership_window_into_30_day_queries(
    enabled_manual_worker_client,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()

    class RangeCheckingWorkflow(LocalWorkflowBoundary):
        def __init__(self) -> None:
            super().__init__(reimbursement_schema, travel_schema)
            self.query_ranges: list[tuple[int, int]] = []

        async def list_process_instance_ids(
            self,
            *,
            process_code: str,
            start_time: int,
            end_time: int,
            next_token: int,
            **_kwargs,
        ) -> WorkflowInstanceIdPage:
            assert process_code == TRAVEL_PROCESS_CODE
            assert next_token == 0
            assert end_time - start_time < 30 * 86_400_000
            self.query_calls += 1
            self.query_ranges.append((start_time, end_time))
            return WorkflowInstanceIdPage(
                (TRAVEL_INSTANCE_ID,) if end_time == listed_to_ms else (),
                None,
            )

    workflow = RangeCheckingWorkflow()
    storage = LocalStorageBoundary()
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    listed_from_ms = 1_773_590_400_000
    listed_to_ms = 1_789_142_399_999
    with client.app.state.database_session_factory() as database:
        database.execute(
            update(ReimbursementDraftRelatedApproval)
            .where(ReimbursementDraftRelatedApproval.draft_id == draft_id)
            .values(
                listed_from_ms=listed_from_ms,
                listed_to_ms=listed_to_ms,
            )
        )
        database.commit()

    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "66666666-6666-4666-8666-777777777777",
        },
    )
    assert submitted.status_code == 202, submitted.text

    assert asyncio.run(_worker(client, workflow, storage).run_once()) is True

    result = client.get(
        f"/api/oa/reimbursements/submissions/{submitted.json()['data']['submissionId']}"
    )
    assert result.json()["data"]["status"] == ReimbursementSubmissionStatus.SUBMITTED.value
    initial_ranges = workflow.query_ranges[:6]
    assert initial_ranges[0][0] == listed_from_ms
    assert initial_ranges[-1][1] == listed_to_ms
    assert all(
        earlier[1] + 1 == later[0]
        for earlier, later in zip(
            initial_ranges[:-1], initial_ranges[1:], strict=True,
        )
    )
    assert len(initial_ranges) == 6
    assert workflow.query_ranges[6:] == initial_ranges
    assert workflow.create_calls == 1


@pytest.mark.parametrize("legacy", [False, True], ids=["new-order", "locked-old-order"])
def test_expense_output_order_across_preview_oa_excel_and_bundle(
    enabled_manual_worker_client, monkeypatch, legacy,
):
    client = enabled_manual_worker_client
    headers = {"X-CSRF-Token": str(mock_login(client)["csrfToken"])}
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    draft_id, _ = _persist_ready_draft(
        client,
        workflow,
        travel_type,
        with_materials=False,
        excluded_periods=[
            {"type": "early_end", "startDate": "2026-09-02", "startTime": "18:00"},
        ],
    )
    storage = LocalStorageBoundary()
    uploads = {
        "Other first": "other",
        "Hotel payment": "payment_proof",
        "Rail late": "other",
        "Taxi B": "other",
        "Other second": "other",
        "Shared itinerary": "itinerary",
        "Hotel": "source",
        "Hotel bill": "hotel_bill",
        "Rail early": "other",
        "Taxi A": "other",
    }
    saved_order = ["Rail late", "Hotel", "Taxi A", "Rail early", "Taxi B"]
    new_order = ["Rail early", "Taxi A", "Taxi B", "Hotel", "Rail late"]
    legacy_excel_order = ["Hotel", "Taxi A", "Rail early", "Taxi B", "出差补助", "Rail late"]
    new_pdf_order = [
        "Rail early", "Taxi A", "Shared itinerary", "Taxi B", "Hotel",
        "Hotel bill", "Hotel payment", "Rail late", "Other first", "Other second",
    ]
    old_pdf_order = [
        "Rail late", "Hotel", "Hotel bill", "Hotel payment", "Taxi A",
        "Shared itinerary", "Rail early", "Taxi B", "Other first", "Other second",
    ]

    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        file_ids = {}
        staging = client.app.state.reimbursement_staging
        for order, (label, kind) in enumerate(uploads.items()):
            content = pdf_bytes(label)
            reservation = staging.new_reservation(
                StagingArea.DRAFTS, draft_id, "pdf", reserved_bytes=len(content),
            )
            staged = staging.write_bytes(reservation, content)
            file = ReimbursementDraftFile(
                draft_id=draft_id,
                sort_order=order,
                processing_role="EXPENSE_SOURCE" if kind == "source" else "ATTACHMENT_ONLY",
                attachment_kind="other" if kind == "source" else kind,
                file_status="ACTIVE",
                storage_key=staged.storage_key,
                original_name=f"{label}.pdf",
                extension="pdf",
                media_type="application/pdf",
                reserved_bytes=staged.size_bytes,
                size_bytes=staged.size_bytes,
                sha256=staged.sha256,
                ocr_status="COMPLETE" if kind == "source" else "NOT_REQUESTED",
            )
            database.add(file)
            database.flush()
            file_ids[label] = file.id

        value = json.loads(draft.input_json)
        value["items"] = [
            {
                "date": "2026-09-03" if label == "Rail late" else "2026-09-01",
                "displayDate": "票面日期",
                "category": category,
                "description": label,
                "amount": "600.00" if label == "Hotel" else "10.00",
                **evidence,
            }
            for label, category, evidence in [
                ("Rail late", "rail_fare", {"receiptAttachmentFileIds": [file_ids["Rail late"]]}),
                ("Hotel", "lodging", {
                    "sourceFileId": file_ids["Hotel"],
                    "hotelBillFileIds": [file_ids["Hotel bill"]],
                    "paymentProofFileIds": [file_ids["Hotel payment"]],
                }),
                ("Taxi A", "local_transport", {
                    "receiptAttachmentFileIds": [file_ids["Taxi A"]],
                    "transportType": "ride_hailing",
                    "itineraryFileIds": [file_ids["Shared itinerary"]],
                }),
                ("Rail early", "rail_fare", {"receiptAttachmentFileIds": [file_ids["Rail early"]]}),
                ("Taxi B", "local_transport", {
                    "receiptAttachmentFileIds": [file_ids["Taxi B"]],
                    "transportType": "ride_hailing",
                    "itineraryFileIds": [file_ids["Shared itinerary"]],
                }),
            ]
        ]
        draft.input_json = validate_and_calculate_input(
            database,
            catalog=require_submission_ready_catalog(database),
            draft_input=ReimbursementDraftInput.model_validate(value),
            max_items=client.app.state.settings.expense_max_items,
        ).canonical_json
        database.commit()

    def workbook_order(content):
        workbook = load_workbook(io.BytesIO(content))
        try:
            return [
                row[1].value if row[1].value == "出差补助" else row[3].value
                for row in workbook.active.iter_rows(min_row=4, max_row=9)
            ]
        finally:
            workbook.close()

    def preview(revision):
        result = client.post(
            f"/api/reimbursements/drafts/{draft_id}/excel-preview",
            json={"expectedRevision": revision},
            headers=headers,
        )
        assert result.status_code == 200, result.text
        return workbook_order(result.content)

    new_excel_order = [*new_order, "出差补助"]
    assert preview(4) == new_excel_order

    def build_legacy_snapshot(source):
        frozen = build_snapshot(source).model_dump(mode="json", by_alias=True)
        del frozen["detailOrder"]
        description = next(
            item for item in frozen["formValues"] if item["logicalKey"] == "description"
        )
        lines = description["value"].splitlines()
        by_label = dict(zip(new_order, lines[:-2], strict=True))
        description["value"] = "\n".join([*(by_label[label] for label in saved_order), *lines[-2:]])
        by_name = {file["fileName"]: file for file in frozen["originalFiles"]}
        frozen["originalFiles"] = [
            {**by_name[f"{label}.pdf"], "sortOrder": index}
            for index, label in enumerate(old_pdf_order)
        ]
        return ReimbursementSnapshot.model_validate(frozen)

    with monkeypatch.context() as patch:
        if legacy:
            patch.setattr(submission_api, "build_snapshot", build_legacy_snapshot)
        submitted = client.post(
            f"/api/oa/reimbursements/{draft_id}/submit",
            json={"expectedRevision": 4},
            headers={**headers, "Idempotency-Key": "11111111-1111-4111-8111-111111111111"},
        )
    assert submitted.status_code == 202, submitted.text
    submission_id = submitted.json()["data"]["submissionId"]
    rail = CATEGORY_BY_ID[ExpenseCategory.RAIL_FARE]
    hotel = CATEGORY_BY_ID[ExpenseCategory.LODGING]
    monkeypatch.setitem(CATEGORY_BY_ID, rail.id, replace(rail, order=hotel.order))
    monkeypatch.setitem(CATEGORY_BY_ID, hotel.id, replace(hotel, order=rail.order))

    locked = client.get(f"/api/reimbursements/drafts/{draft_id}")
    assert locked.status_code == 200, locked.text
    assert [item["description"] for item in locked.json()["data"]["input"]["items"]] == saved_order

    with client.app.state.database_session_factory() as database:
        row = database.get(ReimbursementSubmission, submission_id)
        frozen_json, frozen_digest = row.form_snapshot_json, row.snapshot_sha256
        snapshot = parse_snapshot(frozen_json, expected_sha256=frozen_digest)
        assert [item.description for item in snapshot.input.items] == saved_order
        assert [item.description for item in snapshot.ordered_items] == (
            saved_order if legacy else new_order
        )

    expected_excel_order = legacy_excel_order if legacy else new_excel_order
    assert preview(5) == expected_excel_order
    assert asyncio.run(_worker(client, workflow, storage).run_once())
    assert workbook_order(storage.put_files[1].content) == expected_excel_order
    pages = PdfReader(io.BytesIO(storage.put_files[0].content)).pages
    assert [page.extract_text() for page in pages] == (
        old_pdf_order if legacy else new_pdf_order
    )
    description = next(
        item.value
        for item in workflow.created_command.form_values
        if item.component_id == "description-id"
    ).splitlines()
    assert [line.split(" ", 2)[2].split("：")[0] for line in description[:-2]] == (
        saved_order if legacy else new_order
    )
    assert description[-2].startswith("2026-09-02 出差补助 ")
    assert description[-1] == "合计：840.00"
    with client.app.state.database_session_factory() as database:
        row = database.get(ReimbursementSubmission, submission_id)
        assert row.status == "SUBMITTED"
        assert (row.form_snapshot_json, row.snapshot_sha256) == (frozen_json, frozen_digest)


@pytest.mark.parametrize("exclusion_kind", ["none", "middle", "boundaries"])
def test_submit_worker_readback_and_cleanup_are_one_durable_local_flow(
    enabled_manual_worker_client,
    exclusion_kind,
    monkeypatch,
) -> None:
    reimbursement_schema, _travel_schema, travel_type = _schemas()
    travel_schema = _itinerary_schema()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    storage = LocalStorageBoundary(auto_rename_first=True)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    with_exclusions = exclusion_kind != "none"
    periods = (
        [
            {
                "startDate": "2026-09-01",
                "startTime": "09:00",
                "endDate": "2026-09-02",
                "endTime": "09:00",
            },
            {
                "startDate": "2026-09-02",
                "startTime": "18:00",
                "endDate": "2026-09-03",
                "endTime": "18:00",
            },
        ]
        if exclusion_kind == "middle"
        else [
            {"type": "late_departure", "endDate": "2026-09-02", "endTime": "09:00"},
            {"type": "early_end", "startDate": "2026-09-03", "startTime": "09:00"},
        ]
        if exclusion_kind == "boundaries"
        else []
    )
    draft_id, source_file_ids = _persist_ready_draft(
        client,
        workflow,
        travel_type,
        excluded_periods=periods,
    )
    first_key = "11111111-1111-4111-8111-111111111111"

    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": first_key},
    )
    assert submitted.status_code == 202, submitted.text
    submission_id = submitted.json()["data"]["submissionId"]
    same_request = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": first_key},
    )
    assert same_request.status_code == 202
    assert same_request.json()["data"]["submissionId"] == submission_id

    assert asyncio.run(_worker(client, workflow, storage).run_once()) is True

    polled = client.get(f"/api/oa/reimbursements/submissions/{submission_id}")
    assert polled.status_code == 200, polled.text
    assert {
        "submissionId": submission_id,
        "status": ReimbursementSubmissionStatus.SUBMITTED.value,
        "processInstanceId": OA_INSTANCE_ID,
        "businessId": OA_BUSINESS_ID,
    }.items() <= polled.json()["data"].items(), polled.text
    refreshed = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 999},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "22222222-2222-4222-8222-222222222222",
        },
    )
    assert refreshed.status_code == 202, refreshed.text
    assert refreshed.json()["data"]["submissionId"] == submission_id
    assert workflow.create_calls == 1

    assert workflow.created_command is not None
    assert workflow.created_command.originator_user_id == PERSONAL_ACTOR.user_id
    assert workflow.created_command.department_id == int(PERSONAL_ACTOR.department_id)
    assert {field.component_id for field in workflow.created_command.form_values} == set(
        MAPPINGS.values()
    )
    attachment_field = workflow.created_command.form_values[-1]
    assert attachment_field.component_type == "DDAttachment"
    attachment_values = json.loads(attachment_field.value)
    assert [item["fileId"] for item in attachment_values] == [
        "remote-file-0",
        "remote-file-1",
    ]
    assert attachment_values[0]["fileName"] == (
        storage.put_files[0].file_name.removesuffix(".pdf") + "(1).pdf"
    )
    assert attachment_values[-1]["fileName"].endswith(".xlsx")
    assert len(storage.put_files) == 2
    assert storage.put_files[0].file_name.startswith("票据汇总-开发测试用户-")
    bundle_pages = PdfReader(io.BytesIO(storage.put_files[0].content)).pages
    assert len(bundle_pages) == 2
    assert bundle_pages[0].extract_text() == "Invoice"
    workbook = load_workbook(io.BytesIO(storage.put_files[-1].content))
    subsidy_rows = [row for row in workbook.active.iter_rows() if row[1].value == "出差补助"]
    assert len(subsidy_rows) == 1
    assert subsidy_rows[0][6].value == {"none": 300, "middle": 200, "boundaries": 150}[
        exclusion_kind
    ]
    if with_exclusions:
        if exclusion_kind == "middle":
            detail_lines = [
                "9/1上午—9/1上午，0.5天",
                "9/2上午—9/2下午，1天",
                "9/3下午—9/3下午，0.5天",
                "2天 × 100元/天 = 200元",
            ]
        else:
            detail_lines = [
                "9/2上午—9/3上午，1.5天",
                "1.5天 × 100元/天 = 150元",
            ]
        oa_descriptions = [item.value for item in workflow.created_command.form_values]
        assert subsidy_rows[0][3].value == "\n".join(detail_lines)
        first_day, days = (1, "2") if exclusion_kind == "middle" else (2, "1.5")
        assert any(
            f"2026-09-03 出差补助 2026/9/{first_day}—2026/9/3，计补{days}天" in description
            for description in oa_descriptions
        )
        assert subsidy_rows[0][2].value == "2026/9/3"

    with client.app.state.database_session_factory() as database:
        submission = database.get(ReimbursementSubmission, submission_id)
        uploads = database.scalars(
            select(ReimbursementUpload)
            .where(ReimbursementUpload.submission_id == submission_id)
            .order_by(ReimbursementUpload.sort_order)
        ).all()
        assert submission is not None
        assert submission.snapshot_version == 13
        frozen = json.loads(submission.form_snapshot_json)
        assert "oaInitiator" not in frozen
        if with_exclusions:
            assert frozen["subsidy"]["excludedDays"] == (
                "1.0" if exclusion_kind == "middle" else "1.5"
            )
            assert frozen["input"]["trip"]["excludedPeriods"] == periods
        assert submission.status == ReimbursementSubmissionStatus.SUBMITTED.value
        assert submission.approval_url.startswith("dingtalk://dingtalkclient/action/openapp?")
        assert [item.role for item in uploads] == [
            ReimbursementUploadRole.GENERATED_PDF.value,
            ReimbursementUploadRole.GENERATED_EXCEL.value,
        ]
        assert [item.sort_order for item in uploads] == [0, 1]
        assert uploads[0].file_name == (
            storage.put_files[0].file_name.removesuffix(".pdf") + "(1).pdf"
        )
        assert all(item.source_draft_file_id is None for item in uploads)
        assert {item.upload_status for item in uploads} == {ReimbursementUploadStatus.LINKED.value}
        assert {item.local_status for item in uploads} == {
            ReimbursementUploadLocalStatus.READY.value
        }
        local_paths = tuple(
            client.app.state.reimbursement_staging.root / item.local_storage_key for item in uploads
        )
        assert all(path.is_file() for path in local_paths)
        first_upload = min(uploads, key=lambda upload: upload.id).local_storage_key
        first_source = database.get(ReimbursementDraftFile, min(source_file_ids)).storage_key

    if not with_exclusions:
        staging = client.app.state.reimbursement_staging
        delete = staging.delete
        attempted = []

        def fail_first_in_each_scan(storage_key, **kwargs):
            attempted.append(storage_key)
            if storage_key in {first_upload, first_source}:
                raise OSError("synthetic persistent cleanup failure")
            return delete(storage_key, **kwargs)

        maintenance = LinkedLocalFileMaintenance(
            corp_id=client.app.state.settings.dingtalk_corp_id,
            session_factory=client.app.state.database_session_factory, staging=staging,
        )
        with monkeypatch.context() as failure:
            failure.setattr(staging, "delete", fail_first_in_each_scan)
            other_maintenance = LinkedLocalFileMaintenance(
                corp_id="corp-other",
                session_factory=client.app.state.database_session_factory, staging=staging,
            )
            assert asyncio.run(other_maintenance.release_linked_local_files(limit=1)) == 0
            assert not attempted
            assert asyncio.run(maintenance.release_linked_local_files(limit=1)) == 0
            assert attempted == [first_upload, first_source]
            # Both scans and both finalizations must allow API coroutines to run
            # even when a synchronous SQLite statement has to wait for a lock.
            loop_queries = []
            with client.app.state.database_session_factory() as database:
                engine = database.get_bind()

            def observe_sql(*_args):
                try:
                    loop_queries.append(asyncio.get_running_loop())
                except RuntimeError:
                    pass

            event.listen(engine, "before_cursor_execute", observe_sql)
            try:
                assert asyncio.run(maintenance.release_linked_local_files(limit=1)) == 2
                assert not loop_queries
            finally:
                event.remove(engine, "before_cursor_execute", observe_sql)
            assert not {first_upload, first_source}.intersection(attempted[2:])

    assert asyncio.run(_worker(client, workflow, storage).run_once()) is False

    with client.app.state.database_session_factory() as database:
        uploads = database.scalars(
            select(ReimbursementUpload)
            .where(ReimbursementUpload.submission_id == submission_id)
            .order_by(ReimbursementUpload.sort_order)
        ).all()
        sources = tuple(database.get(ReimbursementDraftFile, item) for item in source_file_ids)
        assert {item.upload_status for item in uploads} == {ReimbursementUploadStatus.LINKED.value}
        assert {item.local_status for item in uploads} == {
            ReimbursementUploadLocalStatus.DELETED.value
        }
        assert all(source is not None for source in sources)
        assert {source.file_status for source in sources if source is not None} == {
            ReimbursementDraftFileStatus.PURGED.value
        }
        assert all(source.purged_at is not None for source in sources if source is not None)
    assert all(not path.exists() for path in local_paths)
    assert workflow.create_calls == 1


def test_lease_expiring_while_waiting_to_renew_prevents_put_until_restart(
    enabled_manual_worker_client, monkeypatch,
):
    client = enabled_manual_worker_client
    reimbursement, travel, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(
        client, workflow, travel_type, subsidy_only=True, with_materials=False,
    )
    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit", json={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "57575757-5757-4757-8757-575757575756"},
    )
    assert response.status_code == 202, response.text
    status_url = f"/api/oa/reimbursements/submissions/{response.json()['data']['submissionId']}"
    tick = utc_now()
    wall_clock = tick
    monkeypatch.setattr(oa_submission_state, "utc_now", lambda: wall_clock)
    monkeypatch.setattr(reimbursement_submission_uploads, "utc_now", lambda: wall_clock)

    class DelayedRenewal(LocalStorageBoundary):
        async def put_prepared_upload(self, **kwargs):
            nonlocal wall_clock
            wall_clock = tick + timedelta(seconds=181)
            await super().put_prepared_upload(**kwargs)

    delayed = DelayedRenewal()
    assert asyncio.run(_worker(client, workflow, delayed, clock=lambda: tick).run_once())
    assert delayed.put_files == [] and delayed.commit_calls == 0
    assert workflow.create_calls == 0
    storage = LocalStorageBoundary()
    worker = _worker(client, workflow, storage, clock=lambda: wall_clock)
    assert not asyncio.run(worker.run_once())
    assert client.get(status_url).json()["data"]["status"] == "FAILED_RETRYABLE"
    wall_clock += timedelta(seconds=10)
    assert asyncio.run(worker.run_once())
    assert client.get(status_url).json()["data"]["status"] == "SUBMITTED"
    assert len(storage.put_files) == storage.commit_calls == workflow.create_calls == 1


@pytest.mark.parametrize("refresh_ticket", [False, True])
def test_slow_signed_put_retry_renews_the_lease_before_reusing_or_replacing_the_ticket(
    enabled_manual_worker_client, monkeypatch, refresh_ticket,
) -> None:
    client = enabled_manual_worker_client
    reimbursement, travel, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(
        client, workflow, travel_type, subsidy_only=True, with_materials=False,
    )
    submitted = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit", json={"expectedRevision": 4},
        headers={"X-CSRF-Token": csrf, "Idempotency-Key": "57575757-5757-4757-8757-575757575757"},
    )
    assert submitted.status_code == 202, submitted.text
    status_url = f"/api/oa/reimbursements/submissions/{submitted.json()['data']['submissionId']}"
    now = utc_now()
    elapsed = 0
    calls = []

    def clock():
        return now + timedelta(seconds=elapsed)

    def upstream(request):
        nonlocal elapsed
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"accessToken": "synthetic-token"})
        if request.url.path.endswith("/spaces/infos/query"):
            return httpx.Response(200, json={"success": True, "result": {"spaceId": "space-1"}})
        if request.url.path.endswith("/files/uploadInfos/query"):
            if calls:
                elapsed += 65
            calls.append("ticket")
            return httpx.Response(200, json=upload_info_payload(
                expiration_seconds=100 if refresh_ticket and len(calls) == 1 else 900,
            ))
        assert request.url.path.endswith("/files/commit")
        calls.append("commit")
        body = json.loads(request.content)
        return httpx.Response(200, json=dentry_payload(
            name=body["name"], size=body["option"]["size"],
        ))

    def put(request):
        nonlocal elapsed
        assert request.method == "PUT"
        calls.append("put")
        if calls.count("put") == 1:
            elapsed += 120
            raise httpx.ReadTimeout("synthetic timeout", request=request)
        elapsed += 65
        return httpx.Response(200)

    monkeypatch.setattr(oa_submission_state, "utc_now", clock)
    monkeypatch.setattr(reimbursement_submission_uploads, "utc_now", clock)
    settings = client.app.state.settings
    api = DingTalkOpenAPIClient(settings, transport=httpx.MockTransport(upstream))
    storage = DingTalkStorageClient(
        api, settings, upload_transport=httpx.MockTransport(put),
        sleep=no_sleep, clock=lambda: elapsed,
    )
    worker = _worker(client, workflow, storage, clock=clock, lease_seconds=180)

    async def process():
        try:
            assert await worker.run_once()
        finally:
            await storage.close()
            await api.close()

    asyncio.run(process())
    assert client.get(status_url).json()["data"]["status"] == "SUBMITTED"
    assert calls == ["ticket", "put", *(["ticket"] if refresh_ticket else []), "put", "commit"]
    assert workflow.create_calls == 1


def test_transient_put_failure_retries_on_a_later_worker_claim(
    enabled_manual_worker_client,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    storage = LocalStorageBoundary(auto_rename_first=True, reject_put_at=2)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _source_file_ids = _persist_ready_draft(client, workflow, travel_type)
    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "33333333-3333-4333-8333-333333333333",
        },
    )
    assert response.status_code == 202, response.text
    submission_id = response.json()["data"]["submissionId"]
    clock_value = [utc_now()]
    worker = _worker(client, workflow, storage, clock=lambda: clock_value[0])

    assert asyncio.run(worker.run_once()) is True

    with client.app.state.database_session_factory() as database:
        submission = database.get(ReimbursementSubmission, submission_id)
        uploads = database.scalars(
            select(ReimbursementUpload)
            .where(ReimbursementUpload.submission_id == submission_id)
            .order_by(ReimbursementUpload.sort_order)
        ).all()
        assert submission is not None
        assert [item.upload_status for item in uploads] == [
            ReimbursementUploadStatus.COMMITTED.value,
            ReimbursementUploadStatus.PUTTING.value,
        ]
        assert uploads[0].file_name == (
            storage.put_files[0].file_name.removesuffix(".pdf") + "(1).pdf"
        )
        assert uploads[1].put_started_at is not None
        assert uploads[1].commit_started_at is None
        assert submission.status == ReimbursementSubmissionStatus.FAILED_RETRYABLE.value
    assert workflow.create_calls == 0

    clock_value[0] += timedelta(seconds=10)
    assert asyncio.run(worker.run_once()) is True

    polled = client.get(f"/api/oa/reimbursements/submissions/{submission_id}")
    assert polled.status_code == 200
    assert polled.json()["data"]["status"] == ReimbursementSubmissionStatus.SUBMITTED.value
    assert storage.commit_calls == 2
    assert storage.put_files[0].file_name.startswith("票据汇总-开发测试用户-")
    assert storage.put_files[1].file_name == storage.put_files[2].file_name
    assert storage.put_files[1].file_name.endswith(".xlsx")
    assert [(item.file_id, item.file_name) for item in storage.probed] == [
        ("remote-file-0", storage.put_files[0].file_name.removesuffix(".pdf") + "(1).pdf")
    ]
    assert workflow.create_calls == 1


def test_resume_generation_keeps_existing_pdf_without_duplicate_generation(
    enabled_manual_worker_client, monkeypatch
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    storage = LocalStorageBoundary()
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, sources = _persist_ready_draft(client, workflow, travel_type)
    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "77777777-7777-4777-8777-777777777777",
        },
    )
    assert response.status_code == 202, response.text
    submission_id = response.json()["data"]["submissionId"]
    original_excel = SnapshotSubmissionMaterializer.generate_excel
    original_bundle = SnapshotSubmissionMaterializer.generate_bundle
    calls = {"pdf": 0, "excel": 0}

    def generate_bundle(self, job):
        calls["pdf"] += 1
        return original_bundle(self, job)

    def generate_excel(self, job):
        calls["excel"] += 1
        if calls["excel"] == 1:
            raise ApiError("REIMBURSEMENT_STAGING_UNAVAILABLE", "temporary failure", 503)
        return original_excel(self, job)

    def forbid_api_process_write(*_args, **_kwargs):
        pytest.fail("submission PDF must be serialized in an isolated worker")

    monkeypatch.setattr("pypdf.PdfWriter.write", forbid_api_process_write)
    monkeypatch.setattr(SnapshotSubmissionMaterializer, "generate_bundle", generate_bundle)
    monkeypatch.setattr(SnapshotSubmissionMaterializer, "generate_excel", generate_excel)
    now = [utc_now()]
    worker = _worker(client, workflow, storage, clock=lambda: now[0])
    assert asyncio.run(worker.run_once())
    with client.app.state.database_session_factory() as database:
        upload = database.scalar(
            select(ReimbursementUpload).where(ReimbursementUpload.submission_id == submission_id)
        )
        assert upload is not None and upload.role == "GENERATED_PDF"
        pdf_id = upload.id
        assert {database.get(ReimbursementDraftFile, source).file_status for source in sources} == {
            ReimbursementDraftFileStatus.ACTIVE.value
        }
    now[0] += timedelta(seconds=10)
    assert asyncio.run(worker.run_once())
    assert calls == {"pdf": 1, "excel": 2}
    assert len(storage.put_files) == 2
    assert workflow.create_calls == 1
    with client.app.state.database_session_factory() as database:
        upload = database.get(ReimbursementUpload, pdf_id)
        assert upload is not None and upload.upload_status == "LINKED"


@pytest.mark.parametrize("missing", [False, True])
def test_preview_and_submission_report_the_same_repair_before_lock(
    enabled_manual_worker_client, missing,
):
    reimbursement, travel, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement, travel)
    client = enabled_manual_worker_client
    headers = {
        "X-CSRF-Token": str(mock_login(client)["csrfToken"]),
        "Idempotency-Key": "44444444-4444-4444-8444-444444444444",
    }
    draft_id, sources = _persist_ready_draft(client, workflow, travel_type)
    with client.app.state.database_session_factory() as database:
        source = database.get(ReimbursementDraftFile, sources[0])
        path = client.app.state.reimbursement_staging.root / source.storage_key
        before = database.get(ReimbursementDraft, draft_id).input_json
    original = path.read_bytes()
    if missing:
        path.unlink()
    else:
        path.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))

    base = f"/api/reimbursements/drafts/{draft_id}"
    submit = f"/api/oa/reimbursements/{draft_id}/submit"
    for url in (f"{base}/attachment-preview/bundle", submit):
        response = client.post(url, headers=headers, json={"expectedRevision": 4})
        assert response.status_code == 409, response.text
        error = response.json()["error"]
        assert error["code"] == "REIMBURSEMENT_DRAFT_FILE_CHANGED"
        assert ("先删除" if missing else "联系管理员") in error["message"]
        assert ("删除" in error["message"]) == missing

    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft.revision == 4 and draft.input_json == before
        assert draft.status == "REVIEW_READY" and draft.locked_at is None
        assert database.get(ReimbursementDraftFile, sources[0]).file_status == "ACTIVE"
        assert database.query(ReimbursementSubmission).count() == 0
    path.write_bytes(original)
    retry = client.post(submit, headers=headers, json={"expectedRevision": 4})
    assert retry.status_code == 202, retry.text
    assert workflow.create_calls == 0


@pytest.mark.parametrize(
    ("damage", "expected_error_code"),
    (
        ("missing", "REIMBURSEMENT_LOCAL_FILE_MISSING"),
        ("corrupt", "REIMBURSEMENT_LOCAL_FILE_CHANGED"),
        ("timeout", "REIMBURSEMENT_BUNDLE_TIMEOUT"),
    ),
)
def test_bundle_failure_stops_before_any_remote_upload(
    enabled_manual_worker_client,
    monkeypatch,
    damage: str,
    expected_error_code: str,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    storage = LocalStorageBoundary(auto_rename_first=True)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _source_file_ids = _persist_ready_draft(client, workflow, travel_type)
    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": (
                "44444444-4444-4444-8444-444444444444"
                if damage == "missing"
                else "44444444-4444-4444-8444-444444444445"
            ),
        },
    )
    assert response.status_code == 202, response.text
    submission_id = response.json()["data"]["submissionId"]

    with client.app.state.database_session_factory() as database:
        damaged = database.get(ReimbursementDraftFile, _source_file_ids[1])
        assert damaged is not None
        if damage == "timeout":
            monkeypatch.setattr(oa_submission_materials, "BUNDLE_TIMEOUT_SECONDS", 0.001)
        elif damage == "missing":
            assert client.app.state.reimbursement_staging.delete(
                damaged.storage_key,
                expected_size=damaged.size_bytes,
                expected_sha256=damaged.sha256,
            )
        else:
            damaged_path = client.app.state.reimbursement_staging.root / damaged.storage_key
            damaged_path.write_bytes(b"corrupted locked attachment")

    if damage != "timeout":
        preview = client.get(
            f"/api/reimbursements/drafts/{draft_id}/files/{_source_file_ids[1]}/content"
        )
        assert preview.status_code == 409, preview.text
        error = preview.json()["error"]
        assert error["code"] == "REIMBURSEMENT_DRAFT_FILE_CHANGED"
        assert "联系管理员" in error["message"] and "删除" not in error["message"]

    worker = _worker(client, workflow, storage)
    assert asyncio.run(worker.run_once()) is True

    with client.app.state.database_session_factory() as database:
        submission = database.get(ReimbursementSubmission, submission_id)
        uploads = database.scalars(
            select(ReimbursementUpload)
            .where(ReimbursementUpload.submission_id == submission_id)
            .order_by(ReimbursementUpload.sort_order)
        ).all()
        assert submission is not None
        assert submission.status == ReimbursementSubmissionStatus.FAILED_FINAL.value
        assert uploads == []
        assert submission.last_error_code == expected_error_code
        if damage != "timeout":
            assert "联系管理员" in submission.last_error_message
            assert "删除" not in submission.last_error_message
    assert storage.recycled == []
    assert storage.put_files == []
    assert workflow.create_calls == 0
    first_round = (len(storage.put_files), storage.commit_calls, len(storage.recycled))

    assert asyncio.run(worker.run_once()) is False
    assert (len(storage.put_files), storage.commit_calls, len(storage.recycled)) == first_round


def test_unknown_second_commit_never_cleans_or_retries_remote_files(
    enabled_manual_worker_client,
) -> None:
    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    storage = LocalStorageBoundary(unknown_commit_at=2)
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _source_file_ids = _persist_ready_draft(client, workflow, travel_type)
    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "55555555-5555-4555-8555-555555555555",
        },
    )
    assert response.status_code == 202, response.text
    submission_id = response.json()["data"]["submissionId"]
    worker = _worker(client, workflow, storage)

    assert asyncio.run(worker.run_once()) is True

    with client.app.state.database_session_factory() as database:
        submission = database.get(ReimbursementSubmission, submission_id)
        uploads = database.scalars(
            select(ReimbursementUpload)
            .where(ReimbursementUpload.submission_id == submission_id)
            .order_by(ReimbursementUpload.sort_order)
        ).all()
        assert submission is not None
        assert submission.status == ReimbursementSubmissionStatus.MANUAL_REVIEW.value
        assert [item.upload_status for item in uploads] == [
            ReimbursementUploadStatus.COMMITTED.value,
            ReimbursementUploadStatus.COMMIT_UNCERTAIN.value,
        ]
    assert storage.recycled == []
    assert workflow.create_calls == 0
    first_round = (len(storage.put_files), storage.commit_calls)

    assert asyncio.run(worker.run_once()) is False
    assert (len(storage.put_files), storage.commit_calls) == first_round
    assert storage.recycled == []


def test_worker_restart_preserves_a_definitively_rejected_attachment_commit(
    enabled_manual_worker_client, monkeypatch,
) -> None:
    class StoppedWorker(BaseException):
        pass

    class RejectSecondCommit(LocalStorageBoundary):
        async def commit_prepared_upload(self, *, prepared):
            if self.commit_calls:
                self.commit_calls += 1
                raise DingTalkStorageCommitRejected("DINGTALK_IP_NOT_ALLOWED")
            return await super().commit_prepared_upload(prepared=prepared)

    reimbursement_schema, travel_schema, travel_type = _schemas()
    workflow = LocalWorkflowBoundary(reimbursement_schema, travel_schema)
    storage = RejectSecondCommit()
    client = enabled_manual_worker_client
    csrf = str(mock_login(client)["csrfToken"])
    draft_id, _ = _persist_ready_draft(client, workflow, travel_type)
    response = client.post(
        f"/api/oa/reimbursements/{draft_id}/submit",
        json={"expectedRevision": 4},
        headers={
            "X-CSRF-Token": csrf,
            "Idempotency-Key": "55555555-5555-4555-8555-555555555556",
        },
    )
    assert response.status_code == 202, response.text
    submission_id = response.json()["data"]["submissionId"]
    now = [utc_now()]
    checkpoint_rejection = DatabaseSubmissionState.mark_upload_retryable

    def stop_after_checkpoint(state, *args, **kwargs):
        checkpoint_rejection(state, *args, **kwargs)
        raise StoppedWorker

    with monkeypatch.context() as patch:
        patch.setattr(DatabaseSubmissionState, "mark_upload_retryable", stop_after_checkpoint)
        with pytest.raises(StoppedWorker):
            asyncio.run(_worker(client, workflow, storage, clock=lambda: now[0]).run_once())

    with client.app.state.database_session_factory() as database:
        submission = database.get(ReimbursementSubmission, submission_id)
        assert submission.status == ReimbursementSubmissionStatus.UPLOADING.value
        uploads = database.scalars(
            select(ReimbursementUpload)
            .where(ReimbursementUpload.submission_id == submission_id)
            .order_by(ReimbursementUpload.sort_order)
        ).all()
        assert [upload.upload_status for upload in uploads] == ["COMMITTED", "PENDING"]
        assert uploads[1].last_error_code == "DINGTALK_IP_NOT_ALLOWED"

    now[0] += timedelta(minutes=4)
    assert asyncio.run(_worker(client, workflow, storage, clock=lambda: now[0]).run_once())
    result = client.get(f"/api/oa/reimbursements/submissions/{submission_id}")
    assert result.status_code == 200, result.text
    final = result.json()["data"]
    assert final["status"] == "FAILED_FINAL"
    assert final["error"]["code"] == "DINGTALK_IP_NOT_ALLOWED"
    assert "白名单" in final["error"]["message"]
    assert final["error"]["requestId"].startswith("oa-")
    assert storage.commit_calls == 2
    assert len(storage.put_files) == 2
    assert storage.recycled == storage.committed
    assert workflow.create_calls == 0


def test_enabled_worker_lifespan_starts_and_stops_cleanly(
    settings_factory,
    monkeypatch,
) -> None:
    settings = settings_factory(
        dingtalk_oa_worker_enabled=True,
        dingtalk_oa_worker_poll_interval_seconds=0.1,
    )
    application = create_test_app(settings)
    lifecycle: list[str] = []

    async def observe_worker_lifecycle(stop: asyncio.Event) -> None:
        lifecycle.append("started")
        await stop.wait()
        lifecycle.append("stopped")

    monkeypatch.setattr(
        application.state.oa_reimbursement_worker,
        "run",
        observe_worker_lifecycle,
    )

    with TestClient(application) as client:
        assert client.get("/api/health").status_code == 200
        assert application.state.oa_reimbursement_worker is not None
        assert lifecycle == ["started"]

    assert lifecycle == ["started", "stopped"]


def test_credentialed_lifespan_does_not_start_worker_without_explicit_opt_in(
    settings_factory,
    monkeypatch,
) -> None:
    settings = settings_factory()
    assert settings.dingtalk_client_id
    assert settings.dingtalk_client_secret
    assert settings.dingtalk_oa_worker_enabled is False
    application = create_test_app(settings)
    lifecycle: list[str] = []

    async def observe_worker_lifecycle(_stop: asyncio.Event) -> None:
        lifecycle.append("started")

    monkeypatch.setattr(
        application.state.oa_reimbursement_worker,
        "run",
        observe_worker_lifecycle,
    )

    with TestClient(application) as client:
        assert client.get("/api/health").status_code == 200
        assert lifecycle == []

    assert lifecycle == []
