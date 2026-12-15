import type { ExpenseItem } from '@/types/expenses'
import type { ReimbursementAttachmentKind } from '@/types/reimbursements'

export const attachmentKindLabels: Record<ReimbursementAttachmentKind, string> = {
  itinerary: '行程单', payment_proof: '付款凭证', hotel_bill: '住宿明细', waybill: '运单明细', other: '其他材料',
}

export const expenseProofFields = {
  itinerary: 'itineraryFileIds',
  payment_proof: 'paymentProofFileIds',
  hotel_bill: 'hotelBillFileIds',
  waybill: 'waybillFileIds',
  other: 'receiptAttachmentFileIds',
} as const satisfies Record<ReimbursementAttachmentKind, keyof ExpenseItem>

// Explicit proof pickers in form order. Itineraries and manual receipts use separate inputs.
export const editorProofKinds = ['waybill', 'hotel_bill', 'payment_proof'] as const satisfies readonly ReimbursementAttachmentKind[]
export type ProofKind = typeof editorProofKinds[number]
