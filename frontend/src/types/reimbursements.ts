import type {
  ExcelExpenseItemInput,
  ExcelGeneratePayload,
  ExpenseTotals,
  ExpenseItem,
  ExcelProjectInput,
  TripInput,
} from '@/types/expenses'
import type { HotelBillDetails, MaterialEdits, PaymentDetails, WaybillDetails } from '@/types/materialDetails'
import { isItineraryOcrResult, type ItineraryOcrResult, type OcrReceiptCandidate, type OcrReceiptError } from '@/types/receipts'
import type { OaFormOption } from '@/types/oa'

export type ReimbursementKind = 'travel' | 'general'

export const MAX_RELATED_APPROVALS = 20

export interface GeneralApproval {
  processInstanceId: string
  processCode?: string
  title: string
  businessId: string
  status: string
  result?: string | null
  createdAt: string
  summaryFields?: { label: string; value: string }[]
}

export interface SavedGeneralApprovalDiagnostics {
  failures?: { processInstanceId: string; code: string; message: string }[]
  requestId?: string
}

export type GeneralApprovalIncompleteReason = 'directory' | 'directoryLimit' | 'list' | 'detail' | 'pagination' | 'limit' | 'quota'
  | 'rate' | 'permission' | 'date' | 'ip' | 'credentials' | 'timeout' | 'connection' | 'busy'

export interface GeneralApprovalTemplate {
  processCode: string
  name: string
}

export interface GeneralApprovalSearchResult {
  requestId?: string
  queryPolicy?: { revision: string; restricted: boolean; excludedTemplateCount: number }
  reused?: boolean
  templates?: GeneralApprovalTemplate[]
  items: GeneralApproval[]
  complete: boolean
  nextCursor?: string
  incompleteReasons?: GeneralApprovalIncompleteReason[]
  batchIncompleteReasons?: GeneralApprovalIncompleteReason[]
}

export type ReimbursementDraftStatus =
  | 'DRAFT'
  | 'REVIEW_READY'
  | 'LOCKED'
  | 'EXPIRED'

export interface ReimbursementDraftExpenseItemInput extends Omit<ExcelExpenseItemInput, 'date' | 'amount'> {
  date: string | null
  amount: string | null
  sourceFileId?: string
  itineraryFileIds?: string[]
  itineraryAutoMatchDisabled?: boolean
  paymentProofFileIds?: string[]
  hotelBillFileIds?: string[]
  receiptAttachmentFileIds?: string[]
  waybillFileIds?: string[]
  welfareType?: 'express' | 'other'
  subjectValue?: string
  railType?: ExpenseItem['railType']
  requiresItinerary?: boolean
  transportType?: ExpenseItem['transportType']
  originalCurrency?: string
  originalAmount?: string
  originalDetailsEdited?: boolean
  cnyAmountConfirmed?: boolean
  requiresCnyConfirmation?: boolean
  dateEdited?: boolean
  descriptionEdited?: boolean
}

export interface ReimbursementDraftInput extends Omit<ExcelGeneratePayload, 'items' | 'project'> {
  generalApprovalIds?: string[]
  generalApprovalSummaries?: GeneralApproval[]
  project?: ExcelProjectInput | null
  editingState?: {
    includeSubsidy: boolean
    legacySubsidyReviewRequired?: boolean
    trip: TripInput
    trips?: TripInput[]
  }
  ocrDispositionVersion: 1
  companyValue: string
  accountingSourceVerified?: boolean
  budgetCodeValue: string
  items: ReimbursementDraftExpenseItemInput[]
  dismissedOcrFileIds: string[]
}

export interface ReimbursementDraftDepartment {
  id: string
  name: string
}

export interface ReimbursementDraftTemplateBinding {
  processCode: string
  configVersion: number
  schemaFingerprint: string
}

export interface ReimbursementDraftSummary {
  itemCount?: number
  fileCount?: number
  itemDescriptions?: string[]
  kind?: ReimbursementKind
  id: string
  status: ReimbursementDraftStatus
  revision: number
  department: ReimbursementDraftDepartment
  templateConfigVersion: number
  relatedApprovalCount: number
  expiresAt: string
  createdAt: string
  updatedAt: string
  lockedAt: string | null
  recoverySourceDraftId?: string
  workspaceRetired?: boolean
  recoveryPending?: boolean
}

