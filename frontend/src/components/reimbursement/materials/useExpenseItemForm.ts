import { attachmentKindLabels, editorProofKinds, expenseProofFields } from '@/utils/materialKinds'
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { useMaterialPreview } from '../preview/useMaterialPreview'
import { useExpenseMaterialPicker } from '../useExpenseMaterialPicker'
import { type ManualReceiptTarget } from './materialUploadBatch'
import { apiErrorMessage } from '@/api/errors'
import type { ExpenseMaterials } from './useExpenseMaterials'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ExpenseCategoryId, ExpenseItem } from '@/types/expenses'
import { isTaxiExpense } from '@/types/expenses'
import { receiptOcrResult } from '@/types/reimbursements'
import type { ReimbursementAttachmentKind } from '@/types/reimbursements'
import { formatFileSize } from '@/utils/receiptFiles'
import {
  MAX_EXPENSE_MATERIALS_PER_KIND,
  PAYMENT_PROOF_THRESHOLD_YUAN,
  evidenceRailType,
  isActiveProof,
  isCourierExpense,
  isRailExpense,
  requiresPaymentProof,
} from '@/utils/expenseProofs'
import { itineraryOptionPresentation } from '@/utils/itineraryPresentation'
import { moneyToCents } from '@/utils/money'
import { shortNotice } from '@/utils/shortNotice'
import { type EditorUploads } from './useMaterialUploads'
import { useExpenseCategories } from './useExpenseCategories'

export type ExpenseItemForm = ReturnType<typeof useExpenseItemForm>

