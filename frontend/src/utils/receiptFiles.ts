import type { ReceiptUploadLimits } from '@/types/auth'
import { isItineraryOcrResult } from '@/types/receipts'
import type { ReimbursementAttachmentKind, ReimbursementDraftFile } from '@/types/reimbursements'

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

export const attachmentKindLabels: Record<ReimbursementAttachmentKind, string> = {
  itinerary: '行程单', payment_proof: '付款凭证', hotel_bill: '住宿明细', waybill: '运单明细', other: '其他材料',
}

export function durableOcrSummary(file: ReimbursementDraftFile): string {
  const result = file.ocrResult
  if (!result) return ''
  if (isItineraryOcrResult(result)) {
    const summary = result.summary
    const tripCount = result.trips.length ? `${result.trips.length} 次行程` : '行程明细未识别'
    return [summary.startDate, tripCount, summary.amount ? `${summary.amount} ${summary.currency ?? ''}` : null,
      !result.complete || result.warnings.length ? '识别不完整或存在疑问，请手动核对关联' : null].filter(Boolean).join(' · ')
  }
  return [
    result.date,
    result.description?.trim(),
    result.amount ? `¥${result.amount}` : null,
  ].filter(Boolean).join(' · ')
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
