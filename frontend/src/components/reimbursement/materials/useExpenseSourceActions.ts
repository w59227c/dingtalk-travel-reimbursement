import { ElMessageBox } from 'element-plus'
import { nextTick } from 'vue'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { isUnresolvedExpenseSourceFile, needsMaterialConfirmation } from '@/utils/expenseProofs'
import { shortNotice } from '@/utils/shortNotice'
import { type MaterialOperations, type MaterialCardProps } from './useMaterialOperations'
import { type MaterialRecognition } from './useMaterialRecognition'
import { focusMaterialDestination } from './expenseMaterialFocus'

export type ExpenseSourceActions = ReturnType<typeof useExpenseSourceActions>

/** Keep the user's explicit decision to add or dismiss a receipt separate from automatic publication. */
export function useExpenseSourceActions(
  props: MaterialCardProps, operations: MaterialOperations, recognition: MaterialRecognition,
) {
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const { durableOperating, beginDurableOperation, acceptsDurableOperation,
    finishDurableOperation, expenseItemLimitReason } = operations
  const { durableActionDisabledReason, canAdoptDurableRecognition, publishRecognizedExpense } = recognition
  function isUnresolvedDurableOcrFile(file: ReimbursementDraftFile): boolean {
    return isUnresolvedExpenseSourceFile(file, expense.items, expense.dismissedOcrFileIds)
  }

  function hasUnrecognizedReceiptFailure(file: ReimbursementDraftFile | null): boolean {
    return file !== null && file.ocrStatus === 'FAILED' && !file.ocrStale
      && !needsMaterialConfirmation(file) && isUnresolvedDurableOcrFile(file)
  }

  async function adoptDurableRecognition(file: ReimbursementDraftFile, event: MouseEvent): Promise<void> {
    if (
      props.readonly
      || durableActionDisabledReason.value
      || expenseItemLimitReason.value
      || !canAdoptDurableRecognition(file)
    ) return
    const trigger = event.currentTarget as HTMLButtonElement
    const card = trigger.closest<HTMLElement>('.reimbursement-card')
    const wasFocused = trigger === document.activeElement
    const scrollStart = window.scrollY
    if (!publishRecognizedExpense(file, '识别结果不完整，请手工添加费用明细')) return
    recognition.clearError(file.id)
    shortNotice.success('已将识别结果添加到费用明细')
    void expense.refreshCalculations()
    if (!wasFocused) return
    await nextTick()
    if (trigger.isConnected || document.activeElement !== document.body) return
    const item = expense.items.find(item => item.sourceFileId === file.id)
    if (!item || !card?.isConnected) return
    const targets = card.querySelectorAll<HTMLElement>(`[data-expense-focus-id="${CSS.escape(item.id)}"]`)
    const target = [...targets].find(element => element.getClientRects().length)
    if (target) focusMaterialDestination(target, window.scrollY === scrollStart)
  }

  async function ignoreDurableRecognition(file: ReimbursementDraftFile, event: MouseEvent): Promise<void> {
    if (
      props.readonly
      || durableActionDisabledReason.value
      || !isUnresolvedDurableOcrFile(file)
    ) return
    const scope = beginDurableOperation()
    if (!scope) return
    const keepAsAttachment = hasUnrecognizedReceiptFailure(file)
    const trigger = event.currentTarget as HTMLButtonElement
    const card = trigger.closest<HTMLElement>('.reimbursement-card')
    const wasFocused = trigger === document.activeElement
    let kept: boolean
    let scrollBeforeKeep: number
    durableOperating.value = true
    try {
      const confirmed = await ElMessageBox.confirm(
        keepAsAttachment ? '原文件会作为附件随本次 OA 报销提交，不计入报销金额。'
          : '忽略后该文件仍作为 OA 附件保留，但识别结果不计入费用金额。是否继续？',
        keepAsAttachment ? '保留为附件' : '忽略此票据',
        {
          confirmButtonText: keepAsAttachment ? '确认保留' : '确认忽略',
          cancelButtonText: '返回检查',
          type: 'warning',
        },
      ).then(() => true, () => false)
      if (!acceptsDurableOperation(scope)) return
      scrollBeforeKeep = window.scrollY
      const current = drafts.files.find((candidate) => candidate.id === file.id)
      kept = confirmed && !!current && isUnresolvedDurableOcrFile(current) && expense.dismissDraftOcrFile(file.id)
      if (kept) {
        shortNotice.success(keepAsAttachment ? '已保留为附件，不计入报销金额' : '已忽略该票据的识别结果，原文件仍会作为附件提交')
      }
    } finally {
      finishDurableOperation(scope)
    }
    if (!wasFocused) return
    await nextTick()
    if (!acceptsDurableOperation(scope) || (document.activeElement !== document.body && document.activeElement !== trigger)) return
    const target = kept
      ? card?.querySelector<HTMLElement>(`[data-material-file-id="${CSS.escape(file.id)}"] .receipt-file-preview-link`)
      : trigger
    if (target?.isConnected) focusMaterialDestination(target, window.scrollY === scrollBeforeKeep)
  }

  return {
    canAdoptDurableRecognition, isUnresolvedDurableOcrFile, hasUnrecognizedReceiptFailure,
    adoptDurableRecognition, ignoreDurableRecognition,
  }
}
