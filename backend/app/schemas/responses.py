"""Stable response fields for the reimbursement API's OpenAPI description."""

from datetime import date, datetime
from typing import Any, Literal, NotRequired

from typing_extensions import TypedDict

from app.models.reimbursement import (
    ReimbursementAttachmentKind,
    ReimbursementDraftFileRole,
    ReimbursementDraftFileStatus,
    ReimbursementDraftStatus,
    ReimbursementKind,
    ReimbursementOcrStatus,
    ReimbursementSubmissionStatus,
)
from app.schemas.reimbursements import ReimbursementDraftInput, TravelApprovalQueryWindowInput


class DepartmentData(TypedDict):
    id: str
    name: str


class DirectoryDepartment(DepartmentData):
    parentId: str


class DepartmentDirectoryData(TypedDict):
    items: list[DirectoryDepartment] | None
    version: str | None
    syncing: bool
    error: str | None
    requestId: str | None


class SessionUserData(TypedDict):
    userId: str
    name: str


class AuthSessionData(TypedDict):
    user: SessionUserData
    departments: list[DepartmentData]
    selectedDepartment: DepartmentData | None
    isAdmin: bool
    csrfToken: str
    canDelegateReimbursements: NotRequired[bool]
    operator: NotRequired[SessionUserData]
    reimbursementContext: NotRequired[str]


class DraftSummaryData(TypedDict):
    id: str
    kind: NotRequired[ReimbursementKind]
    status: ReimbursementDraftStatus
    revision: int
    department: DepartmentData
    templateConfigVersion: int
    relatedApprovalCount: int
    expiresAt: datetime
    createdAt: datetime
    updatedAt: datetime
    lockedAt: datetime | None
    workspaceRetired: NotRequired[bool]
    recoverySourceDraftId: NotRequired[str]
    recoveryPending: NotRequired[bool]
    itemCount: NotRequired[int]
    fileCount: NotRequired[int]
    itemDescriptions: NotRequired[list[str]]


class DraftTemplateData(TypedDict):
    processCode: str
    configVersion: int
    schemaFingerprint: str


class DraftAmountComponents(TypedDict):
    expenseTotal: str
    subsidyTotal: str
    receiptCount: int
    subsidy: NotRequired[dict[str, Any] | None]
    subsidies: NotRequired[list[dict[str, Any]]]


class DraftTotalsData(DraftAmountComponents):
    totalAmount: str
    uppercaseAmount: str


class ExceededDraftTotalsData(DraftAmountComponents):
    totalExceeded: Literal[True]
    totalAmount: None
    uppercaseAmount: None


class RelatedApprovalSummaryData(TypedDict):
    count: int
    startDate: date
    endDate: date


class RelatedApprovalData(TypedDict):
    processInstanceId: str
    profileKey: str
    sourceProcessCode: str
    sourceTravelTypeValue: NotRequired[str]
    originatorDepartmentId: NotRequired[str]
    title: str
    businessId: str
    startDate: date
    endDate: date
    queryWindow: TravelApprovalQueryWindowInput
    verifiedAt: datetime


class SubmittedDetailsData(TypedDict):
    employeeName: str
    companyLabel: str
    budgetLabel: str
    travelTypeLabel: str
    subjectLabels: NotRequired[dict[str, str]]


class DraftFields(DraftSummaryData):
    template: DraftTemplateData
    input: ReimbursementDraftInput
    attachmentMode: NotRequired[Literal["excel_only", "bundle_and_excel"]]
    submittedDetails: NotRequired[SubmittedDetailsData]
    relatedApprovals: list[RelatedApprovalData]
    relatedApprovalSummary: RelatedApprovalSummaryData | None


class DraftData(DraftFields):
    totals: DraftTotalsData


class DraftReadData(DraftFields):
    totals: DraftTotalsData | ExceededDraftTotalsData


class WorkspaceData(TypedDict):
    items: list[DraftSummaryData]
    total: int
    workspaceVersion: NotRequired[str]


class OpenWorkspaceData(TypedDict):
    selectedDepartment: DepartmentData
    reimbursementContext: NotRequired[str]


class DraftFileData(TypedDict):
    id: str
    uploadOperationId: NotRequired[str]
    name: str
    role: ReimbursementDraftFileRole
    attachmentKind: ReimbursementAttachmentKind | None
    hotelBillDetails: dict[str, Any] | None
    sortOrder: int
    status: ReimbursementDraftFileStatus
    mediaType: str
    sizeBytes: int
    ocrStatus: ReimbursementOcrStatus
    ocrStale: bool
    ocrInterruptedRequestId: NotRequired[str]
    ocrResult: Any
    paymentDetails: dict[str, Any] | None
    waybillDetails: NotRequired[dict[str, Any] | None]
    materialEdits: NotRequired[dict[str, Any] | None]
    materialClassification: dict[str, Any] | None


class DraftFileListData(TypedDict):
    draftId: str
    revision: int
    items: list[DraftFileData]
    pendingUploads: NotRequired[list[dict[str, Any]]]


class DraftFileMutationData(TypedDict):
    draftId: str
    revision: int
    file: DraftFileData


class SubmissionErrorData(TypedDict):
    code: str
    message: str
    requestId: str


class SubmissionData(TypedDict):
    submissionId: str
    draftId: str
    status: ReimbursementSubmissionStatus
    statusVersion: int
    attemptCount: int
    processInstanceId: str | None
    businessId: str | None
    approvalUrl: str | None
    error: SubmissionErrorData | None
    recoveryAvailability: NotRequired[Literal["available", "expired", "unavailable"]]
    pollAfterMs: int
    createdAt: datetime
    updatedAt: datetime
    submittedAt: datetime | None