export interface ReimbursementRelatedApprovalQueryWindow {
  startTimeMs: number
  endTimeMs: number
}

export interface ReimbursementRelatedApproval {
  sourceTravelTypeValue?: string
  originatorDepartmentId?: string
  processInstanceId: string
  profileKey: string
  sourceProcessCode: string
  title: string
  businessId: string
  startDate: string
  endDate: string
  queryWindow: ReimbursementRelatedApprovalQueryWindow
  verifiedAt: string
}

export interface ReimbursementRelatedApprovalSummary {
  count: number
  startDate: string
  endDate: string
}

type DraftTotals = (ExpenseTotals & { totalExceeded?: false })
  | (Omit<ExpenseTotals, 'totalAmount' | 'uppercaseAmount'> & {
    totalExceeded: true
    totalAmount: null
    uppercaseAmount: null
  })

export interface ReimbursementDraft extends ReimbursementDraftSummary {
  template: ReimbursementDraftTemplateBinding
  input: ReimbursementDraftInput
  totals: DraftTotals
  attachmentMode?: 'excel_only' | 'bundle_and_excel'
  submittedDetails?: { employeeName: string; companyLabel: string; budgetLabel: string; travelTypeLabel: string; subjectLabels?: Record<string, string> }
  relatedApprovals: ReimbursementRelatedApproval[]
  relatedApprovalSummary: ReimbursementRelatedApprovalSummary | null
}

export interface ReimbursementSubmissionHistoryEntry {
  beneficiaryName?: string
  totalAmount?: string
  budgetLabel?: string
  department?: ReimbursementDraftDepartment
  kind?: ReimbursementKind
  id: string
  lockedAt: string
  relatedApprovalCount: number
}

export interface OaReimbursementTravelProfile {
  travelTypeMappings?: Record<string, OaFormOption>
  subsidyTripTypeMappings?: Record<string, TripInput['tripType'] | null>
  profileKey: string
  displayName: string
  processCode: string
  schemaFingerprint: string
  travelTypeOption: OaFormOption
  subsidyTripType?: TripInput['tripType'] | null
}

export interface OaReimbursementOptions {
  attendanceCalendar?: import('./attendance').AttendanceCalendar
  templateConfigVersion: number
  reimbursementProcessCode: string
  companyOptions: OaFormOption[]
  budgetCodeOptions: OaFormOption[]
  subjectOptions?: (OaFormOption & { categoryId: string })[]
  travelProfiles: OaReimbursementTravelProfile[]
}

export interface OaTravelApprovalQueryWindow {
  from: string
  to: string
}

export interface OaTravelApproval {
  processInstanceId: string
  profileKey: string
  profileDisplayName: string
  sourceProcessCode: string
  travelTypeOption: OaFormOption
  subsidyTripType?: TripInput['tripType'] | null
  sourceTravelTypeValue?: string | null
  companyOption?: OaFormOption | null
  budgetCodeOption?: OaFormOption | null
  unavailableReason?: string | null
  title: string
  businessId: string
  originatorDepartmentId?: string
  startDate: string
  endDate: string
  createdAt: string
  finishedAt: string | null
}

export interface OaTravelApprovalList {
  templateConfigVersion: number
  reimbursementOptions?: OaReimbursementOptions
  queryWindow: OaTravelApprovalQueryWindow
  items: OaTravelApproval[]
}

export interface ReimbursementRelatedApprovalSelection {
  processInstanceId: string
  profileKey: string
  queryWindow: {
    from: string
    to: string
  }
}

export type ReimbursementDraftFileRole =
  | 'EXPENSE_SOURCE'
  | 'ATTACHMENT_ONLY'

export type ReimbursementAttachmentKind = 'itinerary' | 'payment_proof' | 'hotel_bill' | 'waybill' | 'other'

