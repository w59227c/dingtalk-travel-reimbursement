import { nextTick, type Ref } from 'vue'
import { type ExpenseMaterialFocus } from '@/utils/expenseReview'
import { useExpenseStore } from '@/stores/expense'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { workspaceViewport } from '@/utils/visibleAction'

export function focusMaterialDestination(target: HTMLElement, reveal: boolean): void {
  target.focus({ preventScroll: true })
  if (!reveal) return
  const { top, bottom } = workspaceViewport(target)
  const box = target.getBoundingClientRect()
  const isButton = target instanceof HTMLButtonElement
  if ((isButton ? box.top : box.bottom) < top) window.scrollBy(0, Math.floor(box.top - top) - 4)
  else if ((isButton ? box.bottom : box.top) > bottom) window.scrollBy(0, Math.ceil(box.bottom - bottom) + 4)
}

export function expenseEditTarget(itemId: string, scope: Element | typeof document = document, subject = false): HTMLElement | undefined {
  const description = [...scope.querySelectorAll<HTMLElement>('[data-expense-focus-id]')]
    .find(entry => entry.dataset.expenseFocusId === itemId && entry.getClientRects().length > 0)
  const row = description?.closest('tr, .expense-mobile-card')
  const select = subject && row?.querySelector<HTMLInputElement>('.expense-category-select input:enabled')
  return select || row?.querySelector<HTMLElement>('[data-testid="edit-expense-item"]:not(:disabled)') || description
}

export function focusMaterial({ itemId, fileId, upload, field }: ExpenseMaterialFocus, preferExpenseEdit = false): void {
  const selector = upload === 'failed' ? '[data-testid="batch-progress"]'
    : upload === 'pending' ? '[data-pending-uploads]'
      : itemId ? '[data-expense-material-id]' : '[data-material-file-id]'
  let element = [...document.querySelectorAll<HTMLElement>(selector)].find((entry) =>
    (!itemId || entry.dataset.expenseMaterialId === itemId)
    && (!fileId || entry.dataset.materialFileId === fileId)
    && entry.getClientRects().length > 0)
  if (itemId && (field === 'subject' || preferExpenseEdit || !element)) {
    element = expenseEditTarget(itemId, document, field === 'subject') ?? element
  }
  element?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  element?.focus({ preventScroll: true })
}

/** Capture the trigger before OCR can move a material to another group or into a new expense. */
export function captureRecognitionFocus(
  event: MouseEvent | undefined, file: ReimbursementDraftFile, expenseItemsHeading: Ref<HTMLElement | null>,
  canRestore: () => boolean, needsRecovery: () => boolean,
) {
  const expense = useExpenseStore()
  const trigger = event?.currentTarget as HTMLButtonElement | undefined
  const actions = trigger?.closest('.material-actions, .receipt-actions, .expense-desktop-actions, .expense-item-card__actions')
  const fileRow = trigger?.closest('.receipt-row, .expense-material-file')
  const expenseRow = trigger?.closest('.expense-table-row, .expense-item-card')
  const pendingRow = trigger?.closest('.receipt-row--association')
  const receiptCard = trigger?.closest('.reimbursement-card')
  const pendingEdit = pendingRow?.querySelector<HTMLButtonElement>('[data-testid="edit-reimbursement-material"]')
  const pendingEditBox = pendingEdit?.getBoundingClientRect()
  const wasFocused = trigger === document.activeElement
  const scrollStart = window.scrollY
  const triggerBox = trigger?.getBoundingClientRect()
  const viewport = trigger && workspaceViewport(trigger)

  return async function restoreMaterialFocus(): Promise<void> {
    if (!trigger || !wasFocused) return
    await nextTick()
    if (!canRestore() || (document.activeElement !== trigger && document.activeElement !== document.body)) return
    const recoverySelector = '[data-testid="reconcile-material-state"]'
    const recovery = needsRecovery()
      ? fileRow?.querySelector<HTMLButtonElement>(recoverySelector)
        ?? expenseRow?.querySelector<HTMLButtonElement>(recoverySelector)
        ?? [...(receiptCard?.querySelectorAll<HTMLButtonElement>(recoverySelector) ?? [])].find(button => button.getClientRects().length)
      : undefined
    let action: HTMLElement | undefined = recovery ?? (trigger.isConnected ? trigger : undefined)
    if (!action && actions?.isConnected) {
      action = actions.querySelector<HTMLButtonElement>('[data-testid="edit-reimbursement-material"], [data-testid="edit-expense-item"]') ?? undefined
    }
    if (!action && pendingRow && receiptCard) {
      action = [...receiptCard.querySelectorAll<HTMLButtonElement>('[data-itinerary-edit-id]')]
        .find(button => button.dataset.itineraryEditId === file.id && !button.disabled && button.getClientRects().length)
    }
    if (!action && fileRow && receiptCard) {
      const movedRow = [...receiptCard.querySelectorAll<HTMLElement>('[data-material-file-id]')]
        .find(row => row.dataset.materialFileId === file.id && row.getClientRects().length > 0)
      action = movedRow?.querySelector<HTMLElement>('[data-testid="edit-reimbursement-material"]:not(:disabled)')
        ?? movedRow
      const itemId = expense.items.find(item => item.sourceFileId === file.id)?.id
      if (!action && itemId) action = expenseEditTarget(itemId, receiptCard) ?? expenseItemsHeading.value ?? undefined
    }
    if (action && !action.matches(':disabled')) {
      action.focus({ preventScroll: true })
      const box = action.getBoundingClientRect()
      if (viewport && triggerBox && triggerBox.top >= viewport.top && triggerBox.bottom <= viewport.bottom
        && window.scrollY === scrollStart) {
        const bounds = workspaceViewport(action)
        if (recovery) {
          const notice = recovery.closest('.material-state-recovery')?.getBoundingClientRect()
          const target = notice && notice.height <= bounds.bottom - bounds.top ? notice : box
          if (target.bottom > bounds.bottom) window.scrollBy(0, Math.ceil(target.bottom - bounds.bottom))
          else if (target.top < bounds.top) window.scrollBy(0, Math.floor(target.top - bounds.top))
        } else if (pendingEdit?.isConnected && pendingEditBox
          && pendingEditBox.top >= viewport.top && pendingEditBox.bottom <= viewport.bottom) {
          let offset = Math.round(pendingEdit.getBoundingClientRect().top - pendingEditBox.top)
          const failure = pendingRow?.querySelector('.receipt-error')?.getBoundingClientRect()
          if (failure) {
            const top = Math.min(failure.top, box.top)
            const bottom = Math.max(failure.bottom, box.bottom)
            const minOffset = Math.ceil(bottom - bounds.bottom)
            const maxOffset = Math.floor(top - bounds.top)
            if (minOffset <= maxOffset) offset = Math.min(maxOffset, Math.max(minOffset, offset))
          }
          if (offset) window.scrollBy(0, offset)
        } else if (box.bottom > bounds.bottom) window.scrollBy(0, Math.ceil(box.bottom - bounds.bottom))
        else if (box.top < bounds.top) window.scrollBy(0, Math.floor(box.top - bounds.top))
      }
    }
  }
}
