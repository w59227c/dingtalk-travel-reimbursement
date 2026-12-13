from __future__ import annotations

import hashlib
import hmac
import json
import re
from collections.abc import Sequence
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path
from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    ValidationError,
    field_serializer,
    model_validator,
)
from pydantic.alias_generators import to_camel
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import ApiError
from app.domain.categories import CATEGORY_BY_ID, ExpenseCategory
from app.domain.expenses import (
    ExpenseTotals,
    calculate_expense_totals,
    expense_output_sort_key,
)
from app.domain.money import money_string
from app.domain.reimbursement_proofs import payment_proof_category, payment_proof_required
from app.domain.subsidy import (
    AdjustmentType,
    SubsidyCalculation,
    TripType,
    calculate_subsidy,
    validate_non_overlapping_exclusions,
)
from app.integrations.dingtalk.storage import ApprovalAttachment
from app.integrations.dingtalk.workflow import (
    CreateProcessInstanceCommand,
    CreateWorkflowFormValue,
    FormOption,
    FormSchema,
    form_schema_from_dict,
    serialize_create_process_instance_command,
)
from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementDraftFileRole,
    ReimbursementDraftRelatedApproval,
    ReimbursementDraftStatus,
    ReimbursementOcrStatus,
    ReimbursementSubmission,
    ReimbursementUploadRole,
    utc_now,
)
from app.schemas.expenses import TripInput, TripPurpose
from app.schemas.primitives import DecimalString, MinuteTime, StrictCalendarDate
from app.schemas.reimbursements import (
    ReimbursementDraftExpenseItemInput,
    ReimbursementDraftInput,
)
from app.services.excel_generator import (
    XLSX_MEDIA_TYPE,
    ExcelGenerationInput,
    ResolvedProject,
    build_download_filename,
    sanitize_filename_component,
)
from app.services.general_reimbursement import (
    GENERAL_FIELD_SPECS,
    general_options,
    get_general_catalog,
    schema_bindings,
    subject_category,
)
from app.services.oa_template_compatibility import schema_contract_fingerprint
from app.services.oa_template_profiles import (
    REIMBURSEMENT_LOGICAL_FIELD_SPECS,
    OaTemplateCatalogContract,
    TravelTemplateContract,
    require_submission_ready_catalog,
)
from app.services.reimbursement_drafts import (
    CatalogBinding,
    DraftActor,
    complete_expense_items,
    express_description,
    require_confirmed_subsidy_edits,
    require_draft_catalog_binding,
    require_owned_draft,
    validate_and_calculate_input,
)
from app.services.reimbursement_evidence import (
    apply_ocr_evidence,
    draft_originals,
    validate_draft_file_references,
    verify_draft_originals,
)
from app.services.reimbursement_ocr_state import recover_stale_running_ocr
from app.services.reimbursement_staging import ReimbursementStaging
from app.services.subsidy_calculation import (
    calculate_trip_subsidies,
    merge_overlapping_subsidy_trips,
    request_trips,
    require_legacy_trip_coverage,
    require_travel_dates,
    subsidy_purpose_for_travel_type,
)
from app.services.subsidy_description import (
    CURRENT_ATTENDANCE_DESCRIPTION_FORMAT,
    CURRENT_SUBSIDY_DESCRIPTION_FORMAT,
    AttendanceDescriptionFormat,
    MonthlyAttendanceDescriptionFormat,
    SubsidyDescriptionFormat,
    subsidy_explanation,
    summarize_subsidies,
)
from app.services.travel_approvals import (
    TravelCategory,
    source_travel_type_label,
    travel_source_component_id,
)

SNAPSHOT_VERSION = 11
_MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024
_SIGNED_INT64_MAX = 9_223_372_036_854_775_807
_SHA256_PATTERN = re.compile(r"^[0-9a-f]{64}$")
_POSITIVE_DECIMAL_IDENTIFIER = re.compile(r"^[1-9]\d{0,18}$")
_OA_LOGICAL_KEYS = tuple(item.key for item in REIMBURSEMENT_LOGICAL_FIELD_SPECS if item.required)
_OA_IDENTITY_KEYS = tuple(
    item.key for item in REIMBURSEMENT_LOGICAL_FIELD_SPECS if not item.required
)
_OA_VALUE_KEYS = _OA_LOGICAL_KEYS[:-1]
_ATTACHMENTS_KEY = _OA_LOGICAL_KEYS[-1]

ShortText = Annotated[str, StringConstraints(min_length=1, max_length=255)]
LongText = Annotated[str, StringConstraints(min_length=1, max_length=2048)]
Sha256Text = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
PositiveInt = Annotated[int, Field(strict=True, gt=0)]
NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]


class _SnapshotModel(BaseModel):
    model_config = ConfigDict(
        alias_generator=to_camel,
        extra="forbid",
        frozen=True,
        populate_by_name=True,
    )


class SnapshotOaInitiator(_SnapshotModel):
    user_id: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    union_id: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    department_id: Annotated[str, StringConstraints(min_length=1, max_length=128)]


class SnapshotIdentity(SnapshotOaInitiator):
    corp_id: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    name: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    department_name: ShortText
    microapp_agent_id: PositiveInt


class SnapshotOption(_SnapshotModel):
    value: LongText
    label: LongText
    key: Annotated[str, StringConstraints(min_length=1, max_length=255)] | None = None


class SnapshotTemplateField(_SnapshotModel):
    logical_key: ShortText
    component_id: Annotated[str, StringConstraints(min_length=1, max_length=512)]
    component_type: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    name: ShortText
    biz_alias: ShortText | None = None


class SnapshotTravelProfile(_SnapshotModel):
    profile_key: Annotated[str, StringConstraints(min_length=1, max_length=64)]
    display_name: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    process_code: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    schema_fingerprint: Sha256Text
    schema_contract_fingerprint: Sha256Text | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    schema_contract_version: Literal[2] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    start_date_component_id: Annotated[str, StringConstraints(min_length=1, max_length=512)]
    end_date_component_id: Annotated[str, StringConstraints(min_length=1, max_length=512)]
    travel_type_option: SnapshotOption
    company_component_id: str | None = None
    budget_code_component_id: str | None = None
    travel_type_component_id: str | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    travel_type_mappings: dict[str, SnapshotOption] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    @model_validator(mode="after")
    def validate_contract_version(self) -> SnapshotTravelProfile:
        if self.schema_contract_version is not None and self.schema_contract_fingerprint is None:
            raise ValueError("versioned travel contract requires a structural fingerprint")
        return self


class SnapshotTemplate(_SnapshotModel):
    config_version: PositiveInt
    process_code: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    template_name: ShortText
    schema_fingerprint: Sha256Text
    schema_canonical_json: Annotated[
        str,
        StringConstraints(min_length=2, max_length=2 * 1024 * 1024),
    ]
    fields: tuple[SnapshotTemplateField, ...]
    travel_profiles: tuple[SnapshotTravelProfile, ...]


class SnapshotProject(_SnapshotModel):
    mode: Literal["selected", "manual"]
    selected_id: PositiveInt | None = None
    manual_text: LongText | None = None
    display_text: LongText
    filename_component: Annotated[str, StringConstraints(min_length=1, max_length=255)]

    @model_validator(mode="after")
    def validate_source(self) -> SnapshotProject:
        if self.mode == "selected" and (self.selected_id is None or self.manual_text is not None):
            raise ValueError("selected projects require only selectedId")
        if self.mode == "manual" and (self.manual_text is None or self.selected_id is not None):
            raise ValueError("manual projects require only manualText")
        return self


class SnapshotExcludedPeriod(_SnapshotModel):
    adjustment_type: AdjustmentType = Field(
        default=AdjustmentType.TEMPORARY_ABSENCE,
        alias="type",
        exclude_if=lambda value: value == AdjustmentType.TEMPORARY_ABSENCE,
    )
    start_date: StrictCalendarDate | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    start_time: MinuteTime | None = Field(default=None, exclude_if=lambda value: value is None)
    end_date: StrictCalendarDate | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    end_time: MinuteTime | None = Field(default=None, exclude_if=lambda value: value is None)

    @field_serializer("start_time", "end_time", when_used="json")
    def serialize_minute_time(self, value: object) -> str:
        return value.strftime("%H:%M") if value is not None else None


class SnapshotTrip(_SnapshotModel):
    trip_type: TripPurpose
    related_approval_id: ShortText | None = None
    start_date: StrictCalendarDate
    start_time: MinuteTime
    end_date: StrictCalendarDate
    end_time: MinuteTime
    policy_confirmed: bool
    attendance_dates: tuple[StrictCalendarDate, ...] | None = Field(
        default=None,
        max_length=3660,
        exclude_if=lambda value: value is None,
    )
    excluded_periods: tuple[SnapshotExcludedPeriod, ...] = Field(
        default=(),
        exclude_if=lambda value: not value,
    )
    confirmed_effective_days: DecimalString | None = None
    no_subsidy_exception: bool
    manual_subsidy_amount: DecimalString | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )

    @field_serializer("start_time", "end_time", when_used="json")
    def serialize_minute_time(self, value: object) -> str:
        return value.strftime("%H:%M")


class SnapshotExpenseItem(_SnapshotModel):
    category: ExpenseCategory
    subject_value: Annotated[str, StringConstraints(min_length=1, max_length=500)] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    welfare_type: Literal["express", "other"] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    waybill_file_ids: tuple[ShortText, ...] = Field(default=(), exclude_if=lambda value: not value)
    date: StrictCalendarDate
    display_date: Annotated[str, StringConstraints(min_length=1, max_length=100)]
    description: Annotated[str, StringConstraints(min_length=1, max_length=500)]
    amount: DecimalString
    receipt_count: Annotated[int, Field(strict=True, ge=1, le=10_000)]
    source_file_id: Annotated[str, StringConstraints(min_length=1, max_length=36)] | None = None
    itinerary_file_ids: tuple[
        Annotated[str, StringConstraints(min_length=1, max_length=36)], ...
    ] = ()
    requires_itinerary: bool = False
    payment_proof_file_ids: tuple[
        Annotated[str, StringConstraints(min_length=1, max_length=36)], ...
    ] = ()
    hotel_bill_file_ids: tuple[
        Annotated[str, StringConstraints(min_length=1, max_length=36)], ...
    ] = ()
    receipt_attachment_file_ids: tuple[
        Annotated[str, StringConstraints(min_length=1, max_length=36)], ...
    ] = Field(default=(), exclude_if=lambda value: not value)
    rail_type: Literal["high_speed", "emu", "regular", "unknown"] = "unknown"
    transport_type: Literal["ride_hailing", "taxi", "rail", "hotel", "other"] | None = None
    original_currency: Annotated[str, StringConstraints(pattern=r"^[A-Z]{3}$")] | None = None
    original_amount: DecimalString | None = None
    cny_amount_confirmed: bool = False
    requires_cny_confirmation: bool = False


class SnapshotInput(_SnapshotModel):
    ocr_disposition_version: Literal[1]
    company_value: LongText
    budget_code_value: LongText
    project: SnapshotProject
    trip: SnapshotTrip | None
    trips: tuple[SnapshotTrip, ...] = ()
    items: tuple[SnapshotExpenseItem, ...]
    dismissed_ocr_file_ids: tuple[
        Annotated[str, StringConstraints(min_length=1, max_length=36)], ...
    ] = ()
    # Earlier version 12 snapshots retain the exact description previously sent to DingTalk.
    general_reason: str = Field(default="", max_length=1500, exclude_if=lambda value: not value)
    general_approval_ids: tuple[ShortText, ...] = Field(
        default=(), exclude_if=lambda value: not value
    )

    @model_validator(mode="after")
    def validate_ocr_dispositions(self) -> SnapshotInput:
        source_ids = [item.source_file_id for item in self.items if item.source_file_id is not None]
        dismissed_ids = list(self.dismissed_ocr_file_ids)
        if len(source_ids) != len(set(source_ids)):
            raise ValueError("OCR source file ids must be unique")
        if len(dismissed_ids) != len(set(dismissed_ids)):
            raise ValueError("OCR dismissed file ids must be unique")
        if set(source_ids).intersection(dismissed_ids):
            raise ValueError("OCR disposition cannot be both linked and dismissed")
        return self


