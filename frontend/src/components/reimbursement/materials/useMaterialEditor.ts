import { expenseProofFields } from '@/utils/materialKinds'
import { ElMessageBox } from 'element-plus'
import { computed, ref, watch, type Ref } from 'vue'
import { useMaterialPreview } from '../preview/useMaterialPreview'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ExpenseItem } from '@/types/expenses'
import type { MaterialEdits } from '@/types/materialDetails'
import type { ReimbursementDraftFile, ReimbursementDraftFileUpdate } from '@/types/reimbursements'
import { materialPurpose, type MaterialPurpose } from '@/utils/materialDetails'
import { needsMaterialConfirmation } from '@/utils/expenseProofs'
import { type MaterialOperations, type MaterialCardProps, sameEditableDraft } from './useMaterialOperations'
import { expenseItemSnapshot, type MaterialRecognition } from './useMaterialRecognition'
import { type MaterialDialogFeedback } from './useMaterialDialogFeedback'

export function useMaterialEditor(
  props: MaterialCardProps, operations: MaterialOperations, recognition: MaterialRecognition, feedback: MaterialDialogFeedback,
  materialEditorVisible: Ref<boolean>,
) {
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const { durableFiles, beginDurableOperation, acceptsDurableOperation, finishDurableOperation,
    durableOperating, readableOperationError } = operations
  const { durableActionDisabledReason, publishRecognizedExpense } = recognition
  const { materialEditDisabledReason } = recognition.status
  const { notifyMaterialResult, finishMaterialDialog } = feedback
  const materialEditorFile = ref<ReimbursementDraftFile | null>(null)
  const materialEditorItemId = ref('')
  const materialEditorError = ref('')
  const materialEditorSaving = ref(false)
  const previewOptions = {
    draftId: () => drafts.currentDraft?.id,
    files: () => durableFiles.value,
    submitted: () => props.submitted,
  }
  const editingMaterialPreview = useMaterialPreview(previewOptions)

  watch(
    [() => drafts.currentDraft?.id, () => drafts.currentDraft?.status, () => props.readonly],
    ([draftId], [previousDraftId]) => {
      const editable = sameEditableDraft(draftId, previousDraftId)
      // A fresh DRAFT/REVIEW_READY may arrive before the save reports its conflict.
      if (editable && (drafts.revisionConflict || drafts.delegationDenied) && props.readonly && materialEditorVisible.value) {
        materialEditorError.value = drafts.delegationDenied
          ? '代报权限已失效，本次修改尚未保存。请先留存需要的信息，再关闭窗口返回本人报销。'
          : '本次修改尚未保存，请保留需要的信息，关闭后核对最新报销内容'
      } else if (!editable || props.readonly) {
        materialEditorVisible.value = false
        materialEditorFile.value = null
      }
      if (!editable || !operations.isDurableDraftEditable()) materialEditorSaving.value = false
    },
    { flush: 'sync' },
  )

  const usesEditingMaterial = (item: ExpenseItem, file: ReimbursementDraftFile) =>
    item.sourceFileId === file.id || item[expenseProofFields[file.attachmentKind ?? 'other']]?.includes(file.id)
  const materialEditorLinkedCount = computed(() => {
    const file = materialEditorFile.value
    return file ? expense.items.filter(item => usesEditingMaterial(item, file)).length : 0
  })
  const materialEditorLink = computed(() => {
    const file = materialEditorFile.value
    const item = expense.items.find(entry => entry.id === materialEditorItemId.value)
    if (file?.role !== 'ATTACHMENT_ONLY' || !item
      || !item[expenseProofFields[file.attachmentKind ?? 'other']]?.includes(file.id)) return null
    if (file.attachmentKind === 'itinerary' && !(
      item.category === 'local_transport'
      && (item.transportType ?? (item.requiresItinerary ? 'ride_hailing' : 'other')) === 'ride_hailing'
    )) return null
    return { item, file }
  })
  let materialEditorOpener: HTMLElement | null = null
  watch(materialEditorVisible, visible => {
    if (!visible) editingMaterialPreview.close()
  }, { flush: 'sync' })

  function restoreMaterialEditorFocus(): void {
    void finishMaterialDialog('material')
    if (materialEditorVisible.value) return
    const opener = materialEditorOpener
    materialEditorOpener = null
    if (opener?.isConnected && opener.getClientRects().length && !opener.matches(':disabled')) {
      opener.focus({ preventScroll: true })
      return
    }
    const description = Array.from(document.querySelectorAll<HTMLElement>('[data-expense-focus-id]'))
      .find(element => element.dataset.expenseFocusId === materialEditorItemId.value && element.getClientRects().length)
    description?.focus({ preventScroll: true })
  }

  function openMaterialEditor(file: ReimbursementDraftFile, itemId = ''): void {
    if (materialEditDisabledReason(file)) return
    const focused = document.activeElement
    materialEditorOpener = focused instanceof HTMLElement ? focused : null
    materialEditorFile.value = file
    materialEditorItemId.value = itemId
    materialEditorError.value = ''
    materialEditorVisible.value = true
    void editingMaterialPreview.open(file)
  }

  function unlinkEditedMaterial(): void {
    const link = materialEditorLink.value
    if (!link || durableActionDisabledReason.value) return
    const { item, file } = link
    const kind = file.attachmentKind ?? 'other'
    const field = expenseProofFields[kind]
    item[field] = item[field]?.filter(id => id !== file.id)
    if (kind === 'itinerary') item.itineraryAutoMatchDisabled = true
    // Unlink removes the trigger. Always return to this expense, even if activation
    // left focus on the page or on another control when the editor opened.
    materialEditorOpener = null
    materialEditorVisible.value = false
  }

  async function saveMaterialKind(values: { purpose: MaterialPurpose; materialEdits?: MaterialEdits }): Promise<void> {
    const file = materialEditorFile.value
    if (!file || durableActionDisabledReason.value) return
    const kind = values.purpose
    const changesPurpose = kind !== materialPurpose(file)
    const convertsExpenseSource = file.role === 'EXPENSE_SOURCE' && kind !== 'expense'
    if (changesPurpose && materialEditorLinkedCount.value) {
      try {
        await ElMessageBox.confirm(
          convertsExpenseSource ? '更改用途会移除票据对应的费用明细，原文件会保留。'
            : '更改用途会解除此文件与费用的关联，原文件会保留。',
          '更改材料用途',
          { confirmButtonText: '确认更改', cancelButtonText: '取消', type: 'warning' },
        )
      } catch { return }
    }
    if (!materialEditorVisible.value || materialEditorFile.value !== file || durableActionDisabledReason.value) return
    const current = drafts.files.find(candidate => candidate.id === file.id)
    if (!current || JSON.stringify(current) !== JSON.stringify(file)) {
      materialEditorError.value = '材料信息已变化，请关闭后重新打开核对'
      return
    }
    const change: Omit<ReimbursementDraftFileUpdate, 'expectedRevision'> = {}
    if (changesPurpose || needsMaterialConfirmation(file)) {
      change.role = kind === 'expense' ? 'EXPENSE_SOURCE' : 'ATTACHMENT_ONLY'
      change.attachmentKind = kind === 'expense' ? 'other' : kind
    }
    if (values.materialEdits) change.materialEdits = values.materialEdits
    if (!Object.keys(change).length) {
      materialEditorVisible.value = false
      return
    }
    const scope = beginDurableOperation()
    if (!scope) return
    const expenseBeforeChange = expenseItemSnapshot(expense.items.find((item) => item.sourceFileId === file.id))
    const dismissedBeforeChange = expense.dismissedOcrFileIds.includes(file.id)
    const preservesExistingExpense = kind === 'expense'
      && expenseBeforeChange !== null
    const shouldRecognize = changesPurpose && (['itinerary', 'hotel_bill', 'waybill'].includes(kind)
      || (kind === 'expense' && !preservesExistingExpense))
    durableOperating.value = true
    materialEditorSaving.value = true
    try {
      const result = await drafts.updateFile(file.id, change)
      if (!acceptsDurableOperation(scope)) return
      recognition.clearError(file.id)
      if (!shouldRecognize && change.role !== undefined && !needsMaterialConfirmation(result.file)) {
        recognition.confirmFilePurpose(result.file)
      }
      expense.reconcileDraftProofs(drafts.files)
      if (convertsExpenseSource) {
        // The file has left the receipt-source set. Unlike dismissing a receipt,
        // this must clear its disposition as well as the old expense association.
        expense.removeDraftFileAssociation(file.id)
      }
      if (shouldRecognize) {
        const recognized = await recognition.recognizeEditedFile(result.file, scope, materialEditorItemId.value)
        if (!acceptsDurableOperation(scope)) return
        if (kind === 'expense' && recognized) {
          if (expenseItemSnapshot(expense.items.find((item) => item.sourceFileId === file.id)) !== expenseBeforeChange
            || (!dismissedBeforeChange && expense.dismissedOcrFileIds.includes(file.id))) {
            notifyMaterialResult('warning', '识别结果已更新；保留你刚才对费用的修改，未自动新增或覆盖')
          } else {
            publishRecognizedExpense(recognized)
          }
        }
      }
      if (acceptsDurableOperation(scope)) materialEditorVisible.value = false
    } catch (error) {
      if (acceptsDurableOperation(scope)) materialEditorError.value = readableOperationError(error, '材料信息保存失败，请重试')
    } finally {
      if (operations.current(scope)) materialEditorSaving.value = false
      finishDurableOperation(scope)
    }
  }

  return {
    materialEditorVisible, materialEditorFile, materialEditorError, materialEditorSaving, materialEditorLinkedCount,
    materialEditorLink, openMaterialEditor, restoreMaterialEditorFocus, saveMaterialKind, unlinkEditedMaterial,
    editingMaterialPreview,
  }
}
