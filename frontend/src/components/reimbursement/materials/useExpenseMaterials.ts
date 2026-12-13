import { computed, type ComputedRef } from 'vue'
import { useExpenseStore } from '@/stores/expense'
import type { ExpenseItem } from '@/types/expenses'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { expenseProofFields } from '@/utils/expenseProofs'
import { suggestItineraries } from '@/utils/itineraryMatching'

export type ExpenseMaterials = ReturnType<typeof useExpenseMaterials>

/** Share the current file lookup and matching evidence across both layouts and the open editor. */
export function useExpenseMaterials(files: ComputedRef<ReimbursementDraftFile[]>, batchActive: ComputedRef<boolean>) {
  const expense = useExpenseStore()
  const sources = computed(() => {
    const byId = new Map(files.value.map(file => [file.id, file]))
    return new Map(expense.items.map(item => [item.id, item.sourceFileId ? byId.get(item.sourceFileId) : undefined]))
  })
  const suggestions = computed(() => batchActive.value ? [] : suggestItineraries(expense.items, files.value))

  // A shared proof may belong to several expenses. Keep their original order
  // for fallback focus and count each expense only once for a given file.
  const linkedItemsByFileId = computed(() => {
    const linked = new Map<string, ExpenseItem[]>()
    for (const item of expense.items) {
      const ids = new Set<string>()
      if (item.sourceFileId) ids.add(item.sourceFileId)
      for (const field of Object.values(expenseProofFields)) {
        for (const id of item[field] ?? []) ids.add(id)
      }
      for (const id of ids) {
        const items = linked.get(id)
        if (items) items.push(item)
        else linked.set(id, [item])
      }
    }
    return linked
  })

  return {
    files, linkedItemsByFileId,
    source: (itemId: string) => sources.value.get(itemId),
    suggestion: (sourceId?: string) => suggestions.value.find(entry => entry.sourceFileId === sourceId),
  }
}