class SnapshotSubsidy(_SnapshotModel):
    trip_type: TripType
    calendar_days: PositiveInt
    effective_days: DecimalString
    daily_rate: DecimalString
    total: DecimalString
    related_approval_id: ShortText | None = None
    excluded_days: DecimalString | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )


class SnapshotTotals(_SnapshotModel):
    expense_total: DecimalString
    subsidy_total: DecimalString
    total_amount: DecimalString
    receipt_count: NonNegativeInt
    uppercase_amount: Annotated[str, StringConstraints(min_length=1, max_length=100)]


class SnapshotRelatedApproval(_SnapshotModel):
    sort_order: NonNegativeInt
    process_instance_id: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    profile_key: Annotated[str, StringConstraints(min_length=1, max_length=64)]
    process_code: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    catalog_config_version: PositiveInt
    schema_fingerprint: Sha256Text
    listed_from_ms: NonNegativeInt
    listed_to_ms: NonNegativeInt
    start_date: StrictCalendarDate
    end_date: StrictCalendarDate
    title: Annotated[str, StringConstraints(min_length=1, max_length=500)]
    business_id: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    instance_created_at: ShortText
    verified_at: ShortText
    originator_department_id: (
        Annotated[
            str,
            StringConstraints(min_length=1, max_length=128),
        ]
        | None
    ) = Field(default=None, exclude_if=lambda value: value is None)
    source_travel_type_value: LongText | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    source_travel_type_label: LongText | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    category_rule_version: Literal[2] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )

    def frozen_purpose(self, target_label: str) -> TripPurpose | None:
        # Older snapshots used the source value before labels were frozen,
        # and treated combined duration labels as a single duration.
        return subsidy_purpose_for_travel_type(
            target_label,
            self.source_travel_type_label or self.source_travel_type_value,
            legacy_duration=self.category_rule_version is None,
        )

    def require_current_category(
        self,
        schema: FormSchema,
        component_id: str | None,
        *,
        frozen_target_label: str,
        current_target_label: str,
    ) -> None:
        frozen = self.frozen_purpose(frozen_target_label)
        current = subsidy_purpose_for_travel_type(
            current_target_label,
            source_travel_type_label(schema, component_id, self.source_travel_type_value),
        )
        # A rename must not legitimize an old misclassification just because
        # today's target happens to match the previously charged category.
        if current != frozen or (
            self.category_rule_version is None
            and frozen != subsidy_purpose_for_travel_type(
                frozen_target_label, self.source_travel_type_label or self.source_travel_type_value
            )
        ):
            raise ApiError(
                "TRAVEL_APPROVAL_TYPE_CHANGED", "出差审批类别已变化，请重新关联后提交", 409
            )


class SnapshotOriginalFile(_SnapshotModel):
    draft_file_id: Annotated[str, StringConstraints(min_length=1, max_length=36)]
    sort_order: NonNegativeInt
    processing_role: Literal["EXPENSE_SOURCE", "ATTACHMENT_ONLY"]
    attachment_kind: Literal["itinerary", "payment_proof", "hotel_bill", "other", "waybill"] = (
        "other"
    )
    storage_key: Annotated[str, StringConstraints(min_length=1, max_length=255)]
    file_name: ShortText
    file_type: Literal["jpg", "jpeg", "png", "pdf"]
    media_type: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    size_bytes: PositiveInt
    sha256: Sha256Text
    ocr_status: Literal["NOT_REQUESTED", "COMPLETE", "FAILED"]


class SnapshotExcel(_SnapshotModel):
    template_sha256: Sha256Text
    file_name: ShortText
    file_type: Literal["xlsx"] = "xlsx"
    media_type: Literal["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"] = (
        XLSX_MEDIA_TYPE
    )


class SnapshotTravelPeriod(_SnapshotModel):
    start_date: StrictCalendarDate
    end_date: StrictCalendarDate
    duration_days: PositiveInt


class SnapshotSelections(_SnapshotModel):
    company: SnapshotOption
    budget_code: SnapshotOption
    travel_type: SnapshotOption | None = Field(default=None, exclude_if=lambda value: value is None)


class SnapshotFormValue(_SnapshotModel):
    logical_key: ShortText
    value: Annotated[str, StringConstraints(max_length=2 * 1024 * 1024)]


class SnapshotDocumentNaming(_SnapshotModel):
    submission_date: StrictCalendarDate
    sequence: PositiveInt


class ReimbursementSnapshot(_SnapshotModel):
    snapshot_version: Literal[6, 7, 8, 9, 10, 11, 12, 13] = SNAPSHOT_VERSION
    kind: Literal["travel", "general"] = Field(
        default="travel", exclude_if=lambda value: value == "travel"
    )
    document_naming: SnapshotDocumentNaming | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    draft_id: Annotated[str, StringConstraints(min_length=1, max_length=36)]
    draft_revision: PositiveInt
    identity: SnapshotIdentity
    oa_initiator: SnapshotOaInitiator | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    template: SnapshotTemplate
    selections: SnapshotSelections
    input: SnapshotInput
    subsidy: SnapshotSubsidy | None
    subsidies: tuple[SnapshotSubsidy, ...] = ()
    totals: SnapshotTotals
    travel_period: SnapshotTravelPeriod | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    related_approvals: tuple[SnapshotRelatedApproval, ...]
    original_files: tuple[SnapshotOriginalFile, ...]
    attachment_mode: Literal["excel_only", "bundle_and_excel"] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    attendance_description_format: MonthlyAttendanceDescriptionFormat | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    subsidy_description_format: SubsidyDescriptionFormat | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    detail_order: tuple[NonNegativeInt, ...] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )
    excel: SnapshotExcel
    form_values: tuple[SnapshotFormValue, ...]

    @model_validator(mode="after")
    def validate_complete_snapshot(self) -> ReimbursementSnapshot:
        _validate_snapshot_semantics(self)
        return self

    @property
    def ordered_items(self) -> tuple[SnapshotExpenseItem, ...]:
        if self.detail_order is None:
            return self.input.items
        return tuple(self.input.items[index] for index in self.detail_order)

    @property
    def approval_initiator(self) -> SnapshotOaInitiator:
        return self.oa_initiator or self.identity


@dataclass(frozen=True, slots=True)
class RelatedApprovalSource:
    sort_order: int
    process_instance_id: str
    profile_key: str
    process_code: str
    catalog_config_version: int
    schema_fingerprint: str
    listed_from_ms: int
    listed_to_ms: int
    start_date: date
    end_date: date
    title: str
    business_id: str
    instance_created_at: datetime
    verified_at: datetime
    originator_department_id: str | None = None
    source_travel_type_value: str | None = None


@dataclass(frozen=True, slots=True)
class OriginalFileSource:
    draft_file_id: str
    sort_order: int
    processing_role: str
    storage_key: str
    file_name: str
    file_type: str
    media_type: str
    size_bytes: int
    sha256: str
    ocr_status: str
    attachment_kind: str = "other"


@dataclass(frozen=True, slots=True)
class SnapshotSource:
    draft_id: str
    draft_revision: int
    identity: SnapshotIdentity
    catalog: OaTemplateCatalogContract
    draft_input: ReimbursementDraftInput
    resolved_project: ResolvedProject
    totals_data: dict[str, object]
    related_approvals: tuple[RelatedApprovalSource, ...]
    original_files: tuple[OriginalFileSource, ...]
    excel_template_sha256: str
    oa_initiator: SnapshotOaInitiator | None = None


def require_submission_revision(
    draft: ReimbursementDraft, *, expected_revision: int,
) -> None:
    if draft.revision != expected_revision:
        raise ApiError(
            "REIMBURSEMENT_DRAFT_REVISION_CONFLICT",
            "报销内容版本已更新，请刷新后重试",
            409,
        )


def total_changed_error() -> ApiError:
    return ApiError(
        "REIMBURSEMENT_TOTAL_CHANGED",
        "报销金额已更新，请重新计算并核对最新金额后提交",
        409,
    )


def require_current_travel_template(
    database: Session, draft: ReimbursementDraft, snapshot: ReimbursementSnapshot,
) -> None:
    """Recheck the local catalog under the draft CAS, after potentially slow file reads."""
    catalog = require_submission_ready_catalog(database)
    require_draft_catalog_binding(draft, CatalogBinding.from_catalog(catalog))
    # Adding identity fields preserves the draft binding but changes what a new
    # submission must send. Unrelated option additions need no new snapshot.
    template = snapshot.template
    if (
        snapshot.kind != "travel"
        or template.process_code != catalog.reimbursement.process_code
        or template.config_version != catalog.config_version
        or {field.logical_key: field.component_id for field in template.fields}
        != catalog.reimbursement.mappings
    ):
        raise _snapshot_error("审批模板已更新，请刷新后重新确认")
    selections = snapshot.selections
    for key, selected in (
        ("company", selections.company),
        ("budgetCode", selections.budget_code),
        ("travelType", selections.travel_type),
    ):
        if selected is None or _mapped_option(catalog, key, selected.value).label != selected.label:
            raise _snapshot_error("审批模板选项已更新，请刷新后重新核对报销内容")
    for related in snapshot.related_approvals:
        profile = catalog.travel_profile(related.profile_key)
        # The exact target label was just checked under the write lock.
        related.require_current_category(
            profile.schema, profile.travel_type_component_id,
            frozen_target_label=selections.travel_type.label,
            current_target_label=selections.travel_type.label,
        )


def require_current_subsidies(database: Session, snapshot: ReimbursementSnapshot) -> None:
    """Recheck only new claims, under the draft write lock. Never reprice a replay."""
    trips = snapshot.input.trips or ((snapshot.input.trip,) if snapshot.input.trip else ())
    if not trips:
        return
    # The session may still hold settings or calendars read before the file checks.
    database.expire_all()
    current = calculate_trip_subsidies(
        database, [TripInput.model_validate(item.model_dump(mode="json")) for item in trips]
    )
    frozen = snapshot.subsidies or ((snapshot.subsidy,) if snapshot.subsidy else ())
    if tuple(_snapshot_subsidy(item.as_api_dict()) for item in current) != frozen:
        raise total_changed_error()


