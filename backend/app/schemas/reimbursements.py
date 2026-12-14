from __future__ import annotations

from decimal import Decimal
from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    TypeAdapter,
    field_validator,
    model_validator,
)

from app.domain.categories import ExpenseCategory
from app.domain.money import (
    MAX_ORIGINAL_AMOUNT,
    MAX_REIMBURSEMENT_AMOUNT,
    quantize_money,
    quantize_original_amount,
)
from app.domain.subsidy import MAX_ATTENDANCE_DATES, AdjustmentType
from app.models.reimbursement import ReimbursementKind
from app.schemas.excel import ExcelGenerateRequest, ManualProjectInput, SelectedProjectInput
from app.schemas.expenses import (
    MAX_CONFIRMED_EFFECTIVE_DAYS,
    MAX_EXPENSE_ITEMS_HARD_LIMIT,
    TripPurpose,
)
from app.schemas.primitives import DecimalString, StrictCalendarDate

MAX_RELATED_APPROVALS = 20
_LEGACY_EFFECTIVE_DAYS = TypeAdapter(
    Annotated[DecimalString, Field(ge=0, le=MAX_CONFIRMED_EFFECTIVE_DAYS)]
)
CURRENT_OCR_DISPOSITION_VERSION = 1
RailType = Literal["high_speed", "emu", "regular", "unknown"]


class BudgetProjectInput(ManualProjectInput):
    """The complete OA option label is also the workbook project text."""

    text: str = Field(min_length=1, max_length=2048)