export type ReimbursementDraftFileStatus =
  | 'RESERVED'
  | 'WRITING'
  | 'ACTIVE'
  | 'FAILED'
  | 'DELETING'
  | 'PURGED'

export type ReimbursementDraftFileOcrStatus =
  | 'NOT_REQUESTED'
  | 'RUNNING'
  | 'COMPLETE'
  | 'FAILED'

export interface ReimbursementDraftFile {
  id: string
  uploadOperationId?: string
  name: string
  role: ReimbursementDraftFileRole
  attachmentKind: ReimbursementAttachmentKind
  sortOrder: number
  status: ReimbursementDraftFileStatus
  mediaType: string
  sizeBytes: number
  ocrStatus: ReimbursementDraftFileOcrStatus
  ocrStale?: boolean
  ocrInterruptedRequestId?: string
  ocrResult: OcrReceiptCandidate | ItineraryOcrResult | null
  paymentDetails?: PaymentDetails | null
  hotelBillDetails?: HotelBillDetails | null
  waybillDetails?: WaybillDetails | null
  materialEdits?: MaterialEdits | null
  materialClassification?: {
    status: 'pending' | 'classified' | 'needs_confirmation' | 'confirmed'
    kind: 'expense' | ReimbursementAttachmentKind | 'unknown'
    reason: string | null
    reasonCode?: 'single_page_required' | 'incomplete_read'
    pageCount: number | null
    manualAssociation?: boolean
    error?: OcrReceiptError | null
  } | null
}

export function receiptOcrResult(file: ReimbursementDraftFile | undefined): OcrReceiptCandidate | null {
  const result = file?.ocrResult
  return result && !isItineraryOcrResult(result) ? result : null
}

export interface ReimbursementDraftFileList {
  draftId: string
  revision: number
  items: ReimbursementDraftFile[]
  pendingUploads?: ReimbursementPendingUpload[]
}

export interface ReimbursementPendingUpload {
  id: string
  name: string
  status: 'RESERVED' | 'WRITING'
}

export interface ReimbursementDraftFileMutation {
  draftId: string
  revision: number
  file: ReimbursementDraftFile
}

export interface ReimbursementDraftFileDeletion {
  draftId: string
  revision: number
  deletedFileId: string
}

export interface ReimbursementDraftDeletion {
  deletedDraftId: string
}

export interface ReimbursementDraftFileUpdate {
  expectedRevision: number
  role?: ReimbursementDraftFileRole
  attachmentKind?: ReimbursementAttachmentKind
  name?: string
  materialEdits?: MaterialEdits
}

export interface ReimbursementDraftOcrInput {
  expectedRevision: number
  tripYear?: number
  allowUploadOverlap?: boolean
}

export interface ReimbursementExcelPreview {
  blob: Blob
  filename: string
}

export interface ReimbursementExcelPreviewTicket {
  downloadUrl: string
  downloadToken: string
  fileType: 'xlsx'
}

export type ReimbursementSubmissionStatus =
  | 'QUEUED'
  | 'VALIDATING'
  | 'GENERATING_EXCEL'
  | 'UPLOADING'
  | 'OA_CREATING'
  | 'VERIFYING'
  | 'FAILED_RETRYABLE'
  | 'RECONCILING'
  | 'ORPHAN_CLEANUP'
  | 'SUBMITTED'
  | 'FAILED_FINAL'
  | 'MANUAL_REVIEW'

export interface ReimbursementSubmissionError {
  code: string
  message: string
  requestId?: string
}

export interface ReimbursementSubmission {
  submissionId: string
  draftId: string
  status: ReimbursementSubmissionStatus
  statusVersion: number
  attemptCount: number
  processInstanceId: string | null
  businessId: string | null
  approvalUrl: string | null
  error: ReimbursementSubmissionError | null
  recoveryAvailability?: 'available' | 'expired' | 'unavailable'
  pollAfterMs: number
  createdAt: string
  updatedAt: string
  submittedAt: string | null
}

export interface SubmitReimbursementInput {
  expectedRevision: number
  expectedTotalAmount?: string
}