def collect_snapshot_source(
    database: Session,
    *,
    staging: ReimbursementStaging,
    actor: DraftActor,
    originator_union_id: str,
    originator_name: str,
    draft_id: str,
    expected_revision: int,
    microapp_agent_id: int,
    excel_template_path: Path,
    max_items: int,
    ocr_timeout_seconds: int,
    oa_initiator: SnapshotOaInitiator | None = None,
) -> SnapshotSource:
    """Recover interrupted OCR, then read one fail-closed submission view.

    Recovery may settle stale file markers without changing the draft revision.
    The caller must immediately claim the same draft/revision through the
    submission state service in this Session after this function returns.
    """

    _require_positive_integer(expected_revision, "expected_revision")
    draft = require_owned_draft(
        database,
        draft_id=draft_id,
        actor=actor,
        mutable=True,
        now=utc_now(),
    )
    identity = _snapshot_identity(
        actor=replace(
            actor, department_id=draft.department_id, department_name=draft.department_name
        ),
        union_id=originator_union_id,
        name=originator_name,
        microapp_agent_id=microapp_agent_id,
    )
    recover_stale_running_ocr(
        database,
        draft_id=draft.id,
        ocr_timeout_seconds=ocr_timeout_seconds,
    )
    if draft.status != ReimbursementDraftStatus.REVIEW_READY.value or draft.locked_at is not None:
        raise ApiError(
            "REIMBURSEMENT_DRAFT_NOT_READY",
            "请完成并确认报销内容后再提交",
            409,
        )
    require_submission_revision(draft, expected_revision=expected_revision)

    catalog = (
        get_general_catalog if draft.kind == "general" else require_submission_ready_catalog
    )(database)
    if (
        draft.template_process_code != catalog.reimbursement.process_code
        or draft.template_config_version != catalog.config_version
    ):
        raise _snapshot_error("审批模板已更新，请刷新后重新确认")
    try:
        draft_input = ReimbursementDraftInput.model_validate_json(draft.input_json)
    except ValidationError:
        raise _snapshot_error("报销数据损坏，请重新填写") from None
    if not catalog.is_general and not draft_input.accounting_source_verified:
        raise _snapshot_error("请重新确认关联出差审批，以核验所属公司和预算代码")
    draft_input = apply_ocr_evidence(database, draft_id=draft.id, draft_input=draft_input)
    calculation = validate_and_calculate_input(
        database,
        catalog=catalog,
        draft_input=draft_input,
        max_items=max_items,
    )
    if calculation.canonical_json != draft.input_json and not _only_derived_project_changed(
        draft.input_json,
        calculation.canonical_json,
    ):
        raise _snapshot_error("报销内容已变化，请重新确认后再提交")
    draft_input = ReimbursementDraftInput.model_validate(calculation.input_data)

    related_rows = database.scalars(
        select(ReimbursementDraftRelatedApproval)
        .where(ReimbursementDraftRelatedApproval.draft_id == draft.id)
        .order_by(ReimbursementDraftRelatedApproval.sort_order)
    ).all()
    related = tuple(_related_source(item) for item in related_rows)
    if catalog.is_general:
        if (
            related
            or json.loads(draft.related_instance_ids_json) != draft_input.general_approval_ids
        ):
            raise _snapshot_error("关联审批数据损坏，请重新选择")
    else:
        _validate_related_sources(
            draft.related_instance_ids_json, related, catalog, draft_input,
            has_payable_subsidy=Decimal(calculation.totals_data["subsidyTotal"]) > 0,
        )

    active_files = validate_draft_file_references(
        database,
        draft_id=draft.id,
        draft_input=draft_input,
        require_terminal_disposition=True,
        require_submission_proofs=True,
    )
    originals = tuple(
        _original_source(item, upload_order=upload_order)
        for upload_order, item in enumerate(active_files)
    )
    if not originals and (
        draft_input.items or Decimal(calculation.totals_data["subsidyTotal"]) <= 0
    ):
        raise ApiError(
            "REIMBURSEMENT_DRAFT_NOT_READY",
            "请先上传至少一个有效附件",
            409,
        )
    verify_draft_originals(staging, draft_originals(active_files))
    return SnapshotSource(
        draft_id=draft.id,
        draft_revision=draft.revision,
        identity=identity,
        catalog=catalog,
        draft_input=draft_input,
        resolved_project=ResolvedProject(
            display_text=_mapped_option(catalog, "budgetCode", draft_input.budget_code_value).label,
            filename_component=sanitize_filename_component(
                _mapped_option(catalog, "budgetCode", draft_input.budget_code_value).label
            ),
        ),
        totals_data=calculation.totals_data,
        related_approvals=related,
        original_files=originals,
        excel_template_sha256=hash_excel_template(excel_template_path),
        oa_initiator=oa_initiator,
    )


def _only_derived_project_changed(stored_json: str, calculated_json: str) -> bool:
    try:
        stored = json.loads(stored_json)
        calculated = json.loads(calculated_json)
    except (TypeError, ValueError):
        return False
    if not isinstance(stored, dict) or not isinstance(calculated, dict):
        return False
    stored_without_project = dict(stored)
    calculated_without_project = dict(calculated)
    stored_without_project.pop("project", None)
    calculated_without_project.pop("project", None)
    return stored_without_project == calculated_without_project


def build_snapshot(source: SnapshotSource) -> ReimbursementSnapshot:
    """Build the versioned immutable payload persisted with a submission."""

    if source.catalog.is_general:
        return _build_general_snapshot(source)
    require_confirmed_subsidy_edits(source.draft_input)
    require_legacy_trip_coverage(
        source.draft_input.trip,
        (
            (row.process_instance_id, row.start_date, row.end_date)
            for row in source.related_approvals
        ),
    )
    if source.oa_initiator and not all(
        key in source.catalog.reimbursement.mappings for key in _OA_IDENTITY_KEYS
    ):
        raise ApiError(
            "OA_DELEGATED_FIELDS_NOT_CONFIGURED",
            "请联系管理员在 OA 报销模板添加并映射「报销人」和「报销部门」单行文本控件，再提交代报",
            409,
        )
    try:
        company = _mapped_option(source.catalog, "company", source.draft_input.company_value)
        budget = _mapped_option(
            source.catalog,
            "budgetCode",
            source.draft_input.budget_code_value,
        )
        travel_type = _travel_type_option(source.catalog, source.related_approvals)
        start_date = min(item.start_date for item in source.related_approvals)
        end_date = max(item.end_date for item in source.related_approvals)
        # DingTalk exposes one reimbursement date range.  It therefore records
        # the complete earliest-to-latest span, while subsidy calculation keeps
        # using the separately persisted real approval periods and excludes gaps.
        duration_days = (end_date - start_date).days + 1
        template = _snapshot_template(source.catalog)
        project = SnapshotProject(
            mode="manual",
            manual_text=budget.label,
            display_text=budget.label,
            filename_component=sanitize_filename_component(budget.label),
        )
        trip = _snapshot_trip(source.draft_input.trip)
        trips = tuple(_snapshot_trip(item) for item in source.draft_input.trips)
        items = tuple(_snapshot_expense_item(item) for item in source.draft_input.items)
        detail_order = tuple(
            sorted(
                range(len(items)),
                key=lambda index: expense_output_sort_key(items[index].date, items[index].category),
            )
        )
        ordered_items = tuple(items[index] for index in detail_order)
        subsidy = _snapshot_subsidy(source.totals_data.get("subsidy"))
        subsidies = tuple(
            _snapshot_subsidy(item) for item in source.totals_data.get("subsidies", [])
        )
        subsidy_format = CURRENT_SUBSIDY_DESCRIPTION_FORMAT if subsidy or subsidies else None
        totals = _snapshot_totals(source.totals_data)
        require_travel_dates(
            [(row.start_date, row.end_date) for row in source.related_approvals],
            request_trips(trip=source.draft_input.trip, trips=source.draft_input.trips),
            (item.date for item in source.draft_input.items),
            has_payable_subsidy=totals.subsidy_total > 0,
        )
        related = tuple(
            _snapshot_related(item, source.catalog.travel_profile(item.profile_key))
            for item in source.related_approvals
        )
        attachment_order = {
            file_id: index for index, file_id in enumerate(expense_attachment_ids(ordered_items))
        }
        ordered_originals = sorted(
            source.original_files,
            key=lambda file: (
                attachment_order.get(file.draft_file_id, len(attachment_order)),
                file.sort_order,
            ),
        )
        originals = tuple(
            _snapshot_original(item, manifest_order=index)
            for index, item in enumerate(ordered_originals)
        )
        excel = SnapshotExcel(
            template_sha256=source.excel_template_sha256,
            file_name=build_download_filename(
                source.identity.name,
                project.filename_component,
            ),
        )
        form_values = _snapshot_form_values(
            company=company,
            budget=budget,
            travel_type=travel_type,
            start_date=start_date,
            end_date=end_date,
            duration_days=duration_days,
            items=ordered_items,
            subsidy=subsidy,
            subsidies=subsidies,
            totals=totals,
            related=related,
            subsidy_trips=tuple(
                merge_overlapping_subsidy_trips(
                    request_trips(trip=source.draft_input.trip, trips=source.draft_input.trips)
                )
            ),
            detailed_subsidies=True,
            subsidy_format=subsidy_format,
        )
        return ReimbursementSnapshot(
            draft_id=source.draft_id,
            draft_revision=source.draft_revision,
            identity=source.identity,
            oa_initiator=source.oa_initiator,
            template=template,
            selections=SnapshotSelections(
                company=_snapshot_option(company),
                budget_code=_snapshot_option(budget),
                travel_type=_snapshot_option(travel_type),
            ),
            input=SnapshotInput(
                ocr_disposition_version=source.draft_input.ocr_disposition_version,
                company_value=source.draft_input.company_value,
                budget_code_value=source.draft_input.budget_code_value,
                project=project,
                trip=trip,
                trips=trips,
                items=items,
                dismissed_ocr_file_ids=tuple(source.draft_input.dismissed_ocr_file_ids),
            ),
            subsidy=subsidy,
            subsidies=subsidies,
            totals=totals,
            travel_period=SnapshotTravelPeriod(
                start_date=start_date,
                end_date=end_date,
                duration_days=duration_days,
            ),
            related_approvals=related,
            original_files=originals,
            attachment_mode="bundle_and_excel" if originals else "excel_only",
            subsidy_description_format=subsidy_format,
            detail_order=detail_order,
            excel=excel,
            form_values=form_values,
        )
    except (KeyError, TypeError, ValueError, ValidationError):
        raise _snapshot_error("报销提交快照无法生成，请刷新后重试") from None


def general_detail_order(
    items: Sequence[ReimbursementDraftExpenseItemInput | SnapshotExpenseItem],
    subjects: Sequence[FormOption],
) -> tuple[int, ...]:
    rank = {option.value: index for index, option in enumerate(subjects)}
    return tuple(
        sorted(range(len(items)), key=lambda i: (items[i].date, rank[items[i].subject_value]))
    )


def _general_form_values(
    request: ReimbursementDraftInput,
    items: tuple[SnapshotExpenseItem, ...],
    subjects: Sequence[FormOption],
    totals: SnapshotTotals,
    *,
    legacy_reason: str = "",
) -> tuple[SnapshotFormValue, ...]:
    label_by_value = {entry.value: entry.label for entry in subjects}
    used = {item.subject_value for item in items}
    lines = [
        f"{item.date.isoformat()} {label_by_value[item.subject_value]} "
        f"{item.description}：{money_string(item.amount)}"
        for item in items
    ]
    if legacy_reason:
        lines.insert(0, legacy_reason.strip())
    values = {
        "company": request.company_value,
        "budgetCode": request.budget_code_value,
        "subjects": _canonical_json([option.value for option in subjects if option.value in used]),
        "description": "\n".join(lines),
        "reimbursementAmount": money_string(totals.total_amount),
    }
    if request.general_approval_ids:
        values["relatedApprovals"] = _canonical_json(request.general_approval_ids)
    return tuple(
        SnapshotFormValue(logical_key=spec.key, value=values[spec.key])
        for spec in GENERAL_FIELD_SPECS
        if spec.key in values
    )


