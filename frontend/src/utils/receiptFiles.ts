import { attachmentKindLabels } from '@/utils/materialKinds'
import type { ReceiptUploadLimits } from '@/types/auth'
import { isItineraryOcrResult } from '@/types/receipts'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { effectiveMaterialDetails, itineraryDateText } from '@/utils/materialDetails'

const receiptImageExtensions = ['.jpg', '.jpeg', '.png']
const receiptExtensions = [...receiptImageExtensions, '.pdf']
export const RECEIPT_EXTENSIONS = receiptExtensions.join(',')
export const RECEIPT_ACCEPT = [RECEIPT_EXTENSIONS, 'image/jpeg', 'image/png', 'application/pdf'].join(',')

export function receiptFileKind(name: string): 'image' | 'pdf' | undefined {
  const extension = name.slice(name.lastIndexOf('.')).toLowerCase()
  if (receiptImageExtensions.includes(extension)) return 'image'
  if (extension === '.pdf') return 'pdf'
}

export interface MaterialRecognitionStatus {
  error: string
  retrying: boolean
}

export interface MaterialRecovery {
  fileId: string
  message: string
  busy: boolean
  loading: boolean
}

export const DEFAULT_RECEIPT_LIMITS: Readonly<ReceiptUploadLimits> = {
  maxFiles: 200,
  maxFileBytes: 20 * 1024 * 1024,
  maxSessionBytes: 100 * 1024 * 1024,
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Number((bytes / 1024).toFixed(1))} KiB`
  return `${Number((bytes / (1024 * 1024)).toFixed(1))} MiB`
}

export function exceedsReceiptSize(file: File, limits: ReceiptUploadLimits): boolean {
  return file.size > limits.maxFileBytes
}

export function oversizedUploadReason(limits: ReceiptUploadLimits): string {
  return `超过 ${formatFileSize(limits.maxFileBytes)}，请选择较小的文件`
}

export function proofAmountText(amount: string | null | undefined): string {
  return amount ? `¥${amount}` : ''
}

export function durableOcrSummary(file: ReimbursementDraftFile): string {
  const result = file.ocrResult
  const details = effectiveMaterialDetails(file)
  if (details?.kind === 'itinerary' && (isItineraryOcrResult(result) || file.materialEdits)) {
    const tripCount = details.trips?.length ? `${details.trips.length} 次行程` : '行程明细未识别'
    return [itineraryDateText(details.startDate, details.endDate), tripCount, proofAmountText(details.amount),
      isItineraryOcrResult(result) && (!result.complete || result.warnings.length) ? '识别不完整或存在疑问，请手动核对关联' : null].filter(Boolean).join(' · ')
  }
  if (details?.kind === 'expense' || details?.kind === 'payment_proof') {
    return [details.date, details.description, details.amount && `¥${details.amount}`].filter(Boolean).join(' · ')
  }
  if (details?.kind === 'waybill') {
    return [details.invoiceNumber && `发票号 ${details.invoiceNumber}`, details.invoiceDate,
      details.shipments?.length && `${details.shipments.length} 条运单`,
      proofAmountText(details.total)].filter(Boolean).join(' · ')
  }
  return ''
}

export function readableMobileFileName(file: ReimbursementDraftFile): string {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12,64}(?:\.[a-z0-9]+)?$/i.test(file.name)) {
    return file.name
  }
  const extension = file.name.includes('.') ? `.${file.name.split('.').at(-1)}` : ''
  const label = file.role === 'EXPENSE_SOURCE'
    ? '原始票据'
    : attachmentKindLabels[file.attachmentKind ?? 'other']
  return `${label}${extension}`
}