export function useExpenseItemForm(props: {
  readonly: boolean
  submitted: boolean
  materials: ExpenseMaterials
  uploads: EditorUploads
}) {
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const { isDurableDraftEditable, durableActionDisabledReason, batchFiles, batchActive, closeEditorUploadRejection } = props.uploads
  const { expenseCategoryOptions, categoryOptionsError, expenseCategoryLabel } = useExpenseCategories()
  const durableFiles = props.materials.files
  const editorVisible = ref(false)
  const editorValidationAttempted = ref(false)
  const editorSaveError = ref('')
  const itineraryConfirmationError = ref('')
  const editorRevision = ref(0)
  const itineraryPickerOnly = ref(false)
  const editorItinerarySearch = ref('')
  const editorRevealedItinerary = ref('')
  watch(editorRevision, () => {
    editorItinerarySearch.value = ''
    editorRevealedItinerary.value = ''
    editorValidationAttempted.value = false
    editorSaveError.value = ''
    itineraryConfirmationError.value = ''
  }, { flush: 'sync' })
  function editorValues(item?: ExpenseItem) {
    return {
      id: item?.id ?? '',
      category: (expense.generalMode ? '' : item?.category ?? expenseCategoryOptions.value[0]?.categoryId ?? '') as ExpenseCategoryId,
      subjectValue: item?.subjectValue ?? '',
      welfareType: (item?.welfareType ?? 'other') as 'express' | 'other' | '',
      waybillFileIds: [...(item?.waybillFileIds ?? [])],
      date: item?.date ?? '',
      description: item?.description ?? '',
      amount: item?.amount ?? '',
      receiptCount: item?.sourceFileId || item?.source === 'ocr' ? 1 : item?.receiptCount ?? 1,
      transportType: item?.transportType ?? (item?.requiresItinerary ? 'ride_hailing' : 'other'),
      itineraryFileIds: [...(item?.itineraryFileIds ?? [])],
      itineraryAutoMatchDisabled: item?.itineraryAutoMatchDisabled ?? false,
      paymentProofFileIds: [...(item?.paymentProofFileIds ?? [])],
      hotelBillFileIds: [...(item?.hotelBillFileIds ?? [])],
      receiptAttachmentFileIds: [...(item?.receiptAttachmentFileIds ?? [])],
    }
  }
  const editor = reactive(editorValues())

  const materialPicker = useExpenseMaterialPicker({
    draft: () => drafts.currentDraft,
    editable: isDurableDraftEditable,
    blocked: () => Boolean(durableActionDisabledReason.value),
    items: () => expense.items,
    files: () => durableFiles.value,
    editor: { state: editor, visible: editorVisible, pickerOnly: itineraryPickerOnly, revision: editorRevision },
  })
  const editorCategory = computed(() => expense.generalMode
    ? expense.generalSubjects.find(option => option.value === editor.subjectValue)?.categoryId ?? ''
    : editor.category)
  const editorTransportType = computed(() => expense.generalMode && editorCategory.value !== 'local_transport'
    ? 'other' : editor.transportType)
  const editorCategoryValue = computed({
    get: () => expense.generalMode ? editor.subjectValue : editor.category,
    set: (value: string) => {
      const category = expenseCategoryOptions.value.find(option => option.value === value)
      if (expense.generalMode) editor.subjectValue = category?.value ?? ''
      else editor.category = category?.categoryId ?? ''
      if (editorCategory.value !== 'local_transport') editor.transportType = 'other'
    },
  })
  const previewOptions = {
    draftId: () => drafts.currentDraft?.id,
    files: () => durableFiles.value,
    submitted: () => props.submitted,
  }
  const sourcePreview = useMaterialPreview(previewOptions)
  const reviewingSource = ref(false)
  watch(editorVisible, visible => {
    if (visible) return
    closeEditorUploadRejection()
    reviewingSource.value = false
    sourcePreview.close()
  }, { flush: 'sync' })
  const editorItem = computed(() => expense.items.find(item => item.id === editor.id))
  const editorItineraryOptions = computed(() => {
    const suggestion = props.materials.suggestion(editorItem.value?.sourceFileId)
    return materialPicker.itinerary.candidates.value.map((file) => ({ file,
      recommended: suggestion?.itineraryFileId === file.id,
      ...itineraryOptionPresentation(file, expense.items, suggestion?.itineraryFileId === file.id ? suggestion : undefined),
    })).sort((a, b) => Number(b.recommended) - Number(a.recommended))
  })
  const editorItineraryFiles = computed(() => editorItineraryOptions.value.map(({ file }) => file))
  const editorExpress = computed(() => isCourierExpense({ category: editorCategory.value, welfareType: editor.welfareType || undefined }))
  const manualReceiptOptions = computed(() => durableFiles.value.filter((file) => isActiveProof(file, 'other')
    && !expense.items.some((item) => item.id !== editor.id && item.receiptAttachmentFileIds?.includes(file.id))))
  const editorReceiptOptions = computed(() => manualReceiptOptions.value.map(file => {
    const pageCount = file.mediaType === 'application/pdf' ? file.materialClassification?.pageCount : null
    return { file, fileSize: formatFileSize(file.sizeBytes), summary: pageCount ? `${pageCount} 页` : undefined }
  }))
  const manualReceiptBatchEntries = computed(() => batchFiles.value.filter((entry) => entry.manualReceiptTarget
    && acceptsManualReceiptTarget(entry.manualReceiptTarget)))
  const hasFailedManualReceiptUploads = computed(() => manualReceiptBatchEntries.value.some(entry => entry.status === 'failed'))
  const editorSource = computed(() => props.materials.source(editor.id))
  const editorEvidence = computed(() => receiptOcrResult(editorSource.value))
  const editorSourceInvoice = computed(() => Boolean(editorItem.value?.sourceFileId || editorItem.value?.source === 'ocr'))
  const editorIsTaxi = computed(() => isTaxiExpense({ transportType: editorTransportType.value }))
  const editorShowsItinerary = computed(() => editorCategory.value === 'local_transport' && editorTransportType.value === 'ride_hailing')
  const itineraryMatchDisabled = computed(() => Boolean(durableActionDisabledReason.value) || batchActive.value)
  const editorItineraryMatchFields = computed(() => ({
    amount: editor.amount,
    date: editor.date,
    description: editor.description,
    transportType: editorTransportType.value,
  }))
  watch(editorShowsItinerary, show => {
    if (!show && !itineraryPickerOnly.value) materialPicker.itinerary.discardMatch()
  })
  const editorRailCategory = computed(() => isRailExpense({
    category: editorCategory.value, transportType: editorTransportType.value,
  }, expense.generalMode))
  const editorNeedsPaymentProof = computed(() => requiresPaymentProof({
    amount: editor.amount,
    category: editorCategory.value,
    transportType: editorTransportType.value,
    subjectValue: editor.subjectValue,
    receiptCount: editor.receiptCount,
    source: editorItem.value?.source,
    sourceFileId: editorItem.value?.sourceFileId,
  }, editorSource.value))
  const editorProofFields = computed(() => {
    return editorProofKinds.map(kind => {
      const options = durableFiles.value.filter(file => isActiveProof(file, kind))
      const field = expenseProofFields[kind]
      const label = attachmentKindLabels[kind]
      if (kind === 'waybill') {
        return { kind, field, options, label: `${label}（可选）`, visible: editorExpress.value,
          hint: '关联运单后，请在本笔费用附上对应发票。' }
      }
      if (kind === 'hotel_bill') {
        return { kind, field, options, label, visible: editorCategory.value === 'lodging' || editor[field].length > 0,
          hint: `每笔住宿都须关联住宿明细，可选多份或与其他住宿费用共用；单张票据超过 ${PAYMENT_PROOF_THRESHOLD_YUAN} 元另须付款凭证。` }
      }
      const optional = !props.submitted && isDurableDraftEditable() && options.length > 0
      return { kind, field, options, label, visible: optional || editorNeedsPaymentProof.value || editor[field].length > 0,
        hint: !editorNeedsPaymentProof.value ? '' : editorRailCategory.value
          ? '原票识别为非铁路票据，请核对费用类别或关联付款凭证。'
          : `单张票据超过 ${PAYMENT_PROOF_THRESHOLD_YUAN} 元须附付款凭证。` }
    }).filter(field => field.visible)
  })
  const manualReceiptLimitMessage = `每笔手工费用最多关联 ${MAX_EXPENSE_MATERIALS_PER_KIND} 份票据材料`

  function openEditItem(item?: ExpenseItem, itineraryOnly = false): void {
    if (props.readonly || batchActive.value) return
    if (!item && !expenseCategoryOptions.value.length) {
      shortNotice.error(categoryOptionsError.value || `${expenseCategoryLabel.value}尚未加载，请稍后重试`)
      return
    }
    itineraryPickerOnly.value = itineraryOnly
    Object.assign(editor, editorValues(item))
    editorRevision.value += 1
    materialPicker.itinerary.reset()
    editorVisible.value = true
  }

  function openExpenseReview(item: ExpenseItem): void {
    if (props.readonly || batchActive.value) return
    const file = props.materials.source(item.id)
    reviewingSource.value = file?.status === 'ACTIVE'
    openEditItem(item)
    if (file?.status === 'ACTIVE') void sourcePreview.open(file)
  }

  function openItineraryPicker(item: ExpenseItem): void {
    if (durableActionDisabledReason.value) return
    // Unconfirmed suggestions still need a transport type selected in the full editor.
    const rideHailing = item.category === 'local_transport'
      && (item.transportType === 'ride_hailing' || (!item.transportType && item.requiresItinerary))
    openEditItem(item, rideHailing)
  }

  function acceptsManualReceiptTarget(target: ManualReceiptTarget): boolean {
    return editorVisible.value && !editorSourceInvoice.value
      && target.editorRevision === editorRevision.value
      && target.draftId === drafts.currentDraft?.id
      && isDurableDraftEditable()
  }
  const editorFieldErrors = computed(() => {
    if (!editorValidationAttempted.value) return undefined
    let category = ''
    if (expense.generalMode && !editor.subjectValue) category = '请选择费用科目'
    else if (expense.generalSubjectUnavailable(editor)) category = '原费用科目已停用，请重新选择'
    else if (!expenseCategoryOptions.value.some(option => option.value === editorCategoryValue.value)) {
      category = `请选择${expenseCategoryLabel.value}`
    }
    return {
      category,
      date: editor.date?.trim() ? '' : '请选择发生日期',
      description: editor.description.trim() ? '' : '请填写说明',
      amount: moneyToCents(editor.amount) === null ? '金额必须为非负数，且最多两位小数' : '',
      receiptCount: !editorSourceInvoice.value && (!Number.isInteger(editor.receiptCount) || editor.receiptCount < 1)
        ? '票据张数至少为 1' : '',
      welfare: !expense.generalMode && editorCategory.value === 'employee_welfare' && !editor.welfareType
        ? '请选择福利费细分' : '',
      itinerary: editorShowsItinerary.value
        ? materialPicker.itinerary.validateSelection(editorItineraryMatchFields.value) ?? '' : '',
      receipts: editor.receiptAttachmentFileIds.some((id) => !manualReceiptOptions.value.some((file) => file.id === id))
        ? '票据材料已删除、用途已改变或已被其他费用使用，请重新选择' : '',
    }
  })

  async function saveItem(event: MouseEvent): Promise<void> {
    if (props.readonly || batchActive.value || !editorVisible.value) return
    editorSaveError.value = ''
    editorValidationAttempted.value = true
    if (editorFieldErrors.value && Object.values(editorFieldErrors.value).some(Boolean)) {
      const dialog = (event.currentTarget as HTMLElement | null)?.closest('.expense-item-editor')
      const revision = editorRevision.value
      await nextTick()
      if (!editorVisible.value || revision !== editorRevision.value) return
      const field = dialog?.querySelector('.el-form-item.is-error')
      field?.scrollIntoView?.({ block: 'nearest' })
      const control = field?.querySelector<HTMLElement>('input[aria-invalid="true"], textarea[aria-invalid="true"]')
        ?? field?.querySelector<HTMLElement>('button:not(:disabled)')
      control?.focus({ preventScroll: true })
      return
    }
    try {
      if (hasFailedManualReceiptUploads.value) {
        throw new Error('仍有票据材料上传失败，请重试或移除后保存')
      }
      const editorReferences = {
        itinerary: editorShowsItinerary.value ? editor.itineraryFileIds
          : editorIsTaxi.value ? editorItem.value?.itineraryFileIds ?? [] : [],
        payment_proof: editor.paymentProofFileIds,
        hotel_bill: editor.hotelBillFileIds,
        waybill: editorExpress.value ? editor.waybillFileIds : [],
        other: editorSourceInvoice.value ? [] : editor.receiptAttachmentFileIds,
      } satisfies Record<ReimbursementAttachmentKind, string[]>
      for (const kind of Object.keys(editorReferences) as ReimbursementAttachmentKind[]) {
        if (editorReferences[kind].length > MAX_EXPENSE_MATERIALS_PER_KIND) {
          throw new Error(kind === 'other' ? manualReceiptLimitMessage
            : `每笔费用最多关联 ${MAX_EXPENSE_MATERIALS_PER_KIND} 份${attachmentKindLabels[kind]}`)
        }
      }
      expense.upsertManualItem({
        id: editor.id || undefined,
        category: editorCategory.value,
        subjectValue: expense.generalMode ? editor.subjectValue : undefined,
        welfareType: !expense.generalMode && editorCategory.value === 'employee_welfare' ? editor.welfareType || undefined : undefined,
        waybillFileIds: [...editorReferences.waybill],
        date: editor.date,
        displayDate: editor.date,
        description: editor.description,
        amount: editor.amount,
        receiptCount: editorSourceInvoice.value ? 1 : editor.receiptCount,
        requiresItinerary: editorTransportType.value === 'ride_hailing',
        transportType: editorTransportType.value,
        itineraryFileIds: [...editorReferences.itinerary],
        itineraryAutoMatchDisabled: editorShowsItinerary.value
          ? editor.itineraryAutoMatchDisabled : editorItem.value?.itineraryAutoMatchDisabled,
        paymentProofFileIds: [...editorReferences.payment_proof],
        hotelBillFileIds: [...editorReferences.hotel_bill],
        receiptAttachmentFileIds: [...editorReferences.other],
        railType: evidenceRailType(editorRailCategory.value ? 'rail_fare' : editorCategory.value,
          editorItem.value?.railType, editorEvidence.value),
        originalCurrency: editorItem.value?.originalCurrency,
        originalAmount: editorItem.value?.originalAmount,
        originalDetailsEdited: editorItem.value?.originalDetailsEdited,
        cnyAmountConfirmed: editorItem.value?.cnyAmountConfirmed,
        requiresCnyConfirmation: editorItem.value?.requiresCnyConfirmation,
        warnings: [],
      })
      editorVisible.value = false
      void expense.refreshCalculations()
    } catch (error) {
      editorSaveError.value = apiErrorMessage(error, '费用明细保存失败，请核对后重试')
    }
  }

  return {
    editor, editorVisible, editorRevision, itineraryPickerOnly, materialPicker,
    editorItinerarySearch, editorRevealedItinerary, itineraryConfirmationError,
    editorSource, sourcePreview, reviewingSource, editorSourceInvoice, editorReceiptOptions,
    editorCategory, editorCategoryValue, editorProofFields,
    expenseCategoryOptions, expenseCategoryLabel, editorFieldErrors, editorSaveError, saveItem,
    editorShowsItinerary, editorItineraryOptions, editorItineraryFiles, editorItineraryMatchFields, itineraryMatchDisabled,
    manualReceiptBatchEntries, hasFailedManualReceiptUploads, manualReceiptLimitMessage, acceptsManualReceiptTarget,
    openNewItem: () => openEditItem(), openExpenseReview, openItineraryPicker,
  }
}