def _build_general_snapshot(source: SnapshotSource) -> ReimbursementSnapshot:
    request = source.draft_input
    company = _mapped_option(source.catalog, "company", request.company_value)
    budget = _mapped_option(source.catalog, "budgetCode", request.budget_code_value)
    subjects = general_options(source.catalog, "subjects")
    items = tuple(_snapshot_expense_item(item) for item in request.items)
    order = general_detail_order(items, subjects)
    ordered = tuple(items[i] for i in order)
    ranks = {file_id: index for index, file_id in enumerate(expense_attachment_ids(ordered))}
    originals = sorted(
        source.original_files,
        key=lambda item: (
            ranks.get(item.draft_file_id, len(ranks)),
            item.sort_order,
        ),
    )
    totals = _snapshot_totals(source.totals_data)
    project = SnapshotProject(
        mode="manual",
        manual_text=budget.label,
        display_text=budget.label,
        filename_component=sanitize_filename_component(budget.label),
    )
    return ReimbursementSnapshot(
        snapshot_version=12,
        kind="general",
        draft_id=source.draft_id,
        draft_revision=source.draft_revision,
        identity=source.identity,
        template=_snapshot_template(source.catalog),
        selections=SnapshotSelections(
            company=_snapshot_option(company), budget_code=_snapshot_option(budget)
        ),
        input=SnapshotInput(
            ocr_disposition_version=request.ocr_disposition_version,
            company_value=company.value,
            budget_code_value=budget.value,
            project=project,
            trip=None,
            items=items,
            dismissed_ocr_file_ids=tuple(request.dismissed_ocr_file_ids),
            general_approval_ids=tuple(request.general_approval_ids),
        ),
        totals=totals,
        subsidy=None,
        related_approvals=(),
        detail_order=order,
        original_files=tuple(
            _snapshot_original(item, manifest_order=i) for i, item in enumerate(originals)
        ),
        attachment_mode="bundle_and_excel",
        excel=SnapshotExcel(
            template_sha256=source.excel_template_sha256,
            file_name=build_download_filename(source.identity.name, project.filename_component),
        ),
        form_values=_general_form_values(request, ordered, subjects, totals),
    )


def snapshot_subject_options(snapshot: ReimbursementSnapshot) -> tuple[FormOption, ...]:
    schema = form_schema_from_dict(json.loads(snapshot.template.schema_canonical_json))
    component_id = next(
        item.component_id for item in snapshot.template.fields if item.logical_key == "subjects"
    )
    return next(item.options for item in schema.components if item.component_id == component_id)


