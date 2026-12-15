import { expenseProofFields } from '@/utils/materialKinds'
import { computed, ref, type Ref } from 'vue'
import { useExpenseStore } from '@/stores/expense'
import type { ExpenseItem } from '@/types/expenses'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { MAX_EXPENSE_MATERIALS_PER_KIND, hasCourierInvoice, unlinkedProofLabel } from '@/utils/expenseProofs'
import { firstVisibleWorkspaceAction, workspaceViewport } from '@/utils/visibleAction'

/** Select an expense for an unlinked proof, from the desktop menu or mobile dialog. */
export function useExpenseAssociation(options: {
  files: Readonly<Ref<readonly ReimbursementDraftFile[]>>
  blocked: () => boolean
  editable: () => boolean
  categoryName: (item: ExpenseItem) => string
  heading: Ref<HTMLElement | null>
}) {
  const expense = useExpenseStore()
  const visible = ref(false)
  const selectedFile = ref<ReimbursementDraftFile>()
  let openerButton: HTMLElement | undefined
  let originalList: HTMLElement | undefined

  function candidates(file: ReimbursementDraftFile): ExpenseItem[] {
    const kind = file.attachmentKind
    if (!kind || !unlinkedProofLabel(file, expense.items)) return []
    const field = expenseProofFields[kind]
    return expense.sortedItems.filter(item => (item[field]?.length ?? 0) < MAX_EXPENSE_MATERIALS_PER_KIND
      && (kind !== 'itinerary' || item.transportType === 'ride_hailing')
      && (kind !== 'hotel_bill' || item.category === 'lodging')
      && (kind !== 'waybill' || hasCourierInvoice(item, options.files.value)))
  }

  function associate(file: ReimbursementDraftFile, itemId: unknown): boolean {
    if (options.blocked() || !options.editable() || typeof itemId !== 'string') return false
    const current = options.files.value.find(entry => entry.id === file.id)
    if (!current?.attachmentKind) return false
    const item = candidates(current).find(entry => entry.id === itemId)
    if (!item) return false
    const field = expenseProofFields[current.attachmentKind]
    item[field] = [...(item[field] ?? []), current.id]
    if (current.attachmentKind === 'itinerary') item.itineraryAutoMatchDisabled = true
    return true
  }

  const choices = computed(() => {
    const file = options.files.value.find(entry => entry.id === selectedFile.value?.id)
    return file ? candidates(file).map(item => ({
      id: item.id, description: item.description, category: options.categoryName(item),
      date: item.displayDate, amount: item.amount,
    })) : []
  })

  function open(file: ReimbursementDraftFile, event: MouseEvent): void {
    if (options.blocked() || !candidates(file).length) return
    openerButton = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
    originalList = openerButton?.closest<HTMLElement>('.receipt-list') ?? undefined
    selectedFile.value = file
    visible.value = true
  }

  function choose(itemId: string): void {
    if (selectedFile.value && associate(selectedFile.value, itemId)) {
      visible.value = false
    }
  }

  function restoreFocus(): void {
    if (visible.value) return
    const opener = openerButton
    const list = originalList?.isConnected ? originalList : undefined
    openerButton = undefined
    originalList = undefined
    selectedFile.value = undefined
    const active = document.activeElement
    if (active && active !== document.body && active !== opener && !active.closest('.expense-association-dialog')) return
    const heading = options.heading.value
    const card = heading?.closest<HTMLElement>('.reimbursement-card')
    const bounds = heading?.getBoundingClientRect()
    const viewport = heading ? workspaceViewport(heading) : undefined
    const visibleHeading = bounds && viewport && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom
      ? heading : undefined
    const target = opener?.isConnected && !opener.matches(':disabled') ? opener
      : (list && firstVisibleWorkspaceAction(list, true)) ?? visibleHeading ?? (card && firstVisibleWorkspaceAction(card, true))
        ?? list?.previousElementSibling ?? heading
    if (target instanceof HTMLElement) target.focus({ preventScroll: true })
  }

  return { candidates, associate, visible, selectedFile, choices, open, choose, restoreFocus }
}
