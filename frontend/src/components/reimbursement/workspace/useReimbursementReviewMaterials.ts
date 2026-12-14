import { computed } from 'vue'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { hasCourierInvoice, materialSubmissionBlockReason, missingExpenseMaterials } from '@/utils/expenseProofs'

export const attachmentLabels = { bundle: '票据汇总.pdf', excel: '报销单.xlsx' }
export type ReviewAttachmentKind = keyof typeof attachmentLabels

/** Keep the submission checks and the review shown to the employee on the same material list. */
export function useReimbursementReviewMaterials() {
  const drafts = useReimbursementDraftStore()
  const expense = useExpenseStore()

  const materialSubmissionIssues = computed(() => drafts.files
    .map((file) => ({
      file,
      reason: materialSubmissionBlockReason(file, expense.items, expense.dismissedOcrFileIds, drafts.files),
      itemId: expense.items.find((item) => item.sourceFileId === file.id
        || item.itineraryFileIds?.includes(file.id)
        || item.paymentProofFileIds?.includes(file.id)
        || item.hotelBillFileIds?.includes(file.id)
        || (item.waybillFileIds?.includes(file.id) && !hasCourierInvoice(item, drafts.files)))?.id,
    }))
    .filter((issue) => Boolean(issue.reason)))
  const missingMaterialsByItem = computed(() => new Map(
    expense.items.map(item => [item, missingExpenseMaterials(item, drafts.files)] as const),
  ))
  const missingMaterialItems = computed(() => expense.sortedItems.flatMap(item => {
    const missing = missingMaterialsByItem.value.get(item)
    return missing?.length ? [{ item, missing }] : []
  }))

  const hasValidSubsidy = computed(() => expense.includeSubsidy && !expense.policyInputError
    && expense.calculationsCurrent && Number(expense.totals?.subsidyTotal ?? 0) > 0)
  const hasClaimContent = computed(() => expense.items.length > 0 || hasValidSubsidy.value)
  const hasActiveMaterials = computed(() => drafts.files.some((file) => file.status === 'ACTIVE'))
  const excelOnlySubmission = computed(() => !expense.items.length
    && hasValidSubsidy.value && !hasActiveMaterials.value)
  const awaitingMaterialUpload = computed(() => drafts.pendingUploads.length > 0
    || drafts.files.some((file) => file.status === 'RESERVED' || file.status === 'WRITING'))
  const attachmentKinds = computed<ReviewAttachmentKind[]>(() => {
    const draft = drafts.currentDraft
    if (draft?.status === 'LOCKED') {
      return draft.attachmentMode === 'excel_only' ? ['excel'] : ['bundle', 'excel']
    }
    if (awaitingMaterialUpload.value || !hasClaimContent.value) return []
    if (hasActiveMaterials.value) return ['bundle', 'excel']
    return excelOnlySubmission.value ? ['excel'] : []
  })
  const attachmentNames = computed(() => attachmentKinds.value.map(kind => attachmentLabels[kind]))
  const reviewMaterials = computed(() => ({
    missing: missingMaterialItems.value,
    issues: materialSubmissionIssues.value,
    attachments: attachmentKinds.value,
    hasClaimContent: hasClaimContent.value,
    hasActiveMaterials: hasActiveMaterials.value,
    awaitingUpload: awaitingMaterialUpload.value,
  }))

  return {
    reviewMaterials, attachmentNames, awaitingMaterialUpload, hasActiveMaterials,
    hasValidSubsidy, hasClaimContent, excelOnlySubmission, missingMaterialsByItem, missingMaterialItems, materialSubmissionIssues,
  }
}

export type ReviewMaterials = ReturnType<typeof useReimbursementReviewMaterials>['reviewMaterials']['value']