def _snapshot_excel_subjects(
    snapshot: ReimbursementSnapshot,
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    if snapshot.kind != "general":
        return (), ()
    subjects = snapshot_subject_options(snapshot)
    label_by_value = {option.value: option.label for option in subjects}
    return (
        tuple(option.label for option in subjects),
        tuple(label_by_value[item.subject_value] for item in snapshot.ordered_items),
    )


def snapshot_document_filename(snapshot: ReimbursementSnapshot, *, pdf: bool = False) -> str:
    naming = snapshot.document_naming
    if naming is None:
        if pdf:
            return "票据汇总.pdf"
        return build_download_filename(
            snapshot.identity.name, snapshot.input.project.filename_component
        )
    employee = sanitize_filename_component(snapshot.identity.name)
    suffix = f"{employee}-{naming.submission_date:%y%m%d}-{naming.sequence}"
    return f"票据汇总-{suffix}.pdf" if pdf else f"差旅费报销单-{suffix}.xlsx"


def number_submission_snapshot(
    snapshot: ReimbursementSnapshot, *, submission_date: date, sequence: int
) -> ReimbursementSnapshot:
    """Freeze names only while claiming the draft, never during a preview."""
    naming = SnapshotDocumentNaming(submission_date=submission_date, sequence=sequence)
    numbered = snapshot.model_copy(update={"snapshot_version": 13, "document_naming": naming})
    numbered = numbered.model_copy(
        update={
            "excel": numbered.excel.model_copy(
                update={"file_name": snapshot_document_filename(numbered)}
            )
        }
    )
    return ReimbursementSnapshot.model_validate(numbered.model_dump(mode="json", by_alias=True))


def serialize_snapshot(snapshot: ReimbursementSnapshot) -> str:
    snapshot = _require_snapshot(snapshot)
    canonical = _canonical_json(snapshot.model_dump(mode="json", by_alias=True))
    if len(canonical.encode("utf-8")) > _MAX_SNAPSHOT_BYTES:
        raise _snapshot_error("报销内容过多，无法生成提交快照，请减少本次报销材料后重试")
    return canonical


def snapshot_sha256(snapshot: ReimbursementSnapshot) -> str:
    return hashlib.sha256(serialize_snapshot(snapshot).encode("utf-8")).hexdigest()


def parse_snapshot(
    raw: str,
    *,
    expected_sha256: str | None = None,
) -> ReimbursementSnapshot:
    try:
        value = _load_canonical_json(raw, maximum_bytes=_MAX_SNAPSHOT_BYTES)
        snapshot = ReimbursementSnapshot.model_validate(value)
    except (ApiError, TypeError, ValueError, ValidationError):
        raise _snapshot_error("报销提交快照损坏，请联系管理员") from None
    canonical = serialize_snapshot(snapshot)
    if canonical != raw:
        raise _snapshot_error("报销提交快照不是规范格式，请联系管理员")
    if expected_sha256 is not None:
        _verify_sha256(canonical, expected_sha256, "报销提交快照校验失败，请联系管理员")
    return snapshot


def parse_locked_submission_snapshot(
    draft: ReimbursementDraft,
    submission: ReimbursementSubmission,
) -> ReimbursementSnapshot:
    """Read and cross-check the immutable snapshot behind one locked draft."""

    snapshot = parse_snapshot(
        submission.form_snapshot_json,
        expected_sha256=submission.snapshot_sha256,
    )
    if (
        draft.status != ReimbursementDraftStatus.LOCKED.value
        or draft.locked_at is None
        or submission.draft_id != draft.id
        or submission.corp_id != draft.corp_id
        or submission.originator_user_id != draft.owner_user_id
        or submission.operator_user_id != draft.operator_user_id
        or snapshot.draft_id != draft.id
        or snapshot.draft_revision + 1 != draft.revision
        or snapshot.identity.corp_id != draft.corp_id
        or snapshot.identity.user_id != draft.owner_user_id
        or snapshot.identity.department_id != draft.department_id
        or snapshot.identity.department_name != draft.department_name
        or snapshot.kind != draft.kind
        or snapshot.template.process_code != draft.template_process_code
        or snapshot.template.config_version != draft.template_config_version
    ):
        raise _snapshot_error("报销提交快照与锁定记录不一致，请联系管理员")
    return snapshot


def snapshot_excel_input(snapshot: ReimbursementSnapshot) -> ExcelGenerationInput:
    snapshot = _require_snapshot(snapshot)
    request = draft_input_from_snapshot(snapshot)
    subsidy = _subsidy_from_snapshot(snapshot.subsidy)
    subsidies = tuple(_subsidy_from_snapshot(item) for item in snapshot.subsidies)
    totals = _totals_from_snapshot(snapshot.totals)
    output_trips = merge_overlapping_subsidy_trips(
        request.trips or ([request.trip] if request.trip is not None else [])
    )
    subject_labels, expense_labels = _snapshot_excel_subjects(snapshot)
    return ExcelGenerationInput(
        employee_name=snapshot.identity.name,
        department_name=snapshot.identity.department_name,
        project=ResolvedProject(
            display_text=snapshot.input.project.display_text,
            filename_component=snapshot.input.project.filename_component,
        ),
        trip=output_trips[0] if request.trip is not None and output_trips else None,
        trips=tuple(output_trips) if request.trips else (),
        items=tuple(complete_expense_items(request)),
        subsidy=subsidy,
        subsidies=tuple(item for item in subsidies if item is not None),
        totals=totals,
        detailed_subsidies=snapshot.snapshot_version >= 9,
        compact_subsidies=(
            snapshot.subsidy_description_format == CURRENT_SUBSIDY_DESCRIPTION_FORMAT
        ),
        detail_order=snapshot.detail_order,
        expense_labels=expense_labels,
        subject_labels=subject_labels,
        attendance_description_format=snapshot.attendance_description_format or "individual_dates",
    )


# Audited forward-only replacement: every ZIP member except docProps/core.xml
# is byte-identical. Never generalize this to ignoring arbitrary metadata edits.
_METADATA_ONLY_TEMPLATE_REPLACEMENTS = {
    "39ba8327577e3ea109aa462b82c0fde265f6e7fa6c50fc2a824c6890326b27c5": (
        "20b1f83491c1a9226187cf60132b6c86790bb946d0b394a56326d964e31439a2"
    ),
}


def verify_excel_template(snapshot: ReimbursementSnapshot, template_path: Path) -> None:
    snapshot = _require_snapshot(snapshot)
    observed = hash_excel_template(template_path)
    expected = snapshot.excel.template_sha256
    metadata_replacement = _METADATA_ONLY_TEMPLATE_REPLACEMENTS.get(expected)
    if not (
        hmac.compare_digest(observed, expected)
        or (
            metadata_replacement is not None and hmac.compare_digest(observed, metadata_replacement)
        )
    ):
        raise ApiError(
            "EXCEL_TEMPLATE_CHANGED",
            "报销 Excel 模板已更新，请重新确认后提交",
            409,
        )


def hash_excel_template(template_path: Path) -> str:
    path = Path(template_path)
    try:
        if not path.is_file():
            raise OSError
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest()
    except OSError:
        raise ApiError(
            "EXCEL_TEMPLATE_UNAVAILABLE",
            "报销 Excel 模板不可用，请联系管理员",
            500,
        ) from None


def build_create_command(
    snapshot: ReimbursementSnapshot,
    attachments: Sequence[ApprovalAttachment],
) -> CreateProcessInstanceCommand:
    """Build the OA request from the frozen business fields and initiator."""

    snapshot = _require_snapshot(snapshot)
    normalized_attachments = _validate_attachment_manifest(snapshot, attachments)
    values_by_key = {item.logical_key: item.value for item in snapshot.form_values}
    values_by_key.update(
        reimbursementEmployee=snapshot.identity.name,
        reimbursementDepartment=snapshot.identity.department_name,
    )
    values_by_key[_ATTACHMENTS_KEY] = _canonical_json(
        [item.as_oa_value() for item in normalized_attachments]
    )
    bindings = {item.logical_key: item for item in snapshot.template.fields}
    has_range = (
        "startDate" in bindings and bindings["startDate"].component_type == "DDDateRangeField"
    )
    if has_range:
        values_by_key["startDate"] = _canonical_json(
            [values_by_key["startDate"], values_by_key["endDate"]]
        )
    form_values = tuple(
        CreateWorkflowFormValue(
            name=binding.name,
            value=values_by_key[binding.logical_key],
            component_id=binding.component_id,
            component_type=binding.component_type,
            biz_alias=binding.biz_alias,
        )
        for binding in snapshot.template.fields
        if binding.logical_key in values_by_key
        and (not has_range or binding.logical_key not in {"endDate", "durationDays"})
    )
    initiator = snapshot.approval_initiator
    return CreateProcessInstanceCommand(
        process_code=snapshot.template.process_code,
        originator_user_id=initiator.user_id,
        department_id=int(initiator.department_id),
        microapp_agent_id=snapshot.identity.microapp_agent_id,
        form_values=form_values,
    )


def serialize_create_command(command: CreateProcessInstanceCommand) -> str:
    """Canonical request JSON; DingTalkWorkflowClient transmits this same contract."""

    return serialize_create_process_instance_command(command)


def create_command_sha256(command: CreateProcessInstanceCommand) -> str:
    return hashlib.sha256(serialize_create_command(command).encode("utf-8")).hexdigest()


def parse_create_command(
    raw: str,
    *,
    expected_sha256: str | None = None,
) -> CreateProcessInstanceCommand:
    try:
        value = _load_canonical_json(raw, maximum_bytes=_MAX_SNAPSHOT_BYTES)
        if not isinstance(value, dict) or set(value) != {
            "processCode",
            "originatorUserId",
            "deptId",
            "microappAgentId",
            "formComponentValues",
        }:
            raise ValueError
        raw_values = value["formComponentValues"]
        if not isinstance(raw_values, list):
            raise ValueError
        form_values = tuple(_parse_create_form_value(item) for item in raw_values)
        command = CreateProcessInstanceCommand(
            process_code=value["processCode"],
            originator_user_id=value["originatorUserId"],
            department_id=value["deptId"],
            microapp_agent_id=value["microappAgentId"],
            form_values=form_values,
        )
        canonical = serialize_create_command(command)
    except (KeyError, TypeError, ValueError):
        raise _snapshot_error("审批创建请求损坏，请联系管理员") from None
    if canonical != raw:
        raise _snapshot_error("审批创建请求不是规范格式，请联系管理员")
    if expected_sha256 is not None:
        _verify_sha256(canonical, expected_sha256, "审批创建请求校验失败，请联系管理员")
    return command


def _snapshot_identity(
    *,
    actor: DraftActor,
    union_id: str,
    name: str,
    microapp_agent_id: int,
) -> SnapshotIdentity:
    try:
        return SnapshotIdentity(
            corp_id=_required_text(actor.corp_id),
            user_id=_required_text(actor.user_id),
            union_id=_required_text(union_id),
            name=_required_text(name),
            department_id=_required_text(actor.department_id),
            department_name=_required_text(actor.department_name),
            microapp_agent_id=microapp_agent_id,
        )
    except (TypeError, ValueError, ValidationError):
        raise ApiError("UNAUTHORIZED", "登录身份数据无效，请重新进入", 401) from None


def _related_source(item: ReimbursementDraftRelatedApproval) -> RelatedApprovalSource:
    return RelatedApprovalSource(
        sort_order=item.sort_order,
        process_instance_id=item.process_instance_id,
        profile_key=item.travel_profile_key,
        process_code=item.process_code,
        catalog_config_version=item.catalog_config_version,
        schema_fingerprint=item.travel_schema_fingerprint,
        listed_from_ms=item.listed_from_ms,
        listed_to_ms=item.listed_to_ms,
        start_date=item.travel_start_date,
        end_date=item.travel_end_date,
        title=item.title,
        business_id=item.business_id,
        instance_created_at=item.instance_created_at,
        verified_at=item.verified_at,
        originator_department_id=item.originator_department_id,
        source_travel_type_value=item.source_travel_type_value,
    )


def _original_source(
    item: ReimbursementDraftFile,
    *,
    upload_order: int,
) -> OriginalFileSource:
    if item.size_bytes is None or item.sha256 is None:
        raise _snapshot_error("附件信息不完整，请重新上传")
    return OriginalFileSource(
        draft_file_id=item.id,
        sort_order=upload_order,
        processing_role=item.processing_role,
        storage_key=item.storage_key,
        file_name=item.original_name,
        file_type=item.extension.removeprefix(".").lower(),
        media_type=item.media_type,
        size_bytes=item.size_bytes,
        sha256=item.sha256,
        ocr_status=item.ocr_status,
        attachment_kind=item.attachment_kind,
    )


def _validate_related_sources(
    raw_ids: str,
    related: tuple[RelatedApprovalSource, ...],
    catalog: OaTemplateCatalogContract,
    draft_input: ReimbursementDraftInput,
    *,
    has_payable_subsidy: bool,
) -> None:
    if not related:
        raise ApiError(
            "REIMBURSEMENT_DRAFT_NOT_READY",
            "请先关联至少一张已通过的出差审批单",
            409,
        )
    try:
        stored_ids = json.loads(raw_ids)
    except (TypeError, ValueError):
        raise _snapshot_error("关联审批数据损坏，请重新选择") from None
    ids = [item.process_instance_id for item in related]
    if stored_ids != ids or len(ids) != len(set(ids)):
        raise _snapshot_error("关联审批数据损坏，请重新选择")
    profiles = {item.profile_key: item for item in catalog.travel_profiles}
    categories: set[TravelCategory] = set()
    for item in related:
        profile = profiles.get(item.profile_key)
        if (
            profile is None
            or item.process_code != profile.process_code
            or item.catalog_config_version != catalog.config_version
            or item.end_date < item.start_date
            or item.listed_to_ms < item.listed_from_ms
        ):
            raise _snapshot_error("关联审批或模板已经变化，请重新选择")
        try:
            option = _profile_selected_type(profile, item.source_travel_type_value)
        except ValueError:
            raise _snapshot_error("关联审批的来源出差类别已变化，请重新选择") from None
        categories.add(TravelCategory.from_profile(profile, option, item.source_travel_type_value))
    if len(categories) != 1:
        raise _snapshot_error("关联的出差审批类别不一致，请重新选择")
    periods = [(item.start_date, item.end_date) for item in related]
    require_legacy_trip_coverage(
        draft_input.trip,
        ((row.process_instance_id, row.start_date, row.end_date) for row in related),
    )
    subsidy_trips = request_trips(trip=draft_input.trip, trips=draft_input.trips)
    expected_purpose = categories.pop().purpose
    if subsidy_trips and (
        expected_purpose is None
        or any(item.trip_type is not expected_purpose for item in subsidy_trips)
    ):
        raise _snapshot_error("出差补助类别与所选出差审批类别不一致，请重新确认")
    if draft_input.trips:
        related_by_id = {item.process_instance_id: item for item in related}
        if len(draft_input.trips) != len(related_by_id):
            raise _snapshot_error("每张已关联的出差审批必须对应一个补助项")
        for trip in draft_input.trips:
            related_item = related_by_id.get(trip.related_approval_id or "")
            if (
                related_item is None
                or trip.start_date != related_item.start_date
                or trip.end_date != related_item.end_date
            ):
                raise _snapshot_error("补助项与关联出差审批不一致，请重新确认")
    require_travel_dates(
        periods, subsidy_trips, (item.date for item in draft_input.items),
        has_payable_subsidy=has_payable_subsidy,
    )


def _snapshot_template(catalog: OaTemplateCatalogContract) -> SnapshotTemplate:
    reimbursement = catalog.reimbursement
    components = {item.component_id: item for item in reimbursement.schema.components}
    fields: list[SnapshotTemplateField] = []
    for spec in GENERAL_FIELD_SPECS if catalog.is_general else REIMBURSEMENT_LOGICAL_FIELD_SPECS:
        component_id = reimbursement.mappings.get(spec.key)
        if component_id is None and not spec.required:
            continue
        component = components.get(component_id)
        if component is None or component.component_type not in spec.supported_component_types:
            raise _snapshot_error("审批模板字段映射已经变化，请管理员重新确认")
        fields.append(
            SnapshotTemplateField(
                logical_key=spec.key,
                component_id=component.component_id,
                component_type=component.component_type,
                name=component.label,
                biz_alias=component.biz_alias,
            )
        )
    schema_json = _canonical_json(reimbursement.schema.as_dict())
    return SnapshotTemplate(
        config_version=catalog.config_version,
        process_code=reimbursement.process_code,
        template_name=reimbursement.schema.template_name,
        schema_fingerprint=reimbursement.schema.fingerprint,
        schema_canonical_json=schema_json,
        fields=tuple(fields),
        travel_profiles=tuple(_snapshot_travel_profile(item) for item in catalog.travel_profiles),
    )


def _snapshot_travel_profile(item: TravelTemplateContract) -> SnapshotTravelProfile:
    company_component_id = travel_source_component_id(item, "company")
    budget_code_component_id = travel_source_component_id(item, "budgetCode")
    mapped_component_ids = {
        item.start_date_component_id,
        item.end_date_component_id,
        *(
            component_id
            for component_id in (
                company_component_id,
                budget_code_component_id,
                item.travel_type_component_id,
            )
            if component_id is not None
        ),
    }
    return SnapshotTravelProfile(
        profile_key=item.profile_key,
        display_name=item.display_name,
        process_code=item.process_code,
        schema_fingerprint=item.schema.fingerprint,
        schema_contract_fingerprint=schema_contract_fingerprint(
            item.schema,
            mapped_component_ids=mapped_component_ids,
            include_publication_identity=False,
        ),
        schema_contract_version=2,
        start_date_component_id=item.start_date_component_id,
        end_date_component_id=item.end_date_component_id,
        travel_type_option=_snapshot_option(item.travel_type_option),
        company_component_id=company_component_id,
        budget_code_component_id=budget_code_component_id,
        travel_type_component_id=item.travel_type_component_id,
        travel_type_mappings=(
            {key: _snapshot_option(option) for key, option in item.travel_type_mappings.items()}
            if item.travel_type_mappings is not None
            else None
        ),
    )


def _snapshot_trip(trip: TripInput | None) -> SnapshotTrip | None:
    if trip is None:
        return None
    return SnapshotTrip(
        trip_type=trip.trip_type,
        related_approval_id=trip.related_approval_id,
        start_date=trip.start_date,
        start_time=trip.start_time,
        end_date=trip.end_date,
        end_time=trip.end_time,
        policy_confirmed=trip.policy_confirmed,
        attendance_dates=tuple(trip.attendance_dates)
        if trip.attendance_dates is not None
        else None,
        excluded_periods=tuple(
            SnapshotExcludedPeriod.model_validate(item.model_dump())
            for item in trip.excluded_periods
        ),
        confirmed_effective_days=trip.confirmed_effective_days,
        no_subsidy_exception=trip.no_subsidy_exception,
        manual_subsidy_amount=trip.manual_subsidy_amount,
    )


def _snapshot_expense_item(
    item: ReimbursementDraftExpenseItemInput,
) -> SnapshotExpenseItem:
    return SnapshotExpenseItem(
        category=item.category,
        subject_value=item.subject_value,
        welfare_type=item.welfare_type,
        waybill_file_ids=tuple(item.waybill_file_ids),
        date=item.date,
        display_date=item.display_date,
        description=item.description,
        amount=item.amount,
        receipt_count=item.receipt_count,
        source_file_id=item.source_file_id,
        itinerary_file_ids=tuple(item.itinerary_file_ids),
        requires_itinerary=item.requires_itinerary,
        payment_proof_file_ids=tuple(item.payment_proof_file_ids),
        hotel_bill_file_ids=tuple(item.hotel_bill_file_ids),
        receipt_attachment_file_ids=tuple(item.receipt_attachment_file_ids),
        rail_type=item.rail_type,
        transport_type=item.transport_type,
    )


def _snapshot_subsidy(value: object) -> SnapshotSubsidy | None:
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ValueError("invalid subsidy snapshot")
    return SnapshotSubsidy.model_validate(value)


def _snapshot_totals(value: dict[str, object]) -> SnapshotTotals:
    return SnapshotTotals.model_validate(
        {key: item for key, item in value.items() if key not in {"subsidy", "subsidies"}}
    )


def _snapshot_related(
    item: RelatedApprovalSource, profile: TravelTemplateContract
) -> SnapshotRelatedApproval:
    return SnapshotRelatedApproval(
        sort_order=item.sort_order,
        process_instance_id=item.process_instance_id,
        profile_key=item.profile_key,
        process_code=item.process_code,
        catalog_config_version=item.catalog_config_version,
        schema_fingerprint=item.schema_fingerprint,
        listed_from_ms=item.listed_from_ms,
        listed_to_ms=item.listed_to_ms,
        start_date=item.start_date,
        end_date=item.end_date,
        title=item.title,
        business_id=item.business_id,
        instance_created_at=_utc_timestamp(item.instance_created_at),
        verified_at=_utc_timestamp(item.verified_at),
        originator_department_id=item.originator_department_id,
        source_travel_type_value=item.source_travel_type_value,
        source_travel_type_label=source_travel_type_label(
            profile.schema, profile.travel_type_component_id, item.source_travel_type_value
        ),
        category_rule_version=2,
    )


def _snapshot_original(item: OriginalFileSource, *, manifest_order: int) -> SnapshotOriginalFile:
    return SnapshotOriginalFile(
        draft_file_id=item.draft_file_id,
        sort_order=manifest_order,
        processing_role=item.processing_role,
        storage_key=item.storage_key,
        file_name=item.file_name,
        file_type=item.file_type,
        media_type=item.media_type,
        size_bytes=item.size_bytes,
        sha256=item.sha256,
        ocr_status=item.ocr_status,
        attachment_kind=item.attachment_kind,
    )


def _snapshot_option(option: FormOption) -> SnapshotOption:
    return SnapshotOption(value=option.value, label=option.label, key=option.key)


def _mapped_option(
    catalog: OaTemplateCatalogContract,
    logical_key: str,
    selected_value: str,
) -> FormOption:
    component_id = catalog.reimbursement.mappings.get(logical_key)
    component = next(
        (
            item
            for item in catalog.reimbursement.schema.components
            if item.component_id == component_id
        ),
        None,
    )
    option = (
        next((item for item in component.options if item.value == selected_value), None)
        if component is not None
        else None
    )
    if option is None:
        raise _snapshot_error("所选审批模板选项已失效，请刷新后重新选择")
    return option


def _profile_selected_type(profile, source_value: str | None):
    if profile.travel_type_mappings is None:
        if source_value is not None or profile.travel_type_component_id is not None:
            raise ValueError("unexpected source travel category")
        return profile.travel_type_option
    if not profile.travel_type_component_id or source_value not in profile.travel_type_mappings:
        raise ValueError("source travel category mapping missing")
    return profile.travel_type_mappings[source_value]


def _travel_type_option(
    catalog: OaTemplateCatalogContract,
    related: tuple[RelatedApprovalSource, ...],
) -> FormOption:
    profiles = {item.profile_key: item for item in catalog.travel_profiles}
    options = {
        (
            _profile_selected_type(profiles[item.profile_key], item.source_travel_type_value).value,
            _profile_selected_type(profiles[item.profile_key], item.source_travel_type_value).label,
            _profile_selected_type(profiles[item.profile_key], item.source_travel_type_value).key,
        )
        for item in related
        if item.profile_key in profiles
    }
    if len(options) != 1 or len(related) == 0:
        raise _snapshot_error("关联的出差审批类别不一致，请重新选择")
    value, label, key = options.pop()
    return FormOption(value=value, label=label, key=key)


def _snapshot_form_values(
    *,
    company: FormOption,
    budget: FormOption,
    travel_type: FormOption,
    start_date: date,
    end_date: date,
    duration_days: int,
    items: tuple[SnapshotExpenseItem, ...],
    subsidy: SnapshotSubsidy | None,
    subsidies: tuple[SnapshotSubsidy, ...] = (),
    totals: SnapshotTotals,
    related: tuple[SnapshotRelatedApproval, ...],
    subsidy_trips: tuple[TripInput, ...] = (),
    detailed_subsidies: bool = False,
    attendance_format: AttendanceDescriptionFormat = CURRENT_ATTENDANCE_DESCRIPTION_FORMAT,
    subsidy_format: SubsidyDescriptionFormat | None = None,
) -> tuple[SnapshotFormValue, ...]:
    related_value = _canonical_json([item.process_instance_id for item in related])
    values = (
        company.value,
        budget.value,
        travel_type.value,
        start_date.isoformat(),
        end_date.isoformat(),
        str(duration_days),
        (
            _description_v3(items, subsidy, totals, subsidies, subsidy_trips)
            if subsidy_format == CURRENT_SUBSIDY_DESCRIPTION_FORMAT
            else _description_v2(
                items, subsidy, totals, subsidies, subsidy_trips, attendance_format
            )
            if detailed_subsidies
            else _description_v1(items, subsidy, totals, subsidies)
        ),
        money_string(totals.total_amount),
        related_value,
    )
    return tuple(
        SnapshotFormValue(logical_key=key, value=value)
        for key, value in zip(_OA_VALUE_KEYS, values, strict=True)
    )


def _description_v1(
    items: tuple[SnapshotExpenseItem, ...],
    subsidy: SnapshotSubsidy | None,
    totals: SnapshotTotals,
    subsidies: tuple[SnapshotSubsidy, ...] = (),
) -> str:
    lines = []
    for item in items:
        description = (
            express_description(item.description)
            if item.welfare_type == "express"
            else item.description
        )
        lines.append(
            f"{item.date.isoformat()} {CATEGORY_BY_ID[item.category].name} "
            f"{description}：{money_string(item.amount)}"
        )
    calculated = subsidies or ((subsidy,) if subsidy is not None else ())
    for item in calculated:
        exclusion = (
            f"（已扣除{format(item.excluded_days, '.1f')}天非补助时段）"
            if item.excluded_days is not None
            else ""
        )
        lines.append(
            f"出差补助：{format(item.effective_days, '.1f')}天 × "
            f"{money_string(item.daily_rate)} = {money_string(item.total)}{exclusion}"
        )
    lines.append(f"合计：{money_string(totals.total_amount)}")
    return "\n".join(lines)


def expense_attachment_ids(
    items: Sequence[ReimbursementDraftExpenseItemInput | SnapshotExpenseItem],
) -> tuple[str, ...]:
    return tuple(
        dict.fromkeys(
            file_id
            for item in items
            for file_id in (
                item.source_file_id,
                *item.receipt_attachment_file_ids,
                *item.hotel_bill_file_ids,
                *item.itinerary_file_ids,
                *item.payment_proof_file_ids,
                *item.waybill_file_ids,
            )
            if file_id is not None
        )
    )


def _description_v2(
    items,
    subsidy,
    totals,
    subsidies,
    trips,
    attendance_format: AttendanceDescriptionFormat = CURRENT_ATTENDANCE_DESCRIPTION_FORMAT,
) -> str:
    calculated = subsidies or ((subsidy,) if subsidy is not None else ())
    if not any(trip.excluded_periods or trip.attendance_dates is not None for trip in trips):
        return _description_v1(items, subsidy, totals, subsidies)
    lines = _description_v1(items, None, totals).splitlines()[:-1]
    for trip, result in zip(trips, calculated, strict=True):
        if trip.excluded_periods or trip.attendance_dates is not None:
            calculation = _subsidy_from_snapshot(result)
            lines.extend(
                subsidy_explanation(trip, calculation, attendance_format=attendance_format)
            )
        else:
            lines.extend(_description_v1((), result, totals).splitlines()[:-1])
    lines.append(f"合计：{money_string(totals.total_amount)}")
    return "\n".join(lines)


def _description_v3(items, subsidy, totals, subsidies, trips) -> str:
    calculated = subsidies or ((subsidy,) if subsidy is not None else ())
    summary = summarize_subsidies(trips, [_subsidy_from_snapshot(item) for item in calculated])
    lines = _description_v1(items, None, totals).splitlines()[:-1]
    if summary is not None:
        lines.append(
            f"{summary.last_date.isoformat()} 出差补助 "
            f"{summary.oa_description}：{money_string(summary.total)}"
        )
    lines.append(f"合计：{money_string(totals.total_amount)}")
    return "\n".join(lines)


def generated_upload_manifest(
    snapshot: ReimbursementSnapshot,
) -> tuple[tuple[ReimbursementUploadRole, int], ...]:
    """The immutable snapshot chooses the exact roles and compact upload order."""
    if snapshot.attachment_mode == "excel_only":
        return ((ReimbursementUploadRole.GENERATED_EXCEL, 0),)
    return (
        (ReimbursementUploadRole.GENERATED_PDF, 0),
        (ReimbursementUploadRole.GENERATED_EXCEL, 1),
    )


def is_oa_department_id(value: str) -> bool:
    return bool(_POSITIVE_DECIMAL_IDENTIFIER.fullmatch(value)) and int(value) <= _SIGNED_INT64_MAX


def _validate_snapshot_semantics(snapshot: ReimbursementSnapshot) -> None:
    if (snapshot.snapshot_version == 13) != (snapshot.document_naming is not None):
        raise ValueError("numbered document names require snapshot v13")
    is_general = snapshot.kind == "general"
    if is_general:
        if (
            snapshot.snapshot_version not in {12, 13}
            or snapshot.oa_initiator is not None
            or snapshot.travel_period is not None
            or snapshot.selections.travel_type is not None
            or snapshot.input.trip is not None
            or snapshot.input.trips
            or snapshot.subsidy is not None
            or snapshot.subsidies
            or snapshot.related_approvals
            or snapshot.template.travel_profiles
            or snapshot.detail_order is None
            or snapshot.attachment_mode != "bundle_and_excel"
        ):
            raise ValueError("general reimbursement snapshot contains travel data")
    elif (
        snapshot.snapshot_version == 12
        or snapshot.travel_period is None
        or snapshot.selections.travel_type is None
        or snapshot.input.general_reason
        or snapshot.input.general_approval_ids
        or any(
            item.subject_value or item.category == ExpenseCategory.EXPRESS
            for item in snapshot.input.items
        )
    ):
        raise ValueError("travel reimbursement snapshot contains general expense data")
    trips = snapshot.input.trips or ((snapshot.input.trip,) if snapshot.input.trip else ())
    if snapshot.detail_order is not None:
        if snapshot.snapshot_version < 11:
            raise ValueError("detail order requires snapshot v11")
        if sorted(snapshot.detail_order) != list(range(len(snapshot.input.items))):
            raise ValueError("detail order must contain each expense index exactly once")
    if snapshot.subsidy_description_format is not None and (
        snapshot.snapshot_version < 11 or not (snapshot.subsidy or snapshot.subsidies)
    ):
        raise ValueError("compact subsidy format requires v11 subsidy calculations")
    if snapshot.attendance_description_format is not None and (
        snapshot.snapshot_version < 11
        or not any(item.attendance_dates is not None for item in trips)
    ):
        raise ValueError("attendance description format requires attendance dates")
    if not is_oa_department_id(snapshot.identity.department_id):
        raise ValueError("department id must be a positive signed int64")
    if snapshot.identity.microapp_agent_id > _SIGNED_INT64_MAX:
        raise ValueError("microapp agent id must be a positive signed int64")
    field_keys = tuple(item.logical_key for item in snapshot.template.fields)
    identity_keys = tuple(key for key in _OA_IDENTITY_KEYS if key in field_keys)
    expected_fields = (
        tuple(spec.key for spec in GENERAL_FIELD_SPECS)
        if is_general
        else (*_OA_LOGICAL_KEYS, *identity_keys)
    )
    if field_keys != expected_fields:
        raise ValueError("template fields are incomplete or out of order")
    if snapshot.oa_initiator is not None:
        initiator = snapshot.oa_initiator
        if (
            snapshot.snapshot_version < 11
            or identity_keys != _OA_IDENTITY_KEYS
            or initiator.user_id == snapshot.identity.user_id
            or initiator.union_id == snapshot.identity.union_id
            or not is_oa_department_id(initiator.department_id)
        ):
            raise ValueError("delegated OA initiator is invalid")
    if identity_keys and snapshot.snapshot_version < 11:
        raise ValueError("reimbursement identity fields require snapshot v11")
    if (
        not is_general
        and tuple(item.logical_key for item in snapshot.form_values) != _OA_VALUE_KEYS
    ):
        raise ValueError("form values are incomplete or out of order")
    range_bindings = [
        item for item in snapshot.template.fields if item.component_type == "DDDateRangeField"
    ]
    if range_bindings and (
        {item.logical_key for item in range_bindings} != {"startDate", "endDate", "durationDays"}
        or len({item.component_id for item in range_bindings}) != 1
    ):
        raise ValueError("date range requires all three date bindings")
    expected_ids = len(field_keys) - (2 if range_bindings else 0)
    if len({item.component_id for item in snapshot.template.fields}) != expected_ids:
        raise ValueError("template component ids must be unique")
    if not is_general and not snapshot.related_approvals:
        raise ValueError("related approvals are required")
    if snapshot.snapshot_version < 10:
        if snapshot.attachment_mode is not None or not snapshot.original_files:
            raise ValueError("historical snapshots require original files and two attachments")
    elif snapshot.attachment_mode == "excel_only":
        if snapshot.original_files or snapshot.input.items or snapshot.totals.subsidy_total <= 0:
            raise ValueError(
                "Excel-only snapshots require positive subsidies without items or files"
            )
    elif snapshot.attachment_mode != "bundle_and_excel" or not snapshot.original_files:
        raise ValueError("bundled snapshots require original files")
    if tuple(item.sort_order for item in snapshot.related_approvals) != tuple(
        sorted(item.sort_order for item in snapshot.related_approvals)
    ):
        raise ValueError("related approvals must be ordered")
    if tuple(item.sort_order for item in snapshot.original_files) != tuple(
        sorted(item.sort_order for item in snapshot.original_files)
    ):
        raise ValueError("original files must be ordered")
    if len({item.sort_order for item in snapshot.related_approvals}) != len(
        snapshot.related_approvals
    ):
        raise ValueError("related approval sort orders must be unique")
    if len({item.sort_order for item in snapshot.original_files}) != len(snapshot.original_files):
        raise ValueError("original file sort orders must be unique")
    if len({item.process_instance_id for item in snapshot.related_approvals}) != len(
        snapshot.related_approvals
    ):
        raise ValueError("related approval ids must be unique")
    related_department_ids = [item.originator_department_id for item in snapshot.related_approvals]
    if any(related_department_ids) and any(item is None for item in related_department_ids):
        raise ValueError("related approval department evidence must be complete")
    if len({item.draft_file_id for item in snapshot.original_files}) != len(
        snapshot.original_files
    ):
        raise ValueError("original file ids must be unique")
    if len({item.profile_key for item in snapshot.template.travel_profiles}) != len(
        snapshot.template.travel_profiles
    ) or len({item.process_code for item in snapshot.template.travel_profiles}) != len(
        snapshot.template.travel_profiles
    ):
        raise ValueError("travel profile identities must be unique")
    _validate_template_snapshot(snapshot)
    _validate_business_snapshot(snapshot)
    if snapshot.detail_order is not None:
        attachment_ids = expense_attachment_ids(snapshot.ordered_items)
        if (
            tuple(file.draft_file_id for file in snapshot.original_files[: len(attachment_ids)])
            != attachment_ids
        ):
            raise ValueError("original file order differs from expense order")


def _validate_template_snapshot(snapshot: ReimbursementSnapshot) -> None:
    raw_schema = _load_canonical_json(
        snapshot.template.schema_canonical_json,
        maximum_bytes=2 * 1024 * 1024,
    )
    if not isinstance(raw_schema, dict):
        raise ValueError("template schema must be an object")
    if _canonical_json(raw_schema) != snapshot.template.schema_canonical_json:
        raise ValueError("template schema must use canonical JSON")
    schema = form_schema_from_dict(raw_schema)
    if (
        schema.process_code != snapshot.template.process_code
        or schema.template_name != snapshot.template.template_name
        or schema.fingerprint != snapshot.template.schema_fingerprint
        or raw_schema.get("schemaFingerprint") != schema.fingerprint
    ):
        raise ValueError("template schema identity mismatch")
    components = {item.component_id: item for item in schema.components}
    is_general = snapshot.kind == "general"
    specs = {
        item.key: item
        for item in (GENERAL_FIELD_SPECS if is_general else REIMBURSEMENT_LOGICAL_FIELD_SPECS)
    }
    for binding in snapshot.template.fields:
        component = components.get(binding.component_id)
        if (
            component is None
            or component.component_type != binding.component_type
            or component.label != binding.name
            or component.biz_alias != binding.biz_alias
            or component.component_type not in specs[binding.logical_key].supported_component_types
            or component.disabled
            or component.hidden
            or component.ancestor_disabled
            or component.ancestor_hidden
            or component.in_subtable
            or component.unsupported_container_ancestor
            or (
                binding.logical_key in {"startDate", "endDate"}
                and component.value_format != "yyyy-MM-dd"
            )
        ):
            raise ValueError("template field binding mismatch")
    selection_by_key = {
        "company": snapshot.selections.company,
        "budgetCode": snapshot.selections.budget_code,
        "travelType": snapshot.selections.travel_type,
    }
    bindings = {item.logical_key: item for item in snapshot.template.fields}
    if is_general:
        selection_by_key.pop("travelType")
        if schema_bindings(schema) != {key: item.component_id for key, item in bindings.items()}:
            raise ValueError("general template mapping mismatch")
    for logical_key, selection in selection_by_key.items():
        component = components[bindings[logical_key].component_id]
        if not any(
            option.value == selection.value
            and option.label == selection.label
            and option.key == selection.key
            for option in component.options
        ):
            raise ValueError("selected option is absent from the frozen schema")


def _validate_business_snapshot(snapshot: ReimbursementSnapshot) -> None:
    request = draft_input_from_snapshot(snapshot)
    source_file_id_values = [
        item.source_file_id for item in snapshot.input.items if item.source_file_id is not None
    ]
    dismissed_file_id_values = list(snapshot.input.dismissed_ocr_file_ids)
    if len(source_file_id_values) != len(set(source_file_id_values)):
        raise ValueError("OCR source file ids must be unique")
    if len(dismissed_file_id_values) != len(set(dismissed_file_id_values)):
        raise ValueError("OCR dismissed file ids must be unique")
    source_file_ids = set(source_file_id_values)
    dismissed_file_ids = set(dismissed_file_id_values)
    if source_file_ids.intersection(dismissed_file_ids):
        raise ValueError("OCR disposition cannot be both linked and dismissed")
    terminal_expense_file_ids = {
        item.draft_file_id
        for item in snapshot.original_files
        if item.processing_role == ReimbursementDraftFileRole.EXPENSE_SOURCE.value
        and item.ocr_status
        in {
            ReimbursementOcrStatus.COMPLETE.value,
            ReimbursementOcrStatus.FAILED.value,
        }
    }
    if any(
        item.processing_role == ReimbursementDraftFileRole.EXPENSE_SOURCE.value
        and item.ocr_status == ReimbursementOcrStatus.NOT_REQUESTED.value
        for item in snapshot.original_files
    ):
        raise ValueError("expense source OCR must be complete before submission")
    if terminal_expense_file_ids != source_file_ids | dismissed_file_ids:
        raise ValueError("terminal OCR files require an exact disposition")
    support_ids = {
        item.draft_file_id
        for item in snapshot.original_files
        if item.processing_role == ReimbursementDraftFileRole.ATTACHMENT_ONLY.value
    }
    by_id = {file.draft_file_id: file for file in snapshot.original_files}
    receipt_attachment_ids: set[str] = set()
    for item in snapshot.input.items:
        if item.receipt_attachment_file_ids:
            if snapshot.snapshot_version < 8 or item.source_file_id is not None:
                raise ValueError("receipt attachments require a manual expense in snapshot v8")
            if receipt_attachment_ids.intersection(item.receipt_attachment_file_ids):
                raise ValueError("receipt attachments must belong to one manual expense")
            receipt_attachment_ids.update(item.receipt_attachment_file_ids)
        if len(item.itinerary_file_ids) != len(set(item.itinerary_file_ids)) or not set(
            item.itinerary_file_ids
        ).issubset(support_ids):
            raise ValueError("itinerary must reference active support files")
        if (
            item.requires_itinerary or item.transport_type == "ride_hailing"
        ) and not item.itinerary_file_ids:
            raise ValueError("ride-hailing requires itinerary")
        if (
            item.requires_cny_confirmation
            or (item.original_currency and item.original_currency != "CNY")
        ) and not item.cny_amount_confirmed:
            raise ValueError("expense amount confirmation is required")
        if item.source_file_id is not None and item.receipt_count != 1:
            raise ValueError("one source receipt must have receipt count one")
        for proof_ids, kind in (
            (item.itinerary_file_ids, "itinerary"),
            (item.payment_proof_file_ids, "payment_proof"),
            (item.hotel_bill_file_ids, "hotel_bill"),
            (item.receipt_attachment_file_ids, "other"),
            (item.waybill_file_ids, "waybill"),
        ):
            if len(proof_ids) != len(set(proof_ids)) or any(
                file_id not in support_ids or by_id[file_id].attachment_kind != kind
                for file_id in proof_ids
            ):
                raise ValueError("proof must reference support files of the correct kind")
        if (
            payment_proof_required(
                amount=item.amount,
                category=payment_proof_category(
                    item.category, item.subject_value, item.transport_type
                ),
                receipt_count=(
                    item.receipt_count
                    if snapshot.snapshot_version >= 8 and not item.source_file_id
                    else 1
                ),
            )
            and not item.payment_proof_file_ids
        ):
            raise ValueError("payment proof is required for this receipt")
        if item.category is ExpenseCategory.LODGING and not item.hotel_bill_file_ids:
            raise ValueError("lodging requires hotel stay details")
    if (
        snapshot.input.project.display_text != snapshot.selections.budget_code.label
        or snapshot.input.project.manual_text != snapshot.selections.budget_code.label
    ):
        raise ValueError("workbook project must match the budget label")
    subsidy = _subsidy_from_snapshot(snapshot.subsidy)
    subsidies = tuple(
        item
        for item in (_subsidy_from_snapshot(value) for value in snapshot.subsidies)
        if item is not None
    )
    calculated_subsidies = subsidies or ((subsidy,) if subsidy is not None else ())
    totals = _totals_from_snapshot(snapshot.totals)
    expected_totals = calculate_expense_totals(
        complete_expense_items(request),
        calculated_subsidies,
    )
    if snapshot.snapshot_version >= 10 and not request.items and expected_totals.subsidy_total <= 0:
        raise ValueError("empty reimbursement requires a positive subsidy")
    if (
        money_string(expected_totals.expense_total) != money_string(totals.expense_total)
        or money_string(expected_totals.subsidy_total) != money_string(totals.subsidy_total)
        or money_string(expected_totals.total_amount) != money_string(totals.total_amount)
        or expected_totals.receipt_count != totals.receipt_count
        or expected_totals.uppercase_amount != totals.uppercase_amount
    ):
        raise ValueError("snapshot totals mismatch")
    if snapshot.kind == "general":
        subjects = snapshot_subject_options(snapshot)
        by_value = {option.value: option.label for option in subjects}
        if (
            not request.items
            or snapshot.input.company_value != snapshot.selections.company.value
            or snapshot.input.budget_code_value != snapshot.selections.budget_code.value
            or snapshot.detail_order != general_detail_order(snapshot.input.items, subjects)
            or any(
                item.subject_value not in by_value
                or item.welfare_type is not None
                or item.category != subject_category(by_value[item.subject_value])
                or bool(item.waybill_file_ids and item.category != ExpenseCategory.EXPRESS)
                for item in snapshot.input.items
            )
            or snapshot.form_values
            != _general_form_values(
                request,
                snapshot.ordered_items,
                subjects,
                snapshot.totals,
                legacy_reason=snapshot.input.general_reason,
            )
            or snapshot.excel.file_name != snapshot_document_filename(snapshot)
        ):
            raise ValueError("general reimbursement data differs from the snapshot")
        return
    subsidy_trips = request.trips or ([request.trip] if request.trip is not None else [])
    output_trips = merge_overlapping_subsidy_trips(subsidy_trips)
    if len(calculated_subsidies) != len(output_trips):
        raise ValueError("trip input requires one subsidy calculation per merged period")
    for trip_item, subsidy_item in zip(output_trips, calculated_subsidies, strict=True):
        if snapshot.snapshot_version < 11 and trip_item.attendance_dates is not None:
            raise ValueError("attendance dates require snapshot v11")
        if (
            snapshot.snapshot_version >= 11
            and trip_item.trip_type.value == "same_city_project"
            and trip_item.attendance_dates is None
        ):
            raise ValueError("same-city snapshot requires attendance dates")
        if snapshot.snapshot_version < 9 and any(
            item.adjustment_type != AdjustmentType.TEMPORARY_ABSENCE
            for item in trip_item.excluded_periods
        ):
            raise ValueError("one-way subsidy adjustments require snapshot v9")
        if snapshot.snapshot_version >= 9 and trip_item.attendance_dates is None:
            validate_non_overlapping_exclusions(
                [item.as_period() for item in trip_item.excluded_periods], trip_item.as_period()
            )
        if (
            subsidy_item.trip_type
            != trip_item.subsidy_trip_type(legacy=snapshot.snapshot_version == 6)
            or subsidy_item.calendar_days != (trip_item.end_date - trip_item.start_date).days + 1
            or subsidy_item.related_approval_id != trip_item.related_approval_id
            or money_string(subsidy_item.effective_days * subsidy_item.daily_rate)
            != money_string(subsidy_item.total)
        ):
            raise ValueError("snapshot subsidy mismatch")
        if snapshot.snapshot_version == 6:
            if trip_item.excluded_periods or subsidy_item.excluded_days is not None:
                raise ValueError("legacy snapshots cannot contain excluded periods")
            if trip_item.trip_type.value not in {
                "business",
                "project",
                "same_city_project",
                "internal",
                "overseas",
            }:
                raise ValueError("legacy snapshot category mismatch")
        else:
            recalculated = calculate_subsidy(
                trip_type=trip_item.subsidy_trip_type(),
                period=trip_item.as_period(),
                configured_daily_rate=subsidy_item.daily_rate,
                policy_confirmed=trip_item.policy_confirmed,
                confirmed_effective_days=trip_item.confirmed_effective_days,
                no_subsidy_exception=trip_item.no_subsidy_exception,
                manual_subsidy_amount=trip_item.manual_subsidy_amount,
                related_approval_id=trip_item.related_approval_id,
                excluded_periods=[item.as_period() for item in trip_item.excluded_periods],
                attendance_dates=trip_item.attendance_dates,
            )
            if recalculated != subsidy_item:
                raise ValueError("snapshot subsidy days mismatch")
    start_date = min(item.start_date for item in snapshot.related_approvals)
    end_date = max(item.end_date for item in snapshot.related_approvals)
    if snapshot.travel_period != SnapshotTravelPeriod(
        start_date=start_date,
        end_date=end_date,
        duration_days=(end_date - start_date).days + 1,
    ):
        raise ValueError("travel period mismatch")
    if subsidy_trips:
        reimbursement_start = min(item.start_date for item in subsidy_trips)
        reimbursement_end = max(item.end_date for item in subsidy_trips)
    elif request.items:
        reimbursement_start = min(item.date for item in request.items)
        reimbursement_end = max(item.date for item in request.items)
    else:
        reimbursement_start = start_date
        reimbursement_end = end_date
    # Previously frozen expense-only submissions used the full OA date span.
    # Apply today's per-approval overlap rule only before creating a new snapshot.
    if end_date < reimbursement_start or start_date > reimbursement_end:
        raise ValueError("related approval date mismatch")
    profiles = {item.profile_key: item for item in snapshot.template.travel_profiles}
    options = []
    for related in snapshot.related_approvals:
        profile = profiles.get(related.profile_key)
        if (
            profile is None
            or profile.process_code != related.process_code
            or related.catalog_config_version != snapshot.template.config_version
            or related.end_date < related.start_date
            or related.listed_to_ms < related.listed_from_ms
        ):
            raise ValueError("related approval source mismatch")
        options.append(_profile_selected_type(profile, related.source_travel_type_value))
    if any(item != snapshot.selections.travel_type for item in options):
        raise ValueError("travel type option mismatch")
    if len({item.category_rule_version for item in snapshot.related_approvals}) != 1:
        raise ValueError("inconsistent frozen category rules")
    if any(
        item.source_travel_type_label is not None
        or (item.category_rule_version is not None and item.source_travel_type_value is not None)
        for item in snapshot.related_approvals
    ):
        categories = set()
        for item in snapshot.related_approvals:
            if item.source_travel_type_value is None or item.source_travel_type_label is None:
                raise ValueError("incomplete frozen source category")
            purpose = item.frozen_purpose(snapshot.selections.travel_type.label)
            categories.add((item.source_travel_type_value, purpose))
        if len(categories) != 1:
            raise ValueError("inconsistent frozen source categories")
        _, expected_purpose = categories.pop()
    else:
        expected_purpose = snapshot.related_approvals[0].frozen_purpose(
            snapshot.selections.travel_type.label
        )
    if snapshot.snapshot_version >= 7 and subsidy_trips:
        if expected_purpose is None or any(
            item.trip_type != expected_purpose for item in subsidy_trips
        ):
            raise ValueError("snapshot subsidy category differs from approval")
    expected_values = _snapshot_form_values(
        company=FormOption(**snapshot.selections.company.model_dump()),
        budget=FormOption(**snapshot.selections.budget_code.model_dump()),
        travel_type=FormOption(**snapshot.selections.travel_type.model_dump()),
        start_date=start_date,
        end_date=end_date,
        duration_days=snapshot.travel_period.duration_days,
        items=snapshot.ordered_items,
        subsidy=snapshot.subsidy,
        subsidies=snapshot.subsidies,
        totals=snapshot.totals,
        related=snapshot.related_approvals,
        subsidy_trips=tuple(output_trips),
        detailed_subsidies=snapshot.snapshot_version >= 9,
        attendance_format=snapshot.attendance_description_format or "individual_dates",
        subsidy_format=snapshot.subsidy_description_format,
    )
    if snapshot.form_values != expected_values:
        raise ValueError("stored form values mismatch")
    if snapshot.input.company_value != snapshot.selections.company.value:
        raise ValueError("company selection mismatch")
    if snapshot.input.budget_code_value != snapshot.selections.budget_code.value:
        raise ValueError("budget selection mismatch")
    expected_filename = snapshot_document_filename(snapshot)
    if snapshot.excel.file_name != expected_filename:
        raise ValueError("generated Excel name mismatch")


def draft_input_from_snapshot(snapshot: ReimbursementSnapshot) -> ReimbursementDraftInput:
    project = snapshot.input.project
    project_value: dict[str, object]
    if project.mode == "selected":
        project_value = {"mode": "selected", "id": project.selected_id}
    else:
        project_value = {"mode": "manual", "text": project.manual_text}
    trip = snapshot.input.trip
    trip_value = (
        {
            **trip.model_dump(mode="json", by_alias=True),
            "startTime": trip.start_time.strftime("%H:%M"),
            "endTime": trip.end_time.strftime("%H:%M"),
        }
        if trip is not None
        else None
    )
    trips_value = [
        {
            **item.model_dump(mode="json", by_alias=True),
            "startTime": item.start_time.strftime("%H:%M"),
            "endTime": item.end_time.strftime("%H:%M"),
        }
        for item in snapshot.input.trips
    ]
    return ReimbursementDraftInput.model_validate(
        {
            "ocrDispositionVersion": snapshot.input.ocr_disposition_version,
            "companyValue": snapshot.input.company_value,
            "budgetCodeValue": snapshot.input.budget_code_value,
            "generalApprovalIds": list(snapshot.input.general_approval_ids),
            "project": project_value,
            "trip": trip_value,
            "trips": trips_value,
            "items": [
                item.model_dump(mode="json", by_alias=True, exclude_none=True)
                for item in snapshot.input.items
            ],
            "dismissedOcrFileIds": list(snapshot.input.dismissed_ocr_file_ids),
        }
    )


def _subsidy_from_snapshot(value: SnapshotSubsidy | None) -> SubsidyCalculation | None:
    if value is None:
        return None
    return SubsidyCalculation(
        trip_type=value.trip_type,
        calendar_days=value.calendar_days,
        effective_days=value.effective_days,
        daily_rate=value.daily_rate,
        total=value.total,
        related_approval_id=value.related_approval_id,
        excluded_days=value.excluded_days,
    )


def _totals_from_snapshot(value: SnapshotTotals) -> ExpenseTotals:
    return ExpenseTotals(
        expense_total=value.expense_total,
        subsidy_total=value.subsidy_total,
        total_amount=value.total_amount,
        receipt_count=value.receipt_count,
        uppercase_amount=value.uppercase_amount,
    )


def _validate_attachment_manifest(
    snapshot: ReimbursementSnapshot,
    attachments: Sequence[ApprovalAttachment],
) -> tuple[ApprovalAttachment, ...]:
    if not isinstance(attachments, Sequence) or isinstance(attachments, (str, bytes)):
        raise _snapshot_error("审批附件清单无效，请稍后重试")
    values = tuple(attachments)
    manifest = generated_upload_manifest(snapshot)
    if len(values) != len(manifest) or any(
        not isinstance(item, ApprovalAttachment) for item in values
    ):
        raise _snapshot_error("审批附件数量与提交快照不一致，请稍后重试")
    spaces = {item.space_id for item in values}
    identities = {(item.space_id, item.file_id) for item in values}
    if len(spaces) != 1 or len(identities) != len(values):
        raise _snapshot_error("审批附件标识不一致，请稍后重试")
    if len(manifest) == 2 and (
        values[0].file_type.lower().removeprefix(".") != "pdf" or values[0].file_size <= 0
    ):
        raise _snapshot_error("票据汇总 PDF 必须位于附件清单首位")
    generated = values[-1]
    # DingTalk may safely de-duplicate the committed name (for example by
    # adding "(1)"). Role/order and type prove this is the generated workbook;
    # the OA value must retain the authoritative name returned by commit.
    if generated.file_type.lower().removeprefix(".") != "xlsx" or generated.file_size <= 0:
        raise _snapshot_error("生成的报销 Excel 必须位于附件清单最后")
    return values


def _parse_create_form_value(value: object) -> CreateWorkflowFormValue:
    if not isinstance(value, dict):
        raise ValueError("invalid form value")
    allowed = {"name", "value", "id", "componentType", "bizAlias"}
    if not {"name", "value"} <= set(value) or not set(value) <= allowed:
        raise ValueError("invalid form value keys")
    return CreateWorkflowFormValue(
        name=value["name"],
        value=value["value"],
        component_id=value.get("id"),
        component_type=value.get("componentType"),
        biz_alias=value.get("bizAlias"),
    )


def _load_canonical_json(raw: str, *, maximum_bytes: int) -> object:
    if not isinstance(raw, str) or not raw or len(raw.encode("utf-8")) > maximum_bytes:
        raise ValueError("invalid canonical JSON size")

    def object_pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
        result: dict[str, object] = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate JSON key")
            result[key] = value
        return result

    try:
        return json.loads(
            raw,
            object_pairs_hook=object_pairs,
            parse_constant=lambda _value: (_ for _ in ()).throw(ValueError("invalid number")),
        )
    except (TypeError, ValueError):
        raise ValueError("invalid canonical JSON") from None


def _canonical_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def _verify_sha256(raw: str, expected: str, message: str) -> None:
    if not isinstance(expected, str) or not _SHA256_PATTERN.fullmatch(expected):
        raise _snapshot_error(message)
    observed = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    if not hmac.compare_digest(observed, expected):
        raise _snapshot_error(message)


def _require_snapshot(snapshot: ReimbursementSnapshot) -> ReimbursementSnapshot:
    if not isinstance(snapshot, ReimbursementSnapshot):
        raise TypeError("snapshot must be ReimbursementSnapshot")
    # model_copy(update=...) is intentionally trusted by Pydantic and skips
    # validators. Rebuild the complete tree from primitive values before every
    # downstream use so field constraints and semantic validators both run.
    return ReimbursementSnapshot.model_validate(
        snapshot.model_dump(mode="python", by_alias=True, warnings=False)
    )


def _required_text(value: object) -> str:
    if not isinstance(value, str) or not value.strip() or value != value.strip():
        raise ValueError("required text is invalid")
    return value


def _require_positive_integer(value: object, field_name: str) -> None:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise ValueError(f"{field_name} must be a positive integer")


def _utc_timestamp(value: datetime) -> str:
    if not isinstance(value, datetime):
        raise ValueError("timestamp must be a datetime")
    aware = value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
    return aware.isoformat(timespec="microseconds").replace("+00:00", "Z")


def _snapshot_error(message: str) -> ApiError:
    return ApiError("REIMBURSEMENT_SNAPSHOT_INVALID", message, 409)
