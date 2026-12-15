import { attachmentKindLabels, expenseProofFields } from '@/utils/materialKinds'
import type { ExpenseItem, RailType } from '@/types/expenses'
import type { OcrReceiptCandidate } from '@/types/receipts'
import { receiptOcrResult, type ReimbursementAttachmentKind, type ReimbursementDraftFile } from '@/types/reimbursements'
import { moneyToCents } from '@/utils/money'

export const MAX_EXPENSE_MATERIALS_PER_KIND = 100

type ExpenseProofReferences = Pick<ExpenseItem, typeof expenseProofFields[ReimbursementAttachmentKind]>
type LinkedProofReferences = Pick<ExpenseItem, 'itineraryFileIds' | 'paymentProofFileIds' | 'hotelBillFileIds' | 'waybillFileIds'>
type CourierInvoiceFields = Pick<ExpenseItem, 'category' | 'welfareType' | 'sourceFileId' | 'receiptAttachmentFileIds'>
type RequiredExpenseMaterial = Extract<ReimbursementAttachmentKind, 'itinerary' | 'payment_proof' | 'hotel_bill'>
export const PAYMENT_PROOF_THRESHOLD_YUAN = 500

export function isRailExpense(
  item: Pick<ExpenseItem, 'category'> & Partial<Pick<ExpenseItem, 'transportType'>>,
  generalMode = false,
): boolean {
  return item.category === 'rail_fare'
    || (generalMode && item.category === 'local_transport' && item.transportType === 'rail')
}

export function requiresPaymentProof(
  item: Pick<ExpenseItem, 'amount' | 'category'>
    & Partial<Pick<ExpenseItem, 'receiptCount' | 'sourceFileId' | 'source' | 'subjectValue' | 'transportType'>>,
  sourceFile?: ReimbursementDraftFile,
): boolean {
  const count = item.sourceFileId || item.source === 'ocr' ? 1 : item.receiptCount ?? 1
  const exemptRail = isRailExpense(item, Boolean(item.subjectValue))
    && !hasKnownNonRailEvidence(receiptOcrResult(sourceFile))
  return count === 1 && (moneyToCents(item.amount) ?? 0) > PAYMENT_PROOF_THRESHOLD_YUAN * 100 && !exemptRail
}

export function isActiveProof(file: ReimbursementDraftFile, kind: ReimbursementAttachmentKind): boolean {
  return file.status === 'ACTIVE' && file.role === 'ATTACHMENT_ONLY' && file.attachmentKind === kind
    && !needsMaterialConfirmation(file)
}

export function isRecordedProof(
  file: ReimbursementDraftFile,
  kind: ReimbursementAttachmentKind,
  allowPurged = false,
): boolean {
  return (isActiveProof(file, kind) || (allowPurged && file.status === 'PURGED'
    && file.role === 'ATTACHMENT_ONLY' && file.attachmentKind === kind))
}

/** Keep file-list display order; callers reconciling references retain their own ID order. */
export function linkedExpenseProofs(
  item: ExpenseProofReferences,
  files: readonly ReimbursementDraftFile[],
  kind: ReimbursementAttachmentKind,
  options: { allowPurged?: boolean } = {},
): ReimbursementDraftFile[] {
  const ids = new Set(item[expenseProofFields[kind]] ?? [])
  if (!ids.size) return []
  return files.filter(file => ids.has(file.id) && isRecordedProof(file, kind, options.allowPurged))
}

export function needsMaterialConfirmation(file: ReimbursementDraftFile): boolean {
  return file.status !== 'PURGED' && ['pending', 'needs_confirmation'].includes(file.materialClassification?.status ?? '')
}

export function requiresSinglePageInvoice(file: ReimbursementDraftFile): boolean {
  const classification = file.materialClassification
  return classification?.status === 'needs_confirmation' && !classification.error
    && classification.reasonCode === 'single_page_required'
}

export function isUnresolvedExpenseSourceFile(
  file: ReimbursementDraftFile,
  items: ReadonlyArray<Pick<ExpenseItem, 'sourceFileId'>>,
  dismissedOcrFileIds: readonly string[],
): boolean {
  return file.status === 'ACTIVE'
    && file.role === 'EXPENSE_SOURCE'
    && ['COMPLETE', 'FAILED'].includes(file.ocrStatus)
    && !items.some((item) => item.sourceFileId === file.id)
    && !dismissedOcrFileIds.includes(file.id)
}