class ReimbursementEditingExcludedPeriodInput(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    adjustment_type: AdjustmentType = Field(
        default=AdjustmentType.TEMPORARY_ABSENCE,
        alias="type",
        exclude_if=lambda value: value == AdjustmentType.TEMPORARY_ABSENCE,
    )

    start_date: str = Field(default="", alias="startDate", max_length=10)
    start_time: str = Field(default="", alias="startTime", max_length=5)
    end_date: str = Field(default="", alias="endDate", max_length=10)
    end_time: str = Field(default="", alias="endTime", max_length=5)


class ReimbursementEditingTripInput(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    trip_type: TripPurpose = Field(alias="tripType")
    related_approval_id: str | None = Field(
        default=None, alias="relatedApprovalId", min_length=1, max_length=128
    )
    start_date: str = Field(default="", alias="startDate", max_length=10)
    start_time: str = Field(default="", alias="startTime", max_length=5)
    end_date: str = Field(default="", alias="endDate", max_length=10)
    end_time: str = Field(default="", alias="endTime", max_length=5)
    policy_confirmed: bool = Field(default=False, alias="policyConfirmed")
    attendance_dates: list[Annotated[str, StringConstraints(max_length=10)]] | None = Field(
        default=None,
        alias="attendanceDates",
        max_length=MAX_ATTENDANCE_DATES,
        exclude_if=lambda value: value is None,
    )
    pending_attendance_dates: list[Annotated[str, StringConstraints(max_length=10)]] = Field(
        default_factory=list,
        alias="pendingAttendanceDates",
        max_length=MAX_ATTENDANCE_DATES,
        exclude_if=lambda value: not value,
    )
    excluded_periods: list[ReimbursementEditingExcludedPeriodInput] = Field(
        default_factory=list,
        alias="excludedPeriods",
        max_length=100,
        exclude_if=lambda value: not value,
    )
    confirmed_effective_days: str = Field(default="", alias="confirmedEffectiveDays")
    no_subsidy_exception: bool = Field(default=False, alias="noSubsidyException")
    manual_subsidy_amount: str | None = Field(
        default=None,
        alias="manualSubsidyAmount",
        max_length=32,
        exclude_if=lambda value: value is None,
    )

    @field_validator("confirmed_effective_days")
    @classmethod
    def allow_exact_legacy_effective_days(cls, value: str) -> str:
        # Long values can come from old calculation input. Preserve their precision
        # while keeping the edit field's normal length limit for unfinished text.
        if len(value) > 32:
            _LEGACY_EFFECTIVE_DAYS.validate_python(value)
        return value


class ReimbursementEditingStateInput(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    include_subsidy: bool = Field(alias="includeSubsidy")
    legacy_subsidy_review_required: bool = Field(
        default=False, alias="legacySubsidyReviewRequired", strict=True,
        exclude_if=lambda value: not value,
    )
    trip: ReimbursementEditingTripInput
    trips: list[ReimbursementEditingTripInput] = Field(default_factory=list, max_length=20)


class ReimbursementDraftExpenseItemInput(BaseModel):
    """Persist unfinished edits; review/export separately require complete lines."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    category: ExpenseCategory
    subject_value: str | None = Field(
        default=None,
        alias="subjectValue",
        min_length=1,
        max_length=500,
        exclude_if=lambda value: value is None,
    )
    welfare_type: Literal["express", "other"] | None = Field(
        default=None,
        alias="welfareType",
        exclude_if=lambda value: value is None,
    )
    waybill_file_ids: list[str] = Field(
        default_factory=list,
        alias="waybillFileIds",
        max_length=100,
        exclude_if=lambda value: not value,
    )
    date: StrictCalendarDate | None = None
    display_date: str = Field(default="", alias="displayDate", max_length=100)
    description: str = Field(default="", max_length=500)
    date_edited: bool = Field(
        default=False, alias="dateEdited", strict=True, exclude_if=lambda value: not value
    )
    description_edited: bool = Field(
        default=False,
        alias="descriptionEdited",
        strict=True,
        exclude_if=lambda value: not value,
    )
    amount: DecimalString | None = Field(default=None, ge=0, le=MAX_REIMBURSEMENT_AMOUNT)
    receipt_count: int = Field(default=1, alias="receiptCount", ge=1, le=10_000)
    itinerary_file_ids: list[str] = Field(
        default_factory=list, alias="itineraryFileIds", max_length=100
    )
    itinerary_auto_match_disabled: bool = Field(
        default=False, alias="itineraryAutoMatchDisabled", strict=True
    )
    payment_proof_file_ids: list[str] = Field(
        default_factory=list, alias="paymentProofFileIds", max_length=100
    )
    hotel_bill_file_ids: list[str] = Field(
        default_factory=list, alias="hotelBillFileIds", max_length=100
    )
    receipt_attachment_file_ids: list[str] = Field(
        default_factory=list,
        alias="receiptAttachmentFileIds",
        max_length=100,
        exclude_if=lambda value: not value,
    )
    rail_type: RailType = Field(default="unknown", alias="railType")
    requires_itinerary: bool = Field(default=False, alias="requiresItinerary", strict=True)
    transport_type: Literal["ride_hailing", "taxi", "rail", "hotel", "other"] | None = Field(
        default=None, alias="transportType"
    )
    original_currency: str | None = Field(
        default=None, alias="originalCurrency", pattern=r"^[A-Z]{3}$"
    )
    original_amount: DecimalString | None = Field(
        default=None, alias="originalAmount", ge=0, le=MAX_ORIGINAL_AMOUNT
    )
    original_details_edited: bool = Field(
        default=False,
        alias="originalDetailsEdited",
        strict=True,
        exclude_if=lambda value: value is False,
    )
    cny_amount_confirmed: bool = Field(default=False, alias="cnyAmountConfirmed", strict=True)
    requires_cny_confirmation: bool = Field(
        default=False, alias="requiresCnyConfirmation", strict=True
    )

    @field_validator("date", "amount", mode="before")
    @classmethod
    def normalize_unfinished_value(cls, value: object) -> object:
        return None if value == "" else value

    @field_validator("display_date", "description")
    @classmethod
    def strip_editing_text(cls, value: str) -> str:
        return value.strip()

    @field_validator("amount")
    @classmethod
    def normalize_amount(cls, value: Decimal | None) -> Decimal | None:
        if value is not None:
            if value.as_tuple().exponent < -2:
                raise ValueError("amount supports at most two decimal places")
            return quantize_money(value)
        return value

    @field_validator("original_amount")
    @classmethod
    def normalize_original_amount(cls, value: Decimal | None) -> Decimal | None:
        if value is not None:
            if value.as_tuple().exponent < -2:
                raise ValueError("original amount supports at most two decimal places")
            return quantize_original_amount(value)
        return value

    @field_validator("category")
    @classmethod
    def reject_subsidy(cls, value: ExpenseCategory) -> ExpenseCategory:
        if value is ExpenseCategory.SUBSIDY:
            raise ValueError("subsidy is calculated by the server")
        return value

    @field_validator(
        "itinerary_file_ids",
        "payment_proof_file_ids",
        "hotel_bill_file_ids",
        "receipt_attachment_file_ids",
        "waybill_file_ids",
    )
    @classmethod
    def normalize_itinerary_ids(cls, values: list[str]) -> list[str]:
        result = [value.strip() for value in values]
        if any(not value or len(value) > 36 for value in result) or len(result) != len(set(result)):
            raise ValueError("proof file ids must contain unique valid file ids")
        return result

    source_file_id: str | None = Field(
        default=None,
        alias="sourceFileId",
        min_length=1,
        max_length=36,
    )

    @field_validator("source_file_id")
    @classmethod
    def normalize_source_file_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not normalized:
            raise ValueError("sourceFileId must not be blank")
        return normalized

    @model_validator(mode="after")
    def normalize_itinerary_requirement(self) -> ReimbursementDraftExpenseItemInput:
        if self.source_file_id and self.receipt_attachment_file_ids:
            raise ValueError("receipt attachments are only available for manual expenses")
        if self.transport_type is None and self.requires_itinerary:
            self.transport_type = "ride_hailing"
        self.requires_itinerary = self.transport_type == "ride_hailing"
        return self


class GeneralApprovalSummaryField(BaseModel):
    model_config = ConfigDict(extra="forbid")

    label: str = Field(min_length=1, max_length=40)
    value: str = Field(min_length=1, max_length=160)


class GeneralApprovalSummary(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    process_instance_id: str = Field(alias="processInstanceId", min_length=1, max_length=128)
    title: str
    business_id: str = Field(alias="businessId")
    status: str
    result: str | None = None
    created_at: str = Field(alias="createdAt")
    summary_fields: list[GeneralApprovalSummaryField] = Field(
        default_factory=list, alias="summaryFields", max_length=3
    )


class ReimbursementDraftInput(ExcelGenerateRequest):
    """Editable values whose authoritative result is recalculated by the server."""

    ocr_disposition_version: Literal[1] = Field(default=1, alias="ocrDispositionVersion")
    company_value: str = Field(default="", alias="companyValue", max_length=2048)
    accounting_source_verified: bool = Field(
        default=False, alias="accountingSourceVerified", strict=True
    )
    budget_code_value: str = Field(default="", alias="budgetCodeValue", max_length=2048)
    # Read compatibility for drafts created before the form used only expense descriptions.
    general_reason: str = Field(default="", alias="generalReason", max_length=1500)
    general_approval_ids: list[Annotated[str, StringConstraints(min_length=1, max_length=128)]] = (
        Field(
            default_factory=list,
            alias="generalApprovalIds",
            max_length=MAX_RELATED_APPROVALS,
        )
    )
    general_approval_summaries: list[GeneralApprovalSummary] = Field(
        default_factory=list, alias="generalApprovalSummaries", max_length=MAX_RELATED_APPROVALS
    )
    project: (
        Annotated[SelectedProjectInput | BudgetProjectInput, Field(discriminator="mode")] | None
    ) = None
    editing_state: ReimbursementEditingStateInput | None = Field(default=None, alias="editingState")
    items: list[ReimbursementDraftExpenseItemInput] = Field(
        max_length=MAX_EXPENSE_ITEMS_HARD_LIMIT,
    )
    dismissed_ocr_file_ids: list[str] = Field(
        default_factory=list,
        alias="dismissedOcrFileIds",
        max_length=MAX_EXPENSE_ITEMS_HARD_LIMIT,
    )

    @field_validator("company_value", "budget_code_value")
    @classmethod
    def normalize_oa_option_value(cls, value: str) -> str:
        normalized = value.strip()
        return normalized

    @field_validator("dismissed_ocr_file_ids")
    @classmethod
    def normalize_dismissed_ocr_file_ids(cls, values: list[str]) -> list[str]:
        normalized = [value.strip() for value in values]
        if any(not value or len(value) > 36 for value in normalized):
            raise ValueError("dismissedOcrFileIds contains an invalid file id")
        return normalized

    @model_validator(mode="after")
    def validate_ocr_file_dispositions(self) -> ReimbursementDraftInput:
        if len(self.general_approval_ids) != len(set(self.general_approval_ids)):
            raise ValueError("approval selection must be unique")
        source_ids = [item.source_file_id for item in self.items if item.source_file_id is not None]
        dismissed_ids = self.dismissed_ocr_file_ids
        if len(source_ids) != len(set(source_ids)):
            raise ValueError("sourceFileId values must be unique within a draft")
        if len(dismissed_ids) != len(set(dismissed_ids)):
            raise ValueError("dismissedOcrFileIds values must be unique within a draft")
        if set(source_ids).intersection(dismissed_ids):
            raise ValueError("an OCR file cannot be both linked and dismissed")
        return self


class CreateReimbursementDraftRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    expected_revision: int = Field(alias="expectedRevision", ge=0, le=0, strict=True)
    reuse_existing: bool = Field(default=False, alias="reuseExisting", strict=True)
    kind: ReimbursementKind = ReimbursementKind.TRAVEL
    expected_department_id: str | None = Field(
        default=None,
        alias="expectedDepartmentId",
        max_length=128,
    )
    expected_department_name: str | None = Field(
        default=None,
        alias="expectedDepartmentName",
        max_length=255,
    )
    replaces_draft_id: str | None = Field(default=None, alias="replacesDraftId", max_length=36)
    replaces_draft_revision: int | None = Field(
        default=None, alias="replacesDraftRevision", ge=1, strict=True
    )
    input: ReimbursementDraftInput

    @model_validator(mode="after")
    def replacement_pair(self):
        if (self.replaces_draft_id is None) != (self.replaces_draft_revision is None):
            raise ValueError("replacement identity and revision must be provided together")
        return self


class UpdateReimbursementDraftRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    expected_revision: int = Field(alias="expectedRevision", ge=1, strict=True)
    input: ReimbursementDraftInput


class DraftRevisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    expected_revision: int = Field(alias="expectedRevision", ge=1, strict=True)


class ReplaceGeneralApprovalsRequest(DraftRevisionRequest):
    instance_ids: list[
        Annotated[str, StringConstraints(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")]
    ] = Field(alias="instanceIds", max_length=MAX_RELATED_APPROVALS)

    @field_validator("instance_ids")
    @classmethod
    def validate_unique_ids(cls, values: list[str]) -> list[str]:
        if len(values) != len(set(values)):
            raise ValueError("approval ids must be unique")
        return values


class TravelApprovalQueryWindowInput(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    from_date: StrictCalendarDate = Field(alias="from")
    to_date: StrictCalendarDate = Field(alias="to")


class RelatedApprovalSelectionInput(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    process_instance_id: str = Field(
        alias="processInstanceId",
        min_length=1,
        max_length=128,
    )
    profile_key: str = Field(alias="profileKey", min_length=1, max_length=64)
    query_window: TravelApprovalQueryWindowInput = Field(alias="queryWindow")

    @field_validator("process_instance_id", "profile_key")
    @classmethod
    def normalize_identifier(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("identifier must not be blank")
        return normalized


class ReplaceRelatedApprovalsRequest(DraftRevisionRequest):
    selections: list[RelatedApprovalSelectionInput] = Field(
        max_length=MAX_RELATED_APPROVALS,
    )

    @model_validator(mode="after")
    def reject_duplicate_instances(self) -> ReplaceRelatedApprovalsRequest:
        instance_ids = [item.process_instance_id for item in self.selections]
        if len(instance_ids) != len(set(instance_ids)):
            raise ValueError("related approval instances must be unique")
        return self


class WorkspaceCandidate(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    id: str = Field(min_length=1, max_length=36)
    revision: int = Field(ge=1, strict=True)


class OpenWorkspaceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    kind: ReimbursementKind = ReimbursementKind.TRAVEL
    draft_id: str = Field(alias="draftId", min_length=1, max_length=36)
    candidates: list[WorkspaceCandidate] | None = Field(default=None, min_length=1, max_length=100)
    workspace_version: str | None = Field(
        default=None, alias="workspaceVersion", pattern=r"^[0-9a-f]{64}$"
    )
    expected_revision: int | None = Field(default=None, alias="expectedRevision", ge=1, strict=True)

    @model_validator(mode="after")
    def require_one_confirmation_format(self) -> OpenWorkspaceRequest:
        if self.candidates is not None:
            if self.workspace_version is None and self.expected_revision is None:
                return self
        elif self.workspace_version is not None and self.expected_revision is not None:
            return self
        raise ValueError("provide either candidates or workspaceVersion with expectedRevision")


class CorrectDraftDepartmentRequest(DraftRevisionRequest):
    department_id: str | None = Field(
        default=None, alias="departmentId", min_length=1, max_length=128
    )
    selection: RelatedApprovalSelectionInput | None = None
