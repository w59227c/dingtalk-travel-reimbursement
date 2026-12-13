import { computed } from 'vue'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ExpenseItem } from '@/types/expenses'

export function useExpenseCategories() {
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const categoryNames = computed<Record<string, string>>(() =>
    Object.fromEntries(expense.categories.map((item) => [item.id, item.name])),
  )
  const expenseCategoryOptions = computed(() => expense.generalMode
    ? expense.generalSubjects.map(({ value, label, categoryId }) => ({ value, label, categoryId }))
    : expense.manualCategories.map(({ id, name }) => ({ value: id, label: name, categoryId: id })))
  const categoryOptionsLoading = computed(() => expense.generalMode
    ? drafts.loadingReimbursementOptions : expense.categoriesLoading)
  const categoryOptionsError = computed(() => expense.generalMode
    ? drafts.reimbursementOptionsError : expense.categoryLoadError)
  const expenseCategoryLabel = computed(() => expense.generalMode ? '费用科目' : '费用类别')
  function expenseCategoryName(item: ExpenseItem): string {
    if (expense.generalMode) {
      if (expense.generalSubjectUnavailable(item)) return '科目已停用，请重选'
      const frozenLabel = item.subjectValue ? drafts.currentDraft?.submittedDetails?.subjectLabels?.[item.subjectValue] : undefined
      return frozenLabel ?? expense.generalSubjects.find(option => option.value === item.subjectValue)?.label
        ?? (item.subjectValue ? categoryNames.value[item.category] ?? (item.category === 'express' ? '快递费' : item.category) : '待选择费用科目')
    }
    return categoryNames.value[item.category] ?? item.category
  }
  return { expenseCategoryOptions, expenseCategoryLabel, expenseCategoryName, categoryOptionsLoading, categoryOptionsError }
}