export function materialSubmissionBlockReason(
  file: ReimbursementDraftFile,
  items: ReadonlyArray<LinkedProofReferences & CourierInvoiceFields>,
  dismissedOcrFileIds: readonly string[],
  files: readonly ReimbursementDraftFile[],
): string {
  if (file.status === 'RESERVED') return '文件等待上传'
  if (file.status === 'WRITING') return '文件仍在上传'
  if (file.status === 'DELETING') return '文件正在删除'
  if (file.status !== 'ACTIVE') return ''
  if (file.ocrStatus === 'RUNNING') return '材料仍在识别'
  if (needsMaterialConfirmation(file)) {
    if (requiresSinglePageInvoice(file)) return '需上传单页发票'
    return file.materialClassification?.status === 'pending' ? '材料用途仍在识别' : '材料用途待确认'
  }
  if (file.role === 'EXPENSE_SOURCE' && file.ocrStatus === 'NOT_REQUESTED') return '票据尚未识别'
  if (isUnresolvedExpenseSourceFile(file, items, dismissedOcrFileIds)) return '票据尚未加入费用明细'
  const proof = unlinkedProofLabel(file, items)
  if (isActiveProof(file, 'waybill')
    && (proof || items.some(item => item.waybillFileIds?.includes(file.id) && !hasCourierInvoice(item, files)))) {
    return '运单明细须关联到已附对应发票的快递费用'
  }
  if (proof) return `${proof}尚未关联费用`
  return ''
}

export function unlinkedProofLabel(
  file: ReimbursementDraftFile,
  items: readonly LinkedProofReferences[],
): string {
  if (file.status !== 'ACTIVE' || file.role !== 'ATTACHMENT_ONLY'
    || file.ocrStatus === 'RUNNING' || needsMaterialConfirmation(file)) return ''
  const kind = file.attachmentKind
  if (!kind || kind === 'other') return ''
  const field = expenseProofFields[kind]
  return items.some(item => item[field]?.includes(file.id)) ? '' : attachmentKindLabels[kind]
}

export function missingExpenseMaterials(
  item: ExpenseItem,
  files: readonly ReimbursementDraftFile[],
  options: { allowPurged?: boolean } = {},
): RequiredExpenseMaterial[] {
  const missing: RequiredExpenseMaterial[] = []
  if (item.transportType !== 'taxi' && (item.requiresItinerary || item.transportType === 'ride_hailing')
    && !linkedExpenseProofs(item, files, 'itinerary', options).length) missing.push('itinerary')
  const sourceFile = files.find(file => file.id === item.sourceFileId)
  if (requiresPaymentProof(item, sourceFile) && !linkedExpenseProofs(item, files, 'payment_proof', options).length) missing.push('payment_proof')
  if (item.category === 'lodging' && !linkedExpenseProofs(item, files, 'hotel_bill', options).length) missing.push('hotel_bill')
  return missing
}

export function evidenceRailType(category: string, selected: RailType | undefined, evidence: OcrReceiptCandidate | null): RailType {
  if (category !== 'rail_fare' || hasKnownNonRailEvidence(evidence)) return 'unknown'
  const observed = evidence?.railType
  if (!observed || observed === 'unknown') return selected ?? 'unknown'
  if (!selected || selected === 'unknown') return observed
  // Keep saved classifications consistent with the original ticket evidence.
  if (selected === 'high_speed' && observed !== 'high_speed') return observed
  return selected
}

function hasKnownNonRailEvidence(evidence: OcrReceiptCandidate | null): boolean {
  return Boolean(evidence?.categoryId && !['rail_fare', 'other'].includes(evidence.categoryId))
}

export function isCourierExpense(item: Pick<ExpenseItem, 'category' | 'welfareType'>): boolean {
  return item.category === 'express' || (item.category === 'employee_welfare' && item.welfareType === 'express')
}

export function hasCourierInvoice(item: CourierInvoiceFields, files: readonly ReimbursementDraftFile[]): boolean {
  return isCourierExpense(item) && files.some(file =>
    (file.id === item.sourceFileId && file.role === 'EXPENSE_SOURCE'
      && file.status === 'ACTIVE' && !needsMaterialConfirmation(file))
    || (item.receiptAttachmentFileIds?.includes(file.id) && isActiveProof(file, 'other')))
}
