import { attachmentKindLabels } from '@/utils/materialKinds'
import type { ExpenseItem } from '@/types/expenses'
import type { ReimbursementAttachmentKind, ReimbursementDraftFile, ReimbursementDraftFileRole } from '@/types/reimbursements'
import type { ExpenseMaterialFocus } from '@/utils/expenseReview'
import { MAX_EXPENSE_MATERIALS_PER_KIND, isUnresolvedExpenseSourceFile, needsMaterialConfirmation, requiresSinglePageInvoice } from '@/utils/expenseProofs'
import type { ProofUploadTarget } from '../useExpenseMaterialPicker'

export interface ManualReceiptTarget { draftId: string; editorRevision: number }
type BatchFileStatus = 'queued' | 'uploading' | 'uploaded' | 'recognizing' | 'needs_review' | 'done' | 'skipped' | 'rejected' | 'failed'
export interface DurableSelectionOptions {
  manualReceiptTarget?: ManualReceiptTarget
  manualItineraryAssociation?: boolean
  itineraryEditorRevision?: number
  target?: ProofUploadTarget
}
export interface EditorUploadTargets {
  checkUpload(options: DurableSelectionOptions, retry: boolean): { error?: string; slots?: number }
  isCurrentEditorUpload(options: DurableSelectionOptions): boolean
  preselectUploadedMaterials(files: ReimbursementDraftFile[], options: DurableSelectionOptions): void
  finishItineraryUpload(revision: number, error: string): void
  focusConfirm(): boolean
}

export interface BatchFile extends DurableSelectionOptions {
  key: string
  carriedOver?: boolean
  uploadOperationId?: string
  name: string
  source?: File
  role: ReimbursementDraftFileRole
  attachmentKind: ReimbursementAttachmentKind
  autoClassify: boolean
  status: BatchFileStatus
  uploaded?: ReimbursementDraftFile
  includeInRecognitionProgress?: boolean
  recognized?: boolean
  error?: string
  skippedForLimit?: boolean
}

export function showsUploadFailure(file: BatchFile): boolean {
  return !file.uploaded && (file.status === 'failed'
    || (['uploading', 'rejected'].includes(file.status) && Boolean(file.error)))
}

export function needsLocalUploadAction(file: BatchFile): boolean {
  if (file.uploaded) return false
  return file.status === 'rejected' ? Boolean(file.error) : file.status === 'failed' && Boolean(file.source)
}

export function isDuplicateUpload(file: BatchFile): boolean {
  return file.status === 'skipped' && !file.skippedForLimit
}

export function filesForBatchProgress(entries: readonly BatchFile[], retryingKey?: string): BatchFile[] {
  return entries.filter(file => file.status !== 'skipped' && file.status !== 'rejected'
    && (retryingKey ? file.key === retryingKey : !file.carriedOver))
}

const batchStatusLabels: Record<BatchFileStatus, string> = {
  queued: '等待上传', uploading: '上传中', uploaded: '等待识别', recognizing: '识别中', done: '已完成', skipped: '重复，已跳过', failed: '需要处理',
  needs_review: '待核对', rejected: '未上传',
}
export const proofLimitMessage = (kind: ReimbursementAttachmentKind) => `每笔费用最多关联 ${MAX_EXPENSE_MATERIALS_PER_KIND} 份${attachmentKindLabels[kind]}`
export function batchStatusLabel(file: BatchFile): string {
  return file.skippedForLimit ? proofLimitMessage(file.attachmentKind) : batchStatusLabels[file.status]
}

export function batchResultNeedsAttention(file: BatchFile): boolean {
  return file.status === 'failed' || file.status === 'needs_review' || needsLocalUploadAction(file)
}

export function materialUploadNeedsOcr(
  { role, attachmentKind, autoClassify }: Pick<BatchFile, 'role' | 'attachmentKind' | 'autoClassify'>,
): boolean {
  return autoClassify || role === 'EXPENSE_SOURCE' || ['itinerary', 'hotel_bill', 'waybill'].includes(attachmentKind)
}

function dispositionLabel(file: BatchFile, linked: readonly ExpenseItem[], dismissed: readonly string[]): string | undefined {
  const id = file.uploaded?.id
  if (!batchResultNeedsAttention(file) || !id) return
  if (linked.some(item => item.sourceFileId === id)) return '已添加到费用明细'
  if (linked.length) return '已关联费用'
  if (dismissed.includes(id)) return '已保留为附件'
}

function classificationWarning(current?: ReimbursementDraftFile): string | undefined {
  if (current && requiresSinglePageInvoice(current)) return '需拆分'
  if (current && needsMaterialConfirmation(current) && current.ocrStatus === 'COMPLETE' && !current.ocrStale) return '待确认用途'
}

type BatchTag = 'info' | 'primary' | 'warning' | 'danger'

/** A resolved upload may still need an expense date, amount or explicit disposition. */
export function describeBatchFile(
  file: BatchFile, current: ReimbursementDraftFile | undefined, linked: readonly ExpenseItem[],
  dismissed: readonly string[], retrying: boolean,
) {
  const incomplete = (file.status === 'done' || file.status === 'failed') && file.uploaded
    ? linked.find(item => item.sourceFileId === file.uploaded?.id && (!item.date || !item.amount)) : undefined
  const disposition = dispositionLabel(file, linked, dismissed)
  const unresolved = file.status === 'done' && current && isUnresolvedExpenseSourceFile(current, linked, dismissed)
  const pending = Boolean(incomplete || (batchResultNeedsAttention(file) ? !disposition : unresolved))
  const completed = Boolean((file.status === 'done' || disposition) && !pending)
  let target: ExpenseMaterialFocus | undefined
  if (incomplete) target = { itemId: incomplete.id }
  else if (current?.status === 'ACTIVE' && !disposition && (pending || retrying)) {
    target = linked.length ? { itemId: linked[0].id } : { fileId: current.id }
  }

  const warning = file.status === 'failed' ? classificationWarning(current) : undefined
  const status = retrying ? '重试中'
    : incomplete ? '待补费用信息'
    : disposition ? disposition
    : unresolved ? '待确认入账'
    : warning ? warning
    : file.status === 'failed' ? (file.uploaded ? '识别失败' : '上传失败')
    : file.skippedForLimit ? '超出上限' : batchStatusLabel(file)
  const type: BatchTag = retrying || file.status === 'uploading' || file.status === 'recognizing' ? 'primary'
    : incomplete ? 'warning'
    : disposition ? 'info'
    : file.status === 'needs_review' || warning || unresolved ? 'warning'
    : file.status === 'failed' || file.status === 'rejected' ? 'danger' : 'info'
  return { file, pending, completed, target, editExpense: Boolean(incomplete), status, type }
}
