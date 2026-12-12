<script setup lang="ts">
import axios from 'axios'
import { Refresh } from '@element-plus/icons-vue'
import { ElMessageBox, type ButtonInstance } from 'element-plus'
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowReactive, useId, watch } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import AccessibleFormItem from '@/components/AccessibleFormItem.vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import MaterialStatusRow from './MaterialStatusRow.vue'
import MaterialStateRecoveryNotice from './MaterialStateRecoveryNotice.vue'
import UploadFailureRow from './UploadFailureRow.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import MaterialPreviewContent from './MaterialPreviewContent.vue'
import ExpenseReceiptReviewLayout from './ExpenseReceiptReviewLayout.vue'
import ExpenseFileSelect from './ExpenseFileSelect.vue'
import ExpenseUploadBatch from './ExpenseUploadBatch.vue'
import EditorUploadRejection from './EditorUploadRejection.vue'
import ItineraryPickerActions from './ItineraryPickerActions.vue'
import { useMaterialPreview } from './useMaterialPreview'
import { useExpenseMaterialPicker, type ProofKind, type ProofUploadTarget } from './useExpenseMaterialPicker'
import ExpenseItemActions from './ExpenseItemActions.vue'
import ExpenseAssociationDialog from './ExpenseAssociationDialog.vue'
import ExpenseItemCategory from './ExpenseItemCategory.vue'
import ExpenseItemMaterials from './ExpenseItemMaterials.vue'
import MaterialEditDialog from './MaterialEditDialog.vue'
import MaterialAssociationDialog from './MaterialAssociationDialog.vue'
import ProofMaterialList from './ProofMaterialList.vue'
import ExpenseReviewHints from './ExpenseReviewHints.vue'
import { expenseReviewHints, type ExpenseReviewField, type ExpenseMaterialFocus } from '@/utils/expenseReview'

import { apiErrorCode, apiErrorMessage, withRequestId, splitRequestError } from '@/api/errors'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ExpenseCategoryId, ExpenseItem } from '@/types/expenses'
import type { MaterialEdits } from '@/types/materialDetails'
import { isTaxiExpense } from '@/types/expenses'
import { isCurrentItineraryOcrResult, isItineraryOcrResult } from '@/types/receipts'
import { receiptOcrResult } from '@/types/reimbursements'
import type {
  ReimbursementAttachmentKind,
  ReimbursementDraftFile,
  ReimbursementDraftFileRole,
  ReimbursementDraftFileUpdate,
} from '@/types/reimbursements'
import { fileRecognitionEvidence, manualMaterialState, materialPurpose, type MaterialPurpose } from '@/utils/materialDetails'
import { attachmentKindLabels, durableOcrSummary, formatFileSize } from '@/utils/receiptFiles'
import {
  MAX_EXPENSE_MATERIALS_PER_KIND,
  evidenceRailType,
  expenseProofFields,
  hasCourierInvoice,
  isActiveProof,
  isCourierExpense,
  isRailExpense,
  isUnresolvedExpenseSourceFile,
  materialSubmissionBlockReason,
  missingExpenseMaterials,
  needsMaterialConfirmation,
  requiresPaymentProof,
  requiresSinglePageInvoice,
  unlinkedProofLabel,
} from '@/utils/expenseProofs'
import { itineraryConfirmationWarnings, recognizedItinerarySource, suggestItineraries } from '@/utils/itineraryMatching'
import { itineraryOptionPresentation } from '@/utils/itineraryPresentation'
import { captureVerticalScroll, firstVisibleDialogAction, firstVisibleWorkspaceAction, keepActionVisible, restoreFocusAfterRowRemoval, workspaceViewport } from '@/utils/visibleAction'
import { moneyToCents } from '@/utils/money'
import { closeShortNotice, shortNotice } from '@/utils/shortNotice'

const props = withDefaults(defineProps<{
  mobile?: boolean
  readonly?: boolean
  submitted?: boolean
  dialogContainer?: HTMLElement
  refreshingMaterialStatus?: boolean
  materialStatusError?: string
  refreshingDraft?: boolean
  draftRefreshError?: string
  saveError?: string
}>(), {
  mobile: false,
  readonly: false,
  submitted: false,
  dialogContainer: undefined,
  refreshingMaterialStatus: false,
  materialStatusError: '',
  refreshingDraft: false,
  draftRefreshError: '',
  saveError: '',
})
const emit = defineEmits<{ 'refresh-draft': [event: MouseEvent]; 'refresh-material-status': [event: MouseEvent]; 'material-revision-changed': [] }>()

const expense = useExpenseStore()
const drafts = useReimbursementDraftStore()
const durableExpenseInput = ref<HTMLInputElement | null>(null)
const durableAttachmentInput = ref<HTMLInputElement | null>(null)
const durableItineraryInput = ref<HTMLInputElement | null>(null)
const durablePaymentProofInput = ref<HTMLInputElement | null>(null)
const durableHotelBillInput = ref<HTMLInputElement | null>(null)
const durableWaybillInput = ref<HTMLInputElement | null>(null)
const manualReceiptInput = ref<HTMLInputElement | null>(null)
interface ManualReceiptTarget { draftId: string; editorRevision: number }
const manualReceiptTarget = ref<ManualReceiptTarget | null>(null)
const materialEditorVisible = ref(false)
const expenseItemsHeading = ref<HTMLElement | null>(null)
const expenseAssociationVisible = ref(false)
const expenseAssociationFile = ref<ReimbursementDraftFile>()
let expenseAssociationOpener: HTMLElement | undefined
let expenseAssociationList: HTMLElement | undefined
const materialEditorFile = ref<ReimbursementDraftFile | null>(null)
const materialEditorItemId = ref('')
const materialEditorError = ref('')
const durableOperating = ref(false)
const materialEditorSaving = ref(false)
const retryingRecognition = ref<{
  fileId: string
  fileName: string
  generation: number
} | null>(null)
const durableErrors = reactive<Record<string, string>>({})
const fileRecovery = ref<{ fileId: string; itemId?: string }>()
watch(() => drafts.mutationError, () => { fileRecovery.value = undefined }, { flush: 'sync' })
type BatchFileStatus = 'queued' | 'uploading' | 'uploaded' | 'recognizing' | 'needs_review' | 'done' | 'skipped' | 'rejected' | 'failed'
interface DurableSelectionOptions {
  manualReceiptTarget?: ManualReceiptTarget
  manualItineraryAssociation?: boolean
  itineraryEditorRevision?: number
  target?: ProofUploadTarget
}
interface BatchFile extends DurableSelectionOptions {
  key: string
  uploadOperationId?: string
  name: string
  source?: File
  role: ReimbursementDraftFileRole
  attachmentKind: ReimbursementAttachmentKind
  autoClassify: boolean
  status: BatchFileStatus
  uploaded?: ReimbursementDraftFile
  includeInRecognitionProgress?: boolean
  recognized?: boolean
  error?: string
  skippedForLimit?: boolean
}
interface PendingRecognition {
  draftId: string
  fileReadVersion: number
  evidence: string
  manualState: string
  acknowledgedInGeneration?: number
  observedRunning: boolean
  retry?: { file: ReimbursementDraftFile; reason: string; onSettled?: () => void }
}
const pendingRecognitions = shallowReactive(new Map<string, PendingRecognition>())
const batchFiles = ref<BatchFile[]>([])
const batchPhase = ref<'processing' | 'uploading' | 'recognizing' | 'done' | null>(null)
const retryingBatchFile = ref<string>()
const batchNeedsOcr = ref(false)
type RejectedEditorFile = { name: string; reason: string }
const editorUploadRejection = ref<{ label: string; files: RejectedEditorFile[]; target: EditorUploadTarget }>()
const activeEditorRejection = computed(() => {
  const rejection = editorUploadRejection.value
  return rejection && isCurrentEditorUpload(rejection.target) ? rejection : undefined
})
let batchScope: DurableOperationScope | null = null
let batchPipelineId: number | null = null
let batchOriginalFileIds = new Set<string>()
const batchActive = computed(() => batchPhase.value !== null && batchPhase.value !== 'done')
const batchWaitingForOcr = computed(() => batchFiles.value.some(file => file.status === 'recognizing'))
const batchSkippedCount = computed(() => batchFiles.value.filter((file) => file.status === 'skipped').length)
const duplicateUploadCount = computed(() => batchFiles.value.filter(isDuplicateUpload).length)
const batchRejectedCount = computed(() => batchFiles.value.filter(file => file.status === 'rejected' && !file.error).length)
const visibleMutationError = computed(() => {
  const message = drafts.mutationError
  if (!message) return message
  if (message === props.saveError) return ''
  return batchFiles.value.some(file => matchesUploadFailure(message, file)) ? '' : message
})
function matchesUploadFailure(message: string, file: BatchFile): boolean {
  if (!message || !file.error || !file.source || !showsUploadFailure(file)) return false
  const failure = splitRequestError(message)
  const reported = splitRequestError(file.error)
  return failure.reason.replace(/；已同步报销内容最新状态$/u, '') === reported.reason
    && failure.requestId === reported.requestId
}
function showsUploadFailure(file: BatchFile): boolean {
  return !file.uploaded && (file.status === 'failed'
    || (['uploading', 'rejected'].includes(file.status) && Boolean(file.error)))
}
function needsLocalUploadAction(file: BatchFile): boolean {
  if (file.uploaded) return false
  return file.status === 'rejected' ? Boolean(file.error) : file.status === 'failed' && Boolean(file.source)
}
function isDuplicateUpload(file: BatchFile): boolean {
  return file.status === 'skipped' && !file.skippedForLimit
}
const uploadOperationActive = computed(() => batchActive.value && batchFiles.value.some((file) =>
  ['queued', 'uploading'].includes(file.status)))
const shouldPollDurableOcr = computed(() =>
  isDurableDraftEditable() && drafts.runningOcrFiles.length > 0)
const batchStatusLabels: Record<BatchFileStatus, string> = {
  queued: '等待上传', uploading: '上传中', uploaded: '等待识别', recognizing: '识别中', done: '已完成', skipped: '重复，已跳过', failed: '需要处理',
  needs_review: '待核对', rejected: '未上传',
}
const proofLimitMessage = (kind: ReimbursementAttachmentKind) => `每笔费用最多关联 ${MAX_EXPENSE_MATERIALS_PER_KIND} 份${attachmentKindLabels[kind]}`
const manualReceiptLimitMessage = `每笔手工费用最多关联 ${MAX_EXPENSE_MATERIALS_PER_KIND} 份票据材料`
function batchStatusLabel(file: BatchFile): string {
  return file.skippedForLimit ? proofLimitMessage(file.attachmentKind) : batchStatusLabels[file.status]
}
function batchResultNeedsAttention(file: BatchFile): boolean {
  return file.status === 'failed' || file.status === 'needs_review' || needsLocalUploadAction(file)
}
function batchDisposition(file: BatchFile): string | undefined {
  const fileId = file.uploaded?.id
  if (!batchResultNeedsAttention(file) || !fileId) return
  if (expense.items.some(item => item.sourceFileId === fileId)) return '已添加到费用明细'
  if (expense.items.some(item => linksMaterial(item, fileId))) return '已关联费用'
  if (expense.dismissedOcrFileIds.includes(fileId)) return '已保留为附件'
}
const batchCompletedCount = computed(() => batchFiles.value.filter(file =>
  (file.status === 'done' || batchDisposition(file)) && !batchNeedsFollowup(file)).length)
const batchPendingCount = computed(() => batchFiles.value.filter(batchNeedsFollowup).length)
const batchRecognizingAgain = computed(() =>
  batchFiles.value.some(entry => isRetryingDurableRecognition(batchRecognitionFile(entry))))
const batchBusy = computed(() =>
  batchActive.value || batchWaitingForOcr.value || batchRecognizingAgain.value)
const batchTitle = computed(() => batchBusy.value ? '正在处理材料'
  : batchPendingCount.value ? '本批处理结果' : '本批材料已处理')
const batchProgressFiles = computed(() => batchFiles.value.filter(file => file.status !== 'skipped' && file.status !== 'rejected'))
const visibleBatchFiles = computed(() => batchFiles.value.filter(file =>
  !isDuplicateUpload(file) && (file.status !== 'rejected' || needsLocalUploadAction(file))))
const batchStages = computed(() => {
  const files = batchProgressFiles.value
  if (!files.length) return []
  const upload = { key: 'upload', label: '已上传', count: files.filter(file => file.uploaded).length, total: files.length }
  const recognitionFiles = files.filter(file => file.includeInRecognitionProgress ?? materialUploadNeedsOcr(file))
  return recognitionFiles.length ? [upload, {
    key: 'recognition', label: '已识别',
    count: recognitionFiles.filter(file => file.recognized).length, total: recognitionFiles.length,
  }] : [upload]
})
function batchRecognitionFile(entry: BatchFile): ReimbursementDraftFile | undefined {
  return drafts.files.find(file => file.id === entry.uploaded?.id)
}
function batchIsRetrying(file: BatchFile): boolean {
  return isRetryingDurableRecognition(batchRecognitionFile(file)) || retryingBatchFile.value === file.key
}
function batchExpenseToComplete(file: BatchFile): ExpenseItem | undefined {
  if ((file.status !== 'done' && file.status !== 'failed') || !file.uploaded) return
  return expense.items.find(item => item.sourceFileId === file.uploaded?.id && (!item.date || !item.amount))
}
function batchNeedsFollowup(file: BatchFile): boolean {
  if (batchExpenseToComplete(file)) return true
  if (batchResultNeedsAttention(file)) return !batchDisposition(file)
  const current = batchRecognitionFile(file)
  return file.status === 'done' && Boolean(current && isUnresolvedDurableOcrFile(current))
}
function batchMaterialToReview(file: BatchFile): ExpenseMaterialFocus | undefined {
  const incomplete = batchExpenseToComplete(file)
  if (incomplete) return { itemId: incomplete.id }
  const current = batchRecognitionFile(file)
  if (!current || current.status !== 'ACTIVE' || batchDisposition(file)) return
  if (!batchNeedsFollowup(file) && !batchIsRetrying(file)) return
  const item = expense.items.find(item => linksMaterial(item, current.id))
  return item ? { itemId: item.id } : { fileId: current.id }
}
function focusBatchMaterial(file: BatchFile): void {
  const target = batchMaterialToReview(file)
  if (target) focusMaterial(target, Boolean(batchExpenseToComplete(file)))
}
function batchStatus(file: BatchFile): string {
  if (batchIsRetrying(file)) return '重试中'
  if (batchExpenseToComplete(file)) return '待补费用信息'
  const disposition = batchDisposition(file)
  if (disposition) return disposition
  const current = batchRecognitionFile(file)
  if (file.status === 'done' && current && isUnresolvedDurableOcrFile(current)) return '待确认入账'
  if (file.status === 'failed') {
    if (current && requiresSinglePageInvoice(current)) return '需拆分'
    if (current && needsMaterialConfirmation(current) && current.ocrStatus === 'COMPLETE' && !current.ocrStale) return '待确认用途'
    return file.uploaded ? '识别失败' : '上传失败'
  }
  if (file.skippedForLimit) return '超出上限'
  return batchStatusLabel(file)
}
function batchStatusType(file: BatchFile): 'info' | 'primary' | 'danger' | 'warning' {
  if (batchIsRetrying(file) || file.status === 'uploading' || file.status === 'recognizing') return 'primary'
  if (batchExpenseToComplete(file)) return 'warning'
  if (batchDisposition(file)) return 'info'
  if (file.status === 'needs_review' || ['待确认用途', '需拆分', '待确认入账'].includes(batchStatus(file))) return 'warning'
  if (file.status === 'failed' || file.status === 'rejected') return 'danger'
  return 'info'
}

async function retryBatchFile(file: BatchFile, event: MouseEvent): Promise<void> {
  const button = event.currentTarget as HTMLButtonElement
  const row = button.closest<HTMLElement>('.batch-progress-row')
  const section = row?.closest<HTMLElement>('.batch-progress')
  const nextRow = row?.nextElementSibling
  const wasFocused = button === document.activeElement
  const scrollStart = window.scrollY
  const triggerBox = button.getBoundingClientRect()
  const bounds = workspaceViewport(button)
  const startedInView = triggerBox.bottom > bounds.top && triggerBox.top < bounds.bottom
  async function restoreFocus(): Promise<void> {
    await nextTick()
    const active = document.activeElement
    if (!wasFocused || active !== (button.isConnected ? button : document.body) || materialDialogOpen()) return
    const target = button.isConnected ? button : row?.isConnected
      ? row.querySelector<HTMLElement>('[data-batch-retry]:not([aria-disabled="true"]), [data-batch-review]') ?? row
      : nextRow instanceof HTMLElement && nextRow.isConnected ? nextRow : section?.querySelector<HTMLElement>('[data-testid="batch-end"]')
    if (target?.isConnected) focusMaterialDestination(target, startedInView && window.scrollY === scrollStart)
  }
  await retryFailedBatchUpload(file, event)
  await restoreFocus()
}

function focusMaterialDestination(target: HTMLElement, reveal: boolean): void {
  target.focus({ preventScroll: true })
  if (!reveal) return
  const { top, bottom } = workspaceViewport(target)
  const box = target.getBoundingClientRect()
  const isButton = target instanceof HTMLButtonElement
  if ((isButton ? box.top : box.bottom) < top) window.scrollBy(0, Math.floor(box.top - top) - 4)
  else if ((isButton ? box.bottom : box.top) > bottom) window.scrollBy(0, Math.ceil(box.bottom - bottom) + 4)
}

let durableOperationGeneration = 0
let durableUnmounted = false
let activeDurableOperation: DurableOperationScope | null = null
let durableOcrPollTimer: number | null = null
const editorVisible = ref(false)
const editorValidationAttempted = ref(false)
const editorSaveError = ref('')
const itineraryConfirmationError = ref('')
const hasOpenMaterialEditor = computed(() => editorVisible.value || proofPickerVisible.value || materialEditorVisible.value)
const editorRevision = ref(0)
const itineraryBatchEditorRevision = ref<number | null>(null)
const itineraryPickerOnly = ref(false)
const associationDialog = ref<InstanceType<typeof MaterialAssociationDialog>>()
const editorItineraryList = ref<InstanceType<typeof ProofMaterialList>>()
const editorItinerarySearch = ref('')
const editorRevealedItinerary = ref('')
watch(editorRevision, () => {
  editorItinerarySearch.value = ''
  editorRevealedItinerary.value = ''
  editorValidationAttempted.value = false
  editorSaveError.value = ''
  itineraryConfirmationError.value = ''
}, { flush: 'sync' })
const editor = reactive({
  id: '',
  category: '' as ExpenseCategoryId,
  subjectValue: '',
  welfareType: 'other' as 'express' | 'other' | '',
  waybillFileIds: [] as string[],
  date: '',
  description: '',
  amount: '',
  receiptCount: 1,
  transportType: 'other' as NonNullable<ExpenseItem['transportType']>,
  itineraryFileIds: [] as string[],
  itineraryAutoMatchDisabled: false,
  paymentProofFileIds: [] as string[],
  hotelBillFileIds: [] as string[],
  receiptAttachmentFileIds: [] as string[],
})

const durableRoleLabels: Record<ReimbursementDraftFileRole, string> = {
  EXPENSE_SOURCE: '票据',
  ATTACHMENT_ONLY: '行程单/证明材料',
}

const categoryNames = computed<Record<string, string>>(() =>
  Object.fromEntries(expense.categories.map((item) => [item.id, item.name])),
)
const materialPicker = useExpenseMaterialPicker({
  draft: () => drafts.currentDraft,
  editable: isDurableDraftEditable,
  blocked: () => Boolean(durableActionDisabledReason.value),
  items: () => expense.items,
  files: () => durableFiles.value,
  editor: { state: editor, visible: editorVisible, pickerOnly: itineraryPickerOnly, revision: editorRevision },
})
const { visible: proofPickerVisible, kind: proofPickerKind, selection: proofPickerSelection,
  error: proofPickerError, item: proofPickerItem, candidates: currentProofOptions,
  changed: proofPickerChanged } = materialPicker.proof
const { changed: itineraryPickerChanged,
  uploadError: itineraryPickerUploadError, item: itineraryPickerItem, candidates: itineraryOptions,
} = materialPicker.itinerary
const openProofPicker = materialPicker.proof.open
const saveProofSelection = materialPicker.proof.confirm

const chooseEditorItineraries = materialPicker.itinerary.choose

const expenseCategoryOptions = computed(() => expense.generalMode
  ? expense.generalSubjects.map(({ value, label, categoryId }) => ({ value, label, categoryId }))
  : expense.manualCategories.map(({ id, name }) => ({ value: id, label: name, categoryId: id })))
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
const showLockedFileMetadata = computed(() => props.readonly && drafts.currentDraft?.status === 'LOCKED')
const durableFiles = computed(() => drafts.files.filter((file) =>
  file.status !== 'PURGED' || showLockedFileMetadata.value))
const previewOptions = {
  draftId: () => drafts.currentDraft?.id,
  files: () => durableFiles.value,
  submitted: () => props.submitted,
}
const materialPreview = useMaterialPreview(previewOptions)
const sourcePreview = useMaterialPreview(previewOptions)
const editingMaterialPreview = useMaterialPreview(previewOptions)
let materialPreviewOpener: HTMLElement | null = null
async function openMaterialPreview(file: ReimbursementDraftFile | undefined): Promise<void> {
  const opener = document.activeElement
  const opening = materialPreview.open(file)
  if (materialPreview.state.visible && opener instanceof HTMLButtonElement) materialPreviewOpener = opener
  await opening
}

function restoreMaterialPreviewFocus(): void {
  void finishMaterialDialog('preview')
  if (materialPreview.state.visible) return
  const opener = materialPreviewOpener
  materialPreviewOpener = null
  if (opener?.isConnected && !opener.matches(':disabled')) opener.focus({ preventScroll: true })
}
const reviewingSource = ref(false)
watch(editorVisible, visible => {
  if (visible) return
  closeEditorUploadRejection()
  reviewingSource.value = false
  sourcePreview.close()
}, { flush: 'sync' })
const preview = materialPreview.state
const previewLoading = computed(() => preview.loading)
const reviewHintsById = computed(() => new Map(expense.items.map(item => [item.id, expenseReviewHints(item, durableFiles.value)])))
function reviewHintsFor(item: ExpenseItem, field: ExpenseReviewField) {
  return (reviewHintsById.value.get(item.id) ?? []).filter(hint => hint.field === field)
}

const activeRecognitionStatus = computed(() => {
  if (batchActive.value) return null
  const retrying = retryingRecognition.value
  if (retrying) {
    return {
      fileId: retrying.fileId,
      title: `正在重新识别“${retrying.fileName}”`,
    }
  }
  const running = drafts.runningOcrFiles[0]
  return running
    ? {
        fileId: running.id,
        title: `正在${activeRecognitionRetry(running.id) ? '重新识别' : '识别'}“${running.name}”`,
      }
    : null
})
const hasVisibleDurableFiles = computed(() => durableFiles.value.some((file) =>
  !batchActive.value || batchOriginalFileIds.has(file.id),
))
const clearableDurableFiles = computed(() => durableFiles.value.filter((file) => ['ACTIVE', 'DELETING'].includes(file.status)))
function linksMaterial(item: ExpenseItem, fileId: string): boolean {
  return item.sourceFileId === fileId || Object.values(expenseProofFields).some(field => item[field]?.includes(fileId))
}
const unlinkedDurableFiles = computed(() => durableFiles.value.filter((file) =>
  (!batchActive.value || batchOriginalFileIds.has(file.id))
  && !expense.items.some(item => linksMaterial(item, file.id)),
))
const materialRecoveryFileId = computed(() =>
  unlinkedDurableFiles.value.find(file => file.id === fileRecovery.value?.fileId)?.id)
const materialRecoveryMessage = computed(() => props.draftRefreshError || visibleMutationError.value)
const linkedMaterialRecovery = computed(() => {
  const target = fileRecovery.value
  if (!target || !materialRecoveryMessage.value) return undefined
  const file = durableFiles.value.find(file => file.id === target.fileId)
  if (!file || (file.role !== 'EXPENSE_SOURCE' && !isActiveProof(file, file.attachmentKind ?? 'other'))) return undefined
  const items = expense.items.filter(item => linksMaterial(item, file.id))
  const item = items.find(item => item.id === target.itemId) ?? items[0]
  if (!item) return undefined
  return {
    itemId: item.id, fileId: file.id, message: materialRecoveryMessage.value,
    busy: durableBusy.value, loading: props.refreshingDraft,
  }
})
const blockingUnlinkedDurableFiles = computed(() => unlinkedDurableFiles.value.filter((file) =>
  Boolean(durableSubmissionBlockReason(file)) && !visibleUnlinkedProofLabel(file),
))
const awaitingAssociationFiles = computed(() => unlinkedDurableFiles.value.filter(visibleUnlinkedProofLabel))
const optionalUnlinkedDurableFiles = computed(() => unlinkedDurableFiles.value.filter((file) =>
  !durableSubmissionBlockReason(file) && !visibleUnlinkedProofLabel(file),
))
const unlinkedMaterialGroups = computed(() => (props.submitted
  ? [{ key: 'submitted', blocking: false, files: unlinkedDurableFiles.value }]
  : [
      { key: 'pending', blocking: true, files: blockingUnlinkedDurableFiles.value },
      { key: 'association', blocking: true, files: awaitingAssociationFiles.value },
      { key: 'other', blocking: false, files: optionalUnlinkedDurableFiles.value },
    ]).filter((group) => group.files.length > 0))
const itinerarySuggestions = computed(() => !batchActive.value
  ? suggestItineraries(expense.items, durableFiles.value) : [])
const editorItineraryOptions = computed(() => {
  const item = expense.items.find((entry) => entry.id === editor.id)
  const suggestion = itinerarySuggestions.value.find((entry) => entry.sourceFileId === item?.sourceFileId)
  return itineraryOptions.value.map((file) => ({ file,
    recommended: suggestion?.itineraryFileId === file.id,
    ...itineraryOptionPresentation(file, expense.items, suggestion?.itineraryFileId === file.id ? suggestion : undefined),
  })).sort((a, b) => Number(b.recommended) - Number(a.recommended))
})
const editorItineraryFiles = computed(() => editorItineraryOptions.value.map(({ file }) => file))
const paymentProofOptions = computed(() => durableFiles.value.filter((file) => isActiveProof(file, 'payment_proof')))
const canAddOptionalPaymentProof = computed(() => !props.submitted && isDurableDraftEditable() && paymentProofOptions.value.length > 0)
const hotelBillOptions = computed(() => durableFiles.value.filter((file) => isActiveProof(file, 'hotel_bill')))
const waybillOptions = computed(() => durableFiles.value.filter((file) => isActiveProof(file, 'waybill')))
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
const receiptUploadHintId = useId()
const itineraryUploadHintId = useId()
const editorSaveButton = ref<ButtonInstance>()
const uploadFailureHint = '处理完失败文件后可继续上传。'
const uploadFailureTooltip = '请先重试或移除失败文件'
const editorItineraryUploads = computed(() => batchFiles.value.filter(entry =>
  entry.itineraryEditorRevision === editorRevision.value))
const failedItineraryUploads = computed(() => editorItineraryUploads.value.filter(showsUploadFailure))
const uploadingEditorItinerary = computed(() => batchActive.value && editorItineraryUploads.value.some(entry =>
  ['queued', 'uploading', 'uploaded', 'recognizing'].includes(entry.status)))
const proofPickerBatchEntries = computed(() => batchFiles.value.filter(entry =>
  entry.target && materialPicker.proof.isCurrentTarget(entry.target)))
const proofPickerDuplicateCount = computed(() => proofPickerBatchEntries.value.filter(isDuplicateUpload).length)
const proofPickerBatchRows = computed(() => proofPickerBatchEntries.value.filter(entry => !isDuplicateUpload(entry)))
const associationItinerary = computed(() => itineraryPickerOnly.value && editorVisible.value)
const associationVisible = computed({
  get: () => associationItinerary.value || proofPickerVisible.value,
  set: (value) => {
    if (value) return
    if (associationItinerary.value) editorVisible.value = false
    else proofPickerVisible.value = false
  },
})
let associationOpener: HTMLElement | null = null
watch(associationVisible, (visible) => {
  if (visible) {
    const opener = document.activeElement
    associationOpener = opener instanceof HTMLButtonElement ? opener : null
  }
}, { flush: 'sync' })
const materialDialogs = [
  ['association', associationVisible],
  ['expense-association', expenseAssociationVisible],
  ['expense', computed(() => editorVisible.value && !itineraryPickerOnly.value)],
  ['material', materialEditorVisible],
  ['preview', computed(() => preview.visible)],
] as const
type MaterialDialog = typeof materialDialogs[number][0]
const openedMaterialDialogs = new Set<MaterialDialog>()
let pendingMaterialNotice: { type: 'error' | 'warning'; message: string; draftId?: string } | undefined
for (const [dialog, visible] of materialDialogs) {
  watch(visible, (open) => {
    if (!open) return
    openedMaterialDialogs.add(dialog)
    closeShortNotice()
  })
}

function materialDialogOpen(): boolean {
  return openedMaterialDialogs.size > 0 || materialDialogs.some(([, visible]) => visible.value)
}

function notifyMaterialResult(type: 'error' | 'warning', message: string): void {
  if (materialDialogOpen()) pendingMaterialNotice = { type, message, draftId: drafts.currentDraft?.id }
  else shortNotice[type](message)
}

async function finishMaterialDialog(dialog: MaterialDialog): Promise<void> {
  openedMaterialDialogs.delete(dialog)
  if (!pendingMaterialNotice) return
  await nextTick()
  if (!pendingMaterialNotice || materialDialogOpen()) return
  const notice = pendingMaterialNotice
  pendingMaterialNotice = undefined
  if (notice.draftId === drafts.currentDraft?.id) shortNotice[notice.type](notice.message)
}

function restoreAssociationFocus(): void {
  if (associationVisible.value) return
  const opener = associationOpener
  associationOpener = null
  const focused = document.activeElement
  if (!opener?.isConnected || !opener.getClientRects().length
    || (focused !== document.body && !focused?.closest('.material-association-dialog'))) return
  const target = opener.matches(':disabled')
    ? opener.closest<HTMLElement>('[data-expense-material-id]')
      ?? opener.closest('.expense-mobile-card, tr')?.querySelector<HTMLElement>('[data-expense-focus-id]')
    : opener
  target?.focus({ preventScroll: true })
}
const associationKind = computed(() => associationItinerary.value ? 'itinerary' : proofPickerKind.value)
const associationSelection = computed({
  get: () => associationItinerary.value ? editor.itineraryFileIds : proofPickerSelection.value,
  set: (value) => {
    if (associationItinerary.value) {
      itineraryConfirmationError.value = ''
      chooseEditorItineraries(value)
    }
    else proofPickerSelection.value = value
  },
})
const associationConfirmDisabled = computed(() => Boolean(durableActionDisabledReason.value) || batchActive.value
  || (!associationSelection.value.length && !(associationItinerary.value ? itineraryPickerChanged.value : proofPickerChanged.value)))
const associationUploadReason = computed(() => {
  if (associationItinerary.value) return itineraryUploadReason.value
  return proofUploadDisabledReason.value || (associationSelection.value.length >= MAX_EXPENSE_MATERIALS_PER_KIND
    ? proofLimitMessage(associationKind.value) : '')
})


const editorItem = computed(() => expense.items.find(item => item.id === editor.id))
const editorSource = computed(() => durableFiles.value.find((file) =>
  file.id === expense.items.find((item) => item.id === editor.id)?.sourceFileId,
))
const editorEvidence = computed(() => receiptOcrResult(editorSource.value))
const editorSourceInvoice = computed(() => {
  const item = expense.items.find((entry) => entry.id === editor.id)
  return Boolean(item?.sourceFileId || item?.source === 'ocr')
})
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
const unresolvedDurableOcrFiles = computed(() => durableFiles.value.filter(
  (file) => (!batchActive.value || batchOriginalFileIds.has(file.id)) && isUnresolvedDurableOcrFile(file),
))
const durableBusy = computed(() => durableOperating.value || drafts.busy || drafts.processingFiles)
const previewActionReasonId = useId()
const previewActionReason = computed(() => !props.mobile && !props.submitted && drafts.downloadingPreview
  ? { text: 'Excel 预览生成中', id: previewActionReasonId }
  : undefined)
const receiptOperationStatus = computed(() => {
  if (activeRecognitionStatus.value) return activeRecognitionStatus.value.title
  if (uploadOperationActive.value) return `正在上传本批 ${batchFiles.value.length} 个文件`
  return previewActionReason.value?.text || (durableBusy.value ? '请等待当前文件操作完成' : '')
})
const receiptOperationStatusId = useId()
const sharedMaterialActionReason = computed(() => retryingRecognition.value && activeRecognitionStatus.value
  ? { id: receiptOperationStatusId, text: activeRecognitionStatus.value.title }
  : previewActionReason.value)
const durableMutationDisabledReason = computed(() => {
  const current = drafts.currentDraft
  if (!current) return '正在准备报销表单'
  if (current.status === 'LOCKED') return '当前报销已进入提交处理，不能再修改附件'
  if (current.status === 'EXPIRED') return '当前报销已过期，不能再修改附件'
  if (props.readonly) return '当前操作进行中，费用明细和附件暂不可修改'
  if (current.status === 'DRAFT' || current.status === 'REVIEW_READY') return ''
  return '当前报销不能再修改附件'
})
const durableActionDisabledReason = computed(() => durableMutationDisabledReason.value
  || (durableBusy.value ? receiptOperationStatus.value : ''))
const clearFilesWaitingReason = computed(() => {
  if (drafts.pendingUploads.length) return '还有材料在上传，完成后可清空'
  return drafts.runningOcrFiles.length ? '还有材料在识别，完成后可清空' : ''
})
const clearFilesDisabledReason = computed(() => durableActionDisabledReason.value || clearFilesWaitingReason.value)
const headerActionHelpId = useId()
const inlineCategoryDisabled = computed(() => !isDurableDraftEditable()
  || durableBusy.value || batchActive.value || hasOpenMaterialEditor.value
  || categoryOptionsLoading.value || Boolean(categoryOptionsError.value)
  || !expenseCategoryOptions.value.length)

function changeItemCategory(itemId: string, value: unknown): void {
  if (inlineCategoryDisabled.value || typeof value !== 'string') return
  try {
    if (expense.changeItemCategory(itemId, value)) void expense.refreshCalculations()
  } catch (error) {
    shortNotice.error(error instanceof Error ? error.message : `${expenseCategoryLabel.value}修改失败`)
  }
}
const canAddExpenseItem = computed(
  () =>
    !props.readonly
    && !batchActive.value
    && !drafts.processingFiles
    && expense.items.length < expense.maxExpenseItems
    && expenseCategoryOptions.value.length > 0
    && !categoryOptionsError.value,
)
const receiptUploadConstraintReason = computed(() => {
  if (durableMutationDisabledReason.value) return durableMutationDisabledReason.value
  if (durableFiles.value.length >= expense.receiptUploadLimits.maxFiles) {
    return `本次报销已达到 ${expense.receiptUploadLimits.maxFiles} 个附件上限`
  }
  return ''
})
const receiptUploadDisabledReason = computed(() => receiptUploadConstraintReason.value || receiptOperationStatus.value)
const proofUploadDisabledReason = computed(() => durableActionDisabledReason.value || receiptUploadDisabledReason.value)
const manualReceiptUploadReason = computed(() => hasFailedManualReceiptUploads.value ? uploadFailureHint
  : proofUploadDisabledReason.value || (editor.receiptAttachmentFileIds.length >= MAX_EXPENSE_MATERIALS_PER_KIND
    ? manualReceiptLimitMessage : ''))
const itineraryUploadReason = computed(() => failedItineraryUploads.value.length ? uploadFailureHint
  : proofUploadDisabledReason.value || (editor.itineraryFileIds.length >= MAX_EXPENSE_MATERIALS_PER_KIND
    ? `${proofLimitMessage('itinerary')}，取消勾选后可改选。` : ''))
const fileDragDepth = ref(0)
const supportsFileDrop = computed(() => !props.mobile && !props.submitted)
const showFileDrop = computed(() => supportsFileDrop.value && !receiptUploadDisabledReason.value)
const fileDragActive = computed(() => showFileDrop.value && fileDragDepth.value > 0)
watch(showFileDrop, visible => { if (!visible) fileDragDepth.value = 0 })

function isReceiptFileDrag(event: DragEvent): boolean {
  return supportsFileDrop.value && Boolean(event.dataTransfer?.types.includes('Files'))
}
function onReceiptDragEnter(event: DragEvent): void {
  if (!isReceiptFileDrag(event)) return
  event.preventDefault()
  if (showFileDrop.value) fileDragDepth.value += 1
}
function onReceiptDragOver(event: DragEvent): void {
  if (!isReceiptFileDrag(event) || !event.dataTransfer) return
  event.preventDefault()
  event.dataTransfer.dropEffect = showFileDrop.value ? 'copy' : 'none'
}
function onReceiptDragLeave(): void {
  fileDragDepth.value = Math.max(0, fileDragDepth.value - 1)
}
async function onReceiptDrop(event: DragEvent): Promise<void> {
  fileDragDepth.value = 0
  if (!isReceiptFileDrag(event) || !event.dataTransfer) return
  event.preventDefault()
  if (!showFileDrop.value) return
  await processDurableFiles([...event.dataTransfer.files], 'ATTACHMENT_ONLY', 'other', true)
}
const expenseItemLimitReason = computed(() => expense.items.length >= expense.maxExpenseItems
  ? `费用明细已达到 ${expense.maxExpenseItems} 条上限` : '')
const newItemDisabledReason = computed(() => {
  if (durableMutationDisabledReason.value) return durableMutationDisabledReason.value
  if (props.readonly) return '当前操作进行中，费用明细暂不可修改'
  if (batchActive.value) return '请等待本批文件处理完成'
  if (expenseItemLimitReason.value) return expenseItemLimitReason.value
  if (categoryOptionsLoading.value) return `${expenseCategoryLabel.value}正在加载`
  if (categoryOptionsError.value) return categoryOptionsError.value
  if (!expenseCategoryOptions.value.length) return `暂无可手工选择的${expenseCategoryLabel.value}`
  return ''
})
const headerActionHelp = computed(() => {
  const current = drafts.currentDraft
  if (current?.status === 'LOCKED') return '当前报销已进入提交处理，不能再修改附件'
  if (current?.status === 'EXPIRED') return '当前报销已过期，不能再修改附件'
  if (clearFilesWaitingReason.value) return clearFilesWaitingReason.value
  if (durableFiles.value.length >= expense.receiptUploadLimits.maxFiles) {
    return `本次报销已达到 ${expense.receiptUploadLimits.maxFiles} 个附件上限`
  }
  return expenseItemLimitReason.value
})

interface DurableOperationScope {
  draftId: string
  generation: number
}

onBeforeUnmount(() => {
  closeEditorUploadRejection()
  pendingMaterialNotice = undefined
  if (batchPipelineId !== null) drafts.cancelFilePipeline(batchPipelineId)
  durableUnmounted = true
  durableOperationGeneration += 1
  activeDurableOperation = null
  retryingRecognition.value = null
  if (batchScope?.generation === durableOperationGeneration - 1) drafts.processingFiles = false
  if (durableOcrPollTimer !== null) window.clearTimeout(durableOcrPollTimer)
})

function scheduleDurableOcrPoll(): void {
  if (durableOcrPollTimer !== null) window.clearTimeout(durableOcrPollTimer)
  durableOcrPollTimer = null
  if (durableUnmounted || !shouldPollDurableOcr.value) return
  durableOcrPollTimer = window.setTimeout(async () => {
    durableOcrPollTimer = null
    if (!shouldPollDurableOcr.value || durableUnmounted) return
    try {
      if (await drafts.refreshCurrentFiles() === 'revision-changed' && !durableUnmounted) {
        emit('material-revision-changed')
      }
    } catch {
      // A later poll retries transient status-read failures without blocking edits.
    } finally {
      scheduleDurableOcrPoll()
    }
  }, 2500)
}

watch(shouldPollDurableOcr, scheduleDurableOcrPoll, { immediate: true })

watch([() => drafts.runningOcrFiles, () => drafts.currentDraft?.id], ([files, draftId]) => {
  if (!draftId) return
  for (const file of files) {
    if (pendingRecognitions.has(file.id)) continue
    pendingRecognitions.set(file.id, {
      draftId, fileReadVersion: drafts.fileReadVersion, evidence: fileRecognitionEvidence(file),
      manualState: manualMaterialState(file), observedRunning: true,
    })
  }
}, { immediate: true, flush: 'post' })

watch([() => drafts.fileReadVersion, durableBusy, isDurableDraftEditable, () => drafts.revisionConflict], () => {
  if (!durableBusy.value) settlePendingRecognitions()
}, { flush: 'post' })

watch(
  [() => drafts.currentDraft?.id, () => drafts.currentDraft?.status, () => props.readonly],
  ([draftId], [previousDraftId]) => {
    const sameEditableDraft = draftId === previousDraftId
      && ['DRAFT', 'REVIEW_READY'].includes(drafts.currentDraft?.status ?? '')
      && !drafts.currentDraft?.workspaceRetired && !drafts.currentDraft?.recoveryPending
    const sameDraftConflict = sameEditableDraft && drafts.revisionConflict
    // A fresh DRAFT/REVIEW_READY may arrive before the save reports its conflict.
    if (sameDraftConflict && props.readonly && materialEditorVisible.value) {
      materialEditorError.value = '本次修改尚未保存，请保留需要的信息，关闭后核对最新报销内容'
    } else if (!(sameEditableDraft && materialEditorSaving.value && !props.readonly)) {
      materialEditorVisible.value = false
      materialEditorFile.value = null
    }
    expenseAssociationVisible.value = false
    if (draftId !== previousDraftId) {
      pendingRecognitions.clear()
      batchFiles.value = []
      batchPhase.value = null
      for (const fileId of Object.keys(durableErrors)) delete durableErrors[fileId]
      fileRecovery.value = undefined
    }
    if (batchScope && batchPipelineId !== null && (drafts.currentDraft?.id !== batchScope.draftId
      || !isDurableDraftEditable())) {
      drafts.cancelFilePipeline(batchPipelineId)
      batchPipelineId = null
    }
    if (batchScope && drafts.currentDraft?.id !== batchScope.draftId) {
      batchScope = null
      drafts.processingFiles = false
    }
    const active = activeDurableOperation
    if (
      !active
      || (
        drafts.currentDraft?.id === active.draftId
        && isDurableDraftEditable()
      )
    ) return
    durableOperationGeneration += 1
    activeDurableOperation = null
    retryingRecognition.value = null
    durableOperating.value = false
    materialEditorSaving.value = false
    batchFiles.value = sameDraftConflict ? batchFiles.value.filter(entry =>
      needsLocalUploadAction(entry) || (!entry.uploaded && entry.source)) : []
    for (const entry of batchFiles.value) {
      if (needsLocalUploadAction(entry)) continue
      entry.status = 'failed'
      entry.error = '材料上传已中断，请核对最新报销内容后重试'
    }
    batchPhase.value = batchFiles.value.length ? 'done' : null
    batchScope = null
    retryingBatchFile.value = undefined
    drafts.processingFiles = false
  },
  { flush: 'sync' },
)

const itineraryEvidenceSignature = computed(() => JSON.stringify([
  drafts.currentDraft?.id,
  drafts.files.map((file) => [file.id, file.role, file.attachmentKind, file.status,
    file.ocrResult, file.materialClassification?.manualAssociation]),
  expense.items.map((item) => [
    item.sourceFileId ?? item.id, item.transportType, item.amount, item.date, item.description, item.itineraryAutoMatchDisabled,
  ]),
]))
let processedItineraryEvidenceSignature: string | null = null
watch([
  itineraryEvidenceSignature,
  () => [durableOperating.value, drafts.pendingMutations, drafts.loadingCurrentDraft, props.readonly, drafts.currentDraft?.status],
], ([signature]) => {
  if (!isDurableDraftEditable() || durableOperating.value
    || drafts.pendingMutations || drafts.loadingCurrentDraft) return
  // A save/re-render is not new evidence: keep an employee's cleared link empty.
  // Do not mark busy evidence processed, so the completed batch still matches.
  if (signature === processedItineraryEvidenceSignature) return
  processedItineraryEvidenceSignature = signature
  expense.reconcileDraftProofs(drafts.files)
  expense.matchDraftItineraries(drafts.files)
}, { immediate: true, flush: 'post' })

function beginDurableOperation(): DurableOperationScope | null {
  const current = drafts.currentDraft
  if (durableUnmounted || !current || !isDurableDraftEditable()) return null
  const scope = {
    draftId: current.id,
    generation: ++durableOperationGeneration,
  }
  activeDurableOperation = scope
  return scope
}

function acceptsDurableOperation(scope: DurableOperationScope): boolean {
  return !durableUnmounted
    && scope.generation === durableOperationGeneration
    && drafts.currentDraft?.id === scope.draftId
    && isDurableDraftEditable()
}

function isDurableDraftEditable(): boolean {
  return !props.readonly && (
    drafts.currentDraft?.status === 'DRAFT'
    || drafts.currentDraft?.status === 'REVIEW_READY'
  )
}

function finishDurableOperation(scope: DurableOperationScope): void {
  if (scope.generation !== durableOperationGeneration) return
  if (retryingRecognition.value?.generation === scope.generation) retryingRecognition.value = null
  activeDurableOperation = null
  durableOperating.value = false
  materialEditorSaving.value = false
}

function openNewItem(): void {
  if (props.readonly || batchActive.value) return
  const firstCategory = expenseCategoryOptions.value[0]
  if (!firstCategory) {
    shortNotice.error(categoryOptionsError.value || `${expenseCategoryLabel.value}尚未加载，请稍后重试`)
    return
  }
  itineraryPickerOnly.value = false
  Object.assign(editor, {
    id: '',
    category: expense.generalMode ? '' : firstCategory.categoryId,
    subjectValue: '',
    welfareType: 'other',
    waybillFileIds: [],
    date: '',
    description: '',
    amount: '',
    receiptCount: 1,
    transportType: 'other',
    itineraryFileIds: [],
    itineraryAutoMatchDisabled: false,
    paymentProofFileIds: [],
    hotelBillFileIds: [],
    receiptAttachmentFileIds: [],
  })
  editorRevision.value += 1
  materialPicker.itinerary.reset()
  editorVisible.value = true
}

function openEditItem(item: ExpenseItem, itineraryOnly = false): void {
  if (props.readonly || batchActive.value) return
  itineraryPickerOnly.value = itineraryOnly
  Object.assign(editor, {
    id: item.id,
    category: expense.generalMode ? '' : item.category,
    subjectValue: item.subjectValue ?? '',
    welfareType: item.welfareType ?? 'other',
    waybillFileIds: [...(item.waybillFileIds ?? [])],
    date: item.date ?? '',
    description: item.description,
    amount: item.amount,
    receiptCount: item.sourceFileId || item.source === 'ocr' ? 1 : item.receiptCount,
    transportType: item.transportType ?? (item.requiresItinerary ? 'ride_hailing' : 'other'),
    itineraryFileIds: [...(item.itineraryFileIds ?? [])],
    itineraryAutoMatchDisabled: item.itineraryAutoMatchDisabled ?? false,
    paymentProofFileIds: [...(item.paymentProofFileIds ?? [])],
    hotelBillFileIds: [...(item.hotelBillFileIds ?? [])],
    receiptAttachmentFileIds: [...(item.receiptAttachmentFileIds ?? [])],
  })
  editorRevision.value += 1
  materialPicker.itinerary.reset()
  editorVisible.value = true
}

function availableSource(item: ExpenseItem): ReimbursementDraftFile | undefined {
  const file = durableFileByItemId(item.id)
  return file?.status === 'ACTIVE' ? file : undefined
}

function openExpenseReview(item: ExpenseItem): void {
  if (props.readonly || batchActive.value) return
  const file = availableSource(item)
  reviewingSource.value = Boolean(file)
  openEditItem(item)
  if (file) void sourcePreview.open(file)
}

function openItineraryPicker(item: ExpenseItem): void {
  if (durableActionDisabledReason.value) return
  // Unconfirmed suggestions still need a transport type selected in the full editor.
  const rideHailing = item.category === 'local_transport'
    && (item.transportType === 'ride_hailing' || (!item.transportType && item.requiresItinerary))
  openEditItem(item, rideHailing)
}

function durableStatusLabel(file: ReimbursementDraftFile): string {
  if (showRetryInMaterialTag(file)) return '重新识别中'
  file = recognitionDisplayFile(file)
  if (file.status === 'RESERVED') return '等待上传'
  if (file.status === 'WRITING') return '上传中'
  if (file.status === 'FAILED') return '上传失败'
  if (file.status === 'DELETING') return '删除中'
  if (file.status === 'PURGED') return props.submitted ? '' : '已删除'
  if (file.ocrStale) return '识别已中断'
  if (file.ocrStatus === 'RUNNING') return '识别中'
  if (file.ocrStatus === 'FAILED' || (file.ocrStatus === 'NOT_REQUESTED' && durableErrors[file.id])) return '识别失败'
  if (requiresSinglePageInvoice(file)) return '需拆分'
  if (needsMaterialConfirmation(file)) return file.materialClassification?.status === 'pending' ? '等待分类识别' : '待确认用途'
  if (!props.submitted && unlinkedProofLabel(file, expense.items)) return '待关联'
  if (file.ocrStatus === 'COMPLETE') return '识别完成'
  if (file.role === 'ATTACHMENT_ONLY' && file.attachmentKind !== 'itinerary') return ''
  return '等待识别'
}

function durableStatusType(
  file: ReimbursementDraftFile,
): 'primary' | 'success' | 'warning' | 'danger' | 'info' {
  if (showRetryInMaterialTag(file)) return 'primary'
  file = recognitionDisplayFile(file)
  if (file.status === 'WRITING' || file.status === 'DELETING') return 'primary'
  if (file.status === 'FAILED' || file.ocrStale) return 'danger'
  if (file.status === 'PURGED') return 'info'
  if (file.status === 'RESERVED') return 'warning'
  if (file.ocrStatus === 'RUNNING') return 'primary'
  if (file.ocrStatus === 'FAILED' || (file.ocrStatus === 'NOT_REQUESTED' && durableErrors[file.id])) return 'danger'
  if (needsMaterialConfirmation(file)) return 'warning'
  if (!props.submitted && unlinkedProofLabel(file, expense.items)) return 'warning'
  if (file.ocrStatus === 'COMPLETE' || (file.role === 'ATTACHMENT_ONLY' && file.attachmentKind !== 'itinerary')) return 'success'
  return 'warning'
}

function isRetryingDurableRecognition(file: ReimbursementDraftFile | undefined): boolean {
  return Boolean(file && (retryingRecognition.value?.fileId === file.id || activeRecognitionRetry(file.id)))
}

function showRetryInMaterialTag(file: ReimbursementDraftFile): boolean {
  return isRetryingDurableRecognition(file) && !visibleUnlinkedProofLabel(file)
}

function activeRecognitionRetry(fileId: string): PendingRecognition['retry'] {
  const attempt = pendingRecognitions.get(fileId)
  if (attempt?.observedRunning || retryingRecognition.value?.fileId === fileId) return attempt?.retry
}

function recognitionDisplayFile(file: ReimbursementDraftFile): ReimbursementDraftFile {
  return activeRecognitionRetry(file.id)?.file ?? file
}

function visibleUnlinkedProofLabel(file: ReimbursementDraftFile): string {
  return unlinkedProofLabel(recognitionDisplayFile(file), expense.items)
}

function isDurableRecognitionRunning(file: ReimbursementDraftFile | undefined): boolean {
  return Boolean(file && (isRetryingDurableRecognition(file)
    || (file.status === 'ACTIVE' && file.ocrStatus === 'RUNNING' && file.ocrStale !== true)))
}

function materialEditDisabledReason(file: ReimbursementDraftFile): string {
  if (isRetryingDurableRecognition(file) && activeRecognitionStatus.value) return activeRecognitionStatus.value.title
  if (isDurableRecognitionRunning(file)) return '材料识别中，完成后可编辑'
  if (file.status !== 'ACTIVE') return '当前材料暂不可编辑'
  return durableActionDisabledReason.value
}

function materialDeleteDisabledReason(file: ReimbursementDraftFile): string {
  if (durableActionDisabledReason.value) return durableActionDisabledReason.value
  if (isDurableRecognitionRunning(file)) return '材料识别中，完成后可删除'
  if (!['ACTIVE', 'DELETING'].includes(file.status)) return '当前材料暂不可删除'
  return ''
}

function durableFileByItemId(itemId: string): ReimbursementDraftFile | undefined {
  const sourceFileId = expense.items.find((item) => item.id === itemId)?.sourceFileId
  return sourceFileId
    ? durableFiles.value.find((file) => file.id === sourceFileId)
    : undefined
}

function itemDeleteDisabledReason(itemId: string): string {
  const file = durableFileByItemId(itemId)
  return file ? materialDeleteDisabledReason(file) : ''
}

function itemSourceMaterial(itemId: string) {
  const file = durableFileByItemId(itemId)
  return file && { file, error: durableFileError(file), retryable: canRetryDurableRecognition(file) }
}

function itemRecognitionState(itemId: string) {
  const file = durableFileByItemId(itemId)
  return {
    retryable: canRetryDurableRecognition(file),
    retrying: isRetryingDurableRecognition(file),
  }
}

function itemRecognitionStatus(item: ExpenseItem): string | null {
  const file = durableFileByItemId(item.id)
  if (!isDurableRecognitionRunning(file)) return null
  return isRetryingDurableRecognition(file) ? '重新识别中' : '识别中'
}

function isPurgedFile(file: ReimbursementDraftFile | undefined): boolean {
  return file?.status === 'PURGED'
}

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

function openSourceMaterialEditor(itemId: string): void {
  const file = durableFileByItemId(itemId)
  if (file) openMaterialEditor(file, itemId)
}

function unlinkEditedMaterial(): void {
  const link = materialEditorLink.value
  if (!link || durableActionDisabledReason.value) return
  const { item, file } = link
  const kind = file.attachmentKind ?? 'other'
  const field = expenseProofFields[kind]
  item[field] = item[field]?.filter(id => id !== file.id)
  if (kind === 'itinerary') item.itineraryAutoMatchDisabled = true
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
    delete durableErrors[file.id]
    const batchEntry = batchFiles.value.find(entry => entry.uploaded?.id === file.id)
    if (!shouldRecognize && change.role !== undefined && !needsMaterialConfirmation(result.file)) {
      pendingRecognitions.delete(file.id)
      const needsOcr = materialUploadNeedsOcr({ ...result.file, autoClassify: false })
      if (batchEntry && (!needsOcr || batchResultNeedsAttention(batchEntry) || batchEntry.status === 'recognizing')) {
        finishRecognitionWithoutResult(batchEntry)
      }
    }
    expense.reconcileDraftProofs(drafts.files)
    if (convertsExpenseSource) {
      // The file has left the receipt-source set. Unlike dismissing a receipt,
      // this must clear its disposition as well as the old expense association.
      expense.removeDraftFileAssociation(file.id)
    }
    if (shouldRecognize) {
      markBatchRecognizing(batchEntry)
      const recognized = await recognizeDurableFile(result.file, scope).catch((error: unknown) => {
        if (acceptsDurableOperation(scope)) {
          const message = readableOperationError(error, '自动识别未完成，请在材料列表中重试')
          recordFileFailure(file.id, message, { itemId: materialEditorItemId.value, batchEntry })
        }
        return null
      })
      if (!acceptsDurableOperation(scope)) return
      const completed = recognized && applyRecognitionStatus(batchEntry, recognized)
      if (kind === 'expense' && recognized && completed) {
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
  } finally { finishDurableOperation(scope) }
}

function durableFileError(file: ReimbursementDraftFile | undefined): string {
  if (!file) return ''
  const error = activeRecognitionRetry(file.id)?.reason ?? durableErrors[file.id]
    ?? (file.ocrStale
      ? interruptedRecognitionMessage(file)
      : storedRecognitionError(file)
        ?? (isItineraryOcrResult(file.ocrResult) && file.ocrResult.warnings.includes('ITINERARY_AMOUNT_NEEDS_REVIEW')
          ? '历史识别金额待核对，重新识别后可自动匹配' : ''))
  return userFacingRecognitionMessage(visibleFileError(error))
}

function materialPurposeGuidance(file: ReimbursementDraftFile): string {
  const classification = recognitionDisplayFile(file).materialClassification
  if (classification?.status !== 'needs_confirmation' || durableFileError(file)) return ''
  return userFacingRecognitionMessage(classification.reason) || '请确认材料用途。'
}

function visibleFileError(error?: string): string {
  if (!error || error === visibleMutationError.value) return ''
  return error.replace(/；最新状态同步失败，请手动重新加载$/u, '')
}

function interruptedRecognitionMessage(file: ReimbursementDraftFile): string {
  return withRequestId('材料识别因服务中断未完成，请重新识别或修改用途', file.ocrInterruptedRequestId)
}

function storedRecognitionError(file: ReimbursementDraftFile): string | undefined {
  const failure = file.ocrResult?.error ?? file.materialClassification?.error
  return failure ? withRequestId(failure.message, failure.requestId) : undefined
}

function userFacingRecognitionMessage(message: string | null | undefined): string {
  const { reason, requestId } = splitRequestError(message ?? '')
  const readableReason = reason
    .replace(/本地\s*OCR/gi, '自动识别')
    .replace(/OCR/gi, '自动识别')
    .replace(/本地识别/g, '自动识别')
    .replace(/自动识别\s*(?:模型未配置|尚未配置)/g, '自动识别暂不可用')
  return withRequestId(readableReason, requestId)
}

function hasUsableCompletedRecognition(file: ReimbursementDraftFile): boolean {
  if (file.ocrStatus !== 'COMPLETE' || file.ocrStale) return false
  const result = file.ocrResult
  const hotel = file.hotelBillDetails
  const waybill = file.waybillDetails
  if (file.attachmentKind === 'hotel_bill') return Boolean(hotel?.guest || hotel?.checkIn || hotel?.checkOut || hotel?.total)
  if (file.attachmentKind === 'waybill') return Boolean(waybill?.shipments?.length || waybill?.invoiceDate || waybill?.invoiceNumber || waybill?.total)
  return result?.status === 'recognized' && (!isItineraryOcrResult(result)
    || (isCurrentItineraryOcrResult(result) && result.complete))
}

function canRetryDurableRecognition(file: ReimbursementDraftFile | undefined): boolean {
  if (!file || file.status !== 'ACTIVE' || requiresSinglePageInvoice(file)) return false
  if (needsMaterialConfirmation(file) && file.ocrStatus === 'COMPLETE' && !file.ocrStale
    && file.materialClassification?.reasonCode !== 'incomplete_read' && !durableFileError(file)) return false
  return Boolean((file.role === 'EXPENSE_SOURCE' || isActiveProof(file, 'itinerary')
      || isActiveProof(file, 'hotel_bill') || isActiveProof(file, 'waybill') || needsMaterialConfirmation(file))
    && (file.ocrStatus !== 'RUNNING' || file.ocrStale === true)
    && !hasUsableCompletedRecognition(file))
}

function linkedProofRecognition(file: ReimbursementDraftFile) {
  const retrying = isRetryingDurableRecognition(file)
  if (!retrying && !canRetryDurableRecognition(file)) return undefined
  return {
    retrying,
    error: durableFileError(file)
      || (file.ocrStatus === 'FAILED' ? '材料识别未完成，请重新识别' : ''),
  }
}

function canAdoptDurableRecognition(file: ReimbursementDraftFile): boolean {
  return file.status === 'ACTIVE'
    && file.role === 'EXPENSE_SOURCE'
    && ['COMPLETE', 'FAILED'].includes(file.ocrStatus)
    && file.ocrResult !== null
    && !expense.items.some((item) => item.sourceFileId === file.id)
}

function isUnresolvedDurableOcrFile(file: ReimbursementDraftFile): boolean {
  return isUnresolvedExpenseSourceFile(file, expense.items, expense.dismissedOcrFileIds)
}

function publishRecognizedExpense(file: ReimbursementDraftFile, incompleteMessage = '识别结果不完整，请重试或手工添加费用明细'): boolean {
  if (expense.upsertDraftOcrItem(file)) return true
  if (!expenseItemLimitReason.value) durableErrors[file.id] = incompleteMessage
  return false
}

function hasUnrecognizedReceiptFailure(file: ReimbursementDraftFile | null): boolean {
  return file !== null && file.ocrStatus === 'FAILED' && !file.ocrStale
    && !needsMaterialConfirmation(file) && isUnresolvedDurableOcrFile(file)
}

function durableSubmissionBlockReason(file: ReimbursementDraftFile): string {
  return materialSubmissionBlockReason(file, expense.items, expense.dismissedOcrFileIds, durableFiles.value)
}

function materialBlockingDetail(file: ReimbursementDraftFile): string {
  file = recognitionDisplayFile(file)
  if (props.submitted || needsMaterialConfirmation(file)) return ''
  if (isUnresolvedDurableOcrFile(file) && expenseItemLimitReason.value) {
    return `${expenseItemLimitReason.value}，请先移除一笔费用，或将此文件保留为材料。`
  }
  if (hasUnrecognizedReceiptFailure(file)) return '识别失败，未计入费用。'
  if (isUnresolvedDurableOcrFile(file) || (file.attachmentKind === 'waybill' && unlinkedProofLabel(file, expense.items))) {
    return durableSubmissionBlockReason(file)
  }
  return ''
}

function proofAssociationCandidates(file: ReimbursementDraftFile): ExpenseItem[] {
  const kind = file.attachmentKind
  if (!kind || !unlinkedProofLabel(file, expense.items)) return []
  const field = expenseProofFields[kind]
  return expense.sortedItems.filter(item => (item[field]?.length ?? 0) < MAX_EXPENSE_MATERIALS_PER_KIND
    && (kind !== 'itinerary' || item.transportType === 'ride_hailing')
    && (kind !== 'hotel_bill' || item.category === 'lodging')
    && (kind !== 'waybill' || hasCourierInvoice(item, durableFiles.value)))
}

function associateUnlinkedProof(file: ReimbursementDraftFile, itemId: unknown): boolean {
  if (durableActionDisabledReason.value || !isDurableDraftEditable() || typeof itemId !== 'string') return false
  const current = durableFiles.value.find(entry => entry.id === file.id)
  if (!current?.attachmentKind) return false
  const item = proofAssociationCandidates(current).find(entry => entry.id === itemId)
  if (!item) return false
  const field = expenseProofFields[current.attachmentKind]
  item[field] = [...(item[field] ?? []), current.id]
  if (current.attachmentKind === 'itinerary') item.itineraryAutoMatchDisabled = true
  return true
}

const expenseAssociationOptions = computed(() => {
  const file = durableFiles.value.find(entry => entry.id === expenseAssociationFile.value?.id)
  return file ? proofAssociationCandidates(file).map(item => ({
    id: item.id, description: item.description, category: expenseCategoryName(item),
    date: item.displayDate, amount: item.amount,
  })) : []
})

function openExpenseAssociation(file: ReimbursementDraftFile, event: MouseEvent): void {
  if (durableActionDisabledReason.value || !proofAssociationCandidates(file).length) return
  expenseAssociationOpener = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  expenseAssociationList = expenseAssociationOpener?.closest<HTMLElement>('.receipt-list') ?? undefined
  expenseAssociationFile.value = file
  expenseAssociationVisible.value = true
}

function chooseExpenseAssociation(itemId: string): void {
  if (expenseAssociationFile.value && associateUnlinkedProof(expenseAssociationFile.value, itemId)) {
    expenseAssociationVisible.value = false
  }
}

function restoreExpenseAssociationFocus(): void {
  if (expenseAssociationVisible.value) return
  const opener = expenseAssociationOpener
  const list = expenseAssociationList?.isConnected ? expenseAssociationList : undefined
  expenseAssociationOpener = undefined
  expenseAssociationList = undefined
  expenseAssociationFile.value = undefined
  const active = document.activeElement
  if (active && active !== document.body && active !== opener && !active.closest('.expense-association-dialog')) return
  const heading = expenseItemsHeading.value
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

function hasDurableFileFailure(file: ReimbursementDraftFile): boolean {
  return file.status === 'FAILED'
    || file.ocrStatus === 'FAILED'
    || file.ocrStale === true
    || Boolean(durableFileError(file))
}

function mobileItemAttentionLabel(item: ExpenseItem): string {
  const source = durableFileByItemId(item.id)
  const hints = reviewHintsById.value.get(item.id) ?? []
  if (!item.date || !item.displayDate.trim() || !item.description.trim()
    || (expense.generalMode && !item.subjectValue)
    || moneyToCents(item.amount) === null
    || hints.some(hint => ['MISSING_DATE', 'MISSING_AMOUNT', 'MISSING_DESCRIPTION'].includes(hint.code))
    || missingExpenseMaterials(item, durableFiles.value, { allowPurged: props.submitted }).length
    || (source && !props.submitted && durableSubmissionBlockReason(source))) return '待处理'
  return moneyToCents(item.amount) === 0 || hints.length || durableFileError(source) ? '请留意' : ''
}

function meaningfulMobileDescription(item: ExpenseItem): string {
  return item.description.trim()
}

function chooseReceiptFiles(): void {
  if (props.readonly) return
  durableExpenseInput.value?.click()
}

function preselectUploadedItineraries(revision: number | undefined, files: ReimbursementDraftFile[]): void {
  const slots = itineraryAssociationSlots(revision)
  if (!slots) return
  const current = editor.itineraryFileIds
  const additions = [...new Set(files.filter(file => isActiveProof(file, 'itinerary')).map(file => file.id))]
    .filter(id => !current.includes(id)).slice(0, slots)
  if (additions.length) chooseEditorItineraries([...current, ...additions])
}

function itineraryAssociationSlots(revision: number | undefined): number | undefined {
  if (!editorVisible.value || !editorShowsItinerary.value || revision !== editorRevision.value) return undefined
  return Math.max(0, MAX_EXPENSE_MATERIALS_PER_KIND - editor.itineraryFileIds.length)
}

function chooseItineraryFiles(): void {
  if (itineraryUploadReason.value || editor.transportType !== 'ride_hailing') return
  materialPicker.itinerary.armUpload()
  durableItineraryInput.value?.click()
}

async function onItinerarySelection(event: Event): Promise<void> {
  const target = materialPicker.itinerary.consumeUpload()
  const input = event.target as HTMLInputElement
  const selected = [...(input.files ?? [])]
  input.value = ''
  if (!target || (target.revision !== null && itineraryAssociationSlots(target.revision) === undefined)) return
  await processDurableFiles(selected, 'ATTACHMENT_ONLY', 'itinerary', false, {
    manualItineraryAssociation: target.revision !== null,
    itineraryEditorRevision: target.revision ?? undefined,
  })
  if (target.fromPicker) materialPicker.itinerary.finishUpload(target.revision, batchFiles.value
    .find(file => file.itineraryEditorRevision === target.revision && file.status === 'failed' && file.uploaded)?.error ?? '')
}

function acceptsManualReceiptTarget(target: ManualReceiptTarget): boolean {
  return !durableUnmounted && editorVisible.value && !editorSourceInvoice.value
    && target.editorRevision === editorRevision.value
    && target.draftId === drafts.currentDraft?.id
    && isDurableDraftEditable()
}

function chooseManualReceiptFiles(): void {
  if (!drafts.currentDraft || manualReceiptUploadReason.value) return
  manualReceiptTarget.value = { draftId: drafts.currentDraft.id,
    editorRevision: editorRevision.value }
  manualReceiptInput.value?.click()
}

async function onManualReceiptSelection(event: Event): Promise<void> {
  const target = manualReceiptTarget.value
  manualReceiptTarget.value = null
  if (!target || !acceptsManualReceiptTarget(target)) {
    (event.target as HTMLInputElement).value = ''
    return
  }
  if (((event.target as HTMLInputElement).files?.length ?? 0) + editor.receiptAttachmentFileIds.length > MAX_EXPENSE_MATERIALS_PER_KIND) {
    (event.target as HTMLInputElement).value = ''
    shortNotice.warning(manualReceiptLimitMessage)
    return
  }
  try {
    await onDurableSelection(event, 'ATTACHMENT_ONLY', 'other', false, { manualReceiptTarget: target })
  } catch (error) {
    shortNotice.error(readableOperationError(error, '文件上传失败，请重试'))
  }
}

function attachManualReceiptFiles(target: ManualReceiptTarget, files: ReimbursementDraftFile[]): void {
  if (!acceptsManualReceiptTarget(target)) return
  const current = editor.receiptAttachmentFileIds
  const available = Math.max(0, MAX_EXPENSE_MATERIALS_PER_KIND - current.length)
  const added = [...new Set(files.filter(file => isActiveProof(file, 'other')).map(file => file.id))]
    .filter(id => !current.includes(id)).slice(0, available)
  if (added.length) editor.receiptAttachmentFileIds = [...current, ...added]
}

function chooseProofFiles(): void {
  if (receiptUploadDisabledReason.value || !materialPicker.proof.armUpload()) return
  if (proofPickerKind.value === 'hotel_bill') durableHotelBillInput.value?.click()
  else if (proofPickerKind.value === 'waybill') durableWaybillInput.value?.click()
  else durablePaymentProofInput.value?.click()
}

async function onProofSelection(event: Event, kind: ProofKind): Promise<void> {
  const target = materialPicker.proof.consumeUpload(kind)
  if (!target) {
    (event.target as HTMLInputElement).value = ''
    return
  }
  await onDurableSelection(event, 'ATTACHMENT_ONLY', kind, false, { target })
}

function suggestionFor(item: ExpenseItem) {
  return itinerarySuggestions.value.find((suggestion) => suggestion.sourceFileId === item.sourceFileId)
}

function confirmItinerarySuggestion(item: ExpenseItem): void {
  if (durableActionDisabledReason.value) return
  // Re-evaluate current evidence at click time, never apply a stale proposal.
  const suggestion = suggestItineraries(expense.items, durableFiles.value).find((entry) => entry.sourceFileId === item.sourceFileId)
  if (!suggestion || item.itineraryFileIds?.length || item.itineraryAutoMatchDisabled) return
  item.transportType = suggestion.transportType
  item.requiresItinerary = true
  item.itineraryFileIds = [suggestion.itineraryFileId]
  item.itineraryAutoMatchDisabled = true
  Object.assign(item, suggestion.fill)
  item.warnings = itineraryConfirmationWarnings(item, durableFiles.value)
  shortNotice.success('已关联行程单')
}

function previewSuggestedItinerary(item: ExpenseItem): void {
  const file = durableFiles.value.find((entry) => entry.id === suggestionFor(item)?.itineraryFileId)
  if (file) void openMaterialPreview(file)
}

function expenseEditTarget(itemId: string, scope: Element | typeof document = document): HTMLElement | undefined {
  const description = [...scope.querySelectorAll<HTMLElement>('[data-expense-focus-id]')]
    .find(entry => entry.dataset.expenseFocusId === itemId && entry.getClientRects().length > 0)
  return description?.closest('tr, .expense-mobile-card')
    ?.querySelector<HTMLElement>('[data-testid="edit-expense-item"]:not(:disabled)') ?? description
}

function focusMaterial({ itemId, fileId, upload }: ExpenseMaterialFocus, preferExpenseEdit = false): void {
  const selector = upload === 'failed' ? '[data-testid="batch-progress"]'
    : upload === 'pending' ? '[data-pending-uploads]'
      : itemId ? '[data-expense-material-id]' : '[data-material-file-id]'
  let element = [...document.querySelectorAll<HTMLElement>(selector)].find((entry) =>
    (!itemId || entry.dataset.expenseMaterialId === itemId)
    && (!fileId || entry.dataset.materialFileId === fileId)
    && entry.getClientRects().length > 0)
  if (itemId && (preferExpenseEdit || !element)) {
    element = expenseEditTarget(itemId) ?? element
  }
  element?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  element?.focus({ preventScroll: true })
}
const hasUnpersistedFailedUploads = computed(() => batchFiles.value.some(needsLocalUploadAction))
defineExpose({ focusMaterial, hasOpenMaterialEditor, hasUnpersistedFailedUploads })

async function previewItemReceipt(itemId: string): Promise<void> {
  await openMaterialPreview(durableFileByItemId(itemId))
}

function durableTripYear(): number | undefined {
  return expense.includeSubsidy && /^\d{4}-/.test(expense.trip.startDate)
    ? Number(expense.trip.startDate.slice(0, 4))
    : undefined
}

function expenseItemSnapshot(item: ExpenseItem | undefined): string | null {
  if (!item) return null
  // Protect every employee-editable field, including proof links and foreign
  // currency confirmation, from a recognition response that arrives later.
  return JSON.stringify(item)
}

function readableOperationError(error: unknown, fallback: string): string {
  return drafts.mutationError
    || (error instanceof Error && error.message ? error.message : fallback)
}

const uploadRejectionReasons: Readonly<Record<string, string>> = {
  EMPTY_FILE: '文件为空，请更换文件',
  REQUEST_TOO_LARGE: '上传大小超出限制，请选择较小的文件',
  UNSUPPORTED_FILE: '格式不支持，请选择 JPG、PNG 或 PDF 文件',
  UNSUPPORTED_FILE_TYPE: '格式不支持，请选择 JPG、PNG 或 PDF 文件',
  FILE_TYPE_MISMATCH: '扩展名与文件内容不符，请更换文件',
  INVALID_IMAGE: '图片损坏或格式无效，请更换文件',
  INVALID_PDF: 'PDF 损坏或格式无效，请更换文件',
  ENCRYPTED_PDF_UNSUPPORTED: 'PDF 已加密，请选择未加密的文件',
  IMAGE_TOO_LARGE: '图片尺寸或像素超限，请缩小图片后再上传',
  PDF_PAGE_TOO_LARGE: 'PDF 页面尺寸超限，请更换文件',
  PDF_PAGE_LIMIT_EXCEEDED: 'PDF 页数超限，请拆分后再上传',
  MULTI_PAGE_PDF_UNSUPPORTED: 'PDF 页数超限，请拆分后再上传',
  PDF_TOO_COMPLEX: 'PDF 内容超出处理限制，请更换文件',
}

type EditorUploadTarget = Pick<DurableSelectionOptions, 'manualReceiptTarget' | 'itineraryEditorRevision' | 'target'>

function editorUploadLabel({ manualReceiptTarget, itineraryEditorRevision, target }: EditorUploadTarget): string | undefined {
  if (manualReceiptTarget) return '票据'
  if (itineraryEditorRevision !== undefined) return '行程单'
  return target ? attachmentKindLabels[target.kind] : undefined
}

function isCurrentEditorUpload({ manualReceiptTarget, itineraryEditorRevision, target }: EditorUploadTarget): boolean {
  if (target) return proofPickerVisible.value && materialPicker.proof.isCurrentTarget(target)
  return editorVisible.value && (manualReceiptTarget
    ? acceptsManualReceiptTarget(manualReceiptTarget)
    : itineraryEditorRevision === editorRevision.value)
}

function oversizedUploadReason(): string {
  return `超过 ${formatFileSize(expense.receiptUploadLimits.maxFileBytes)}，请选择较小的文件`
}

function showEditorUploadRejection(label: string, files: RejectedEditorFile[], target: EditorUploadTarget): void {
  if (isCurrentEditorUpload(target)) {
    editorUploadRejection.value = { label, files, target }
  } else {
    notifyMaterialResult('error', files.length === 1 ? `${files[0]?.name} · ${files[0]?.reason}` : `${files.length} 份${label}未上传`)
  }
}

function closeEditorUploadRejection(): void {
  editorUploadRejection.value = undefined
}

const enabledUploadButton = 'button:is(.receipt-upload-button, .mobile-upload-button, [data-testid="manual-receipt-upload"], [data-testid="editor-itinerary-upload"], [data-testid="proof-picker-upload"]):not(:disabled):not([aria-disabled="true"])'
const enabledMaterialSearch = '.proof-search input:not(:disabled), .el-select__input:not(:disabled)'

function focusEditorUpload(field: HTMLElement, dialog: HTMLElement | null): void {
  const target = field.querySelector<HTMLElement>(enabledUploadButton)
    ?? field.querySelector<HTMLElement>('.batch-file--upload-failed button.upload-failure-action:not(:disabled):not([aria-disabled="true"])')
    ?? field.querySelector<HTMLElement>(enabledMaterialSearch)
    ?? dialog?.querySelector<HTMLElement>('.el-dialog__footer button:not(:disabled)')
  target?.focus()
}

async function dismissEditorUploadRejection(event: MouseEvent): Promise<void> {
  const trigger = event.currentTarget as HTMLButtonElement
  const dialog = trigger.closest<HTMLElement>('.el-dialog')
  const field = trigger.closest<HTMLElement>('.el-form-item') ?? dialog
  const wasFocused = trigger === document.activeElement
  closeEditorUploadRejection()
  if (!wasFocused || !field) return
  await nextTick()
  if (document.activeElement !== document.body && document.activeElement !== trigger) return
  if (field.isConnected) focusEditorUpload(field, dialog)
}

function rejectBatchUpload(entry: BatchFile, error: unknown): RejectedEditorFile | undefined {
  if (entry.uploaded) return undefined
  const code = apiErrorCode(error)
  const reason = code === 'FILE_TOO_LARGE' ? oversizedUploadReason() : uploadRejectionReasons[code ?? '']
  if (!reason) return undefined

  const message = apiErrorMessage(error, '')
  entry.status = 'rejected'
  entry.source = undefined
  entry.error = editorUploadLabel(entry) ? undefined : withRequestId(reason, splitRequestError(message).requestId)
  if (!drafts.revisionConflict && message && drafts.mutationError.replace(/；已同步报销内容最新状态$/u, '') === message) {
    drafts.mutationError = ''
  }
  return { name: entry.name, reason }
}

function materialUploadNeedsOcr(
  { role, attachmentKind, autoClassify }: Pick<BatchFile, 'role' | 'attachmentKind' | 'autoClassify'>,
): boolean {
  return autoClassify || role === 'EXPENSE_SOURCE' || ['itinerary', 'hotel_bill', 'waybill'].includes(attachmentKind)
}

async function uploadBatchEntry(
  entry: BatchFile, scope: DurableOperationScope, pipelineId?: number,
): Promise<ReimbursementDraftFile | null> {
  if (!entry.source) return null
  entry.status = 'uploading'
  const { file, draftId } = await drafts.uploadFile(
    entry.source, entry.role, entry.attachmentKind, entry.autoClassify, pipelineId,
    entry.manualItineraryAssociation, entry.uploadOperationId,
  )
  if (!acceptsDurableOperation(scope) || draftId !== scope.draftId
    || (pipelineId !== undefined && !drafts.isFilePipelineActive(pipelineId))) return null
  delete durableErrors[file.id]
  entry.error = undefined
  entry.uploaded = file
  entry.source = undefined
  entry.status = materialUploadNeedsOcr(entry) ? 'uploaded' : 'done'
  return file
}

function recordBatchUploadFailure(entry: BatchFile, error: unknown): RejectedEditorFile | undefined {
  const rejection = rejectBatchUpload(entry, error)
  if (rejection) return rejection
  if (apiErrorCode(error) === 'REIMBURSEMENT_FILE_DUPLICATE') {
    entry.status = 'skipped'
    entry.source = undefined
    entry.error = undefined
  } else {
    entry.status = 'failed'
    entry.error = apiErrorMessage(error, '文件上传失败，请重试')
  }
}

function preselectUploadedMaterials(
  files: ReimbursementDraftFile[],
  { manualReceiptTarget, target, itineraryEditorRevision }: DurableSelectionOptions,
): void {
  if (manualReceiptTarget) attachManualReceiptFiles(manualReceiptTarget, files)
  if (target) materialPicker.proof.preselectUploaded(target, files)
  preselectUploadedItineraries(itineraryEditorRevision, files)
}

function recognitionFailure(file: ReimbursementDraftFile): string | null {
  if (file.ocrStale) return interruptedRecognitionMessage(file)
  if (file.ocrStatus !== 'FAILED' && file.ocrResult?.status !== 'failed' && !needsMaterialConfirmation(file)) return null
  return userFacingRecognitionMessage(storedRecognitionError(file)
    ?? file.materialClassification?.reason
    ?? (needsMaterialConfirmation(file) ? '请确认材料用途，或重新识别' : null)
    ?? '识别未完成，请重新识别或手动处理')
}

function markBatchRecognizing(entry: BatchFile | undefined, keepPreviousError = false): void {
  if (!entry) return
  entry.status = 'recognizing'
  entry.recognized = false
  if (!keepPreviousError) entry.error = undefined
}

function updateBatchRecognition(entry: BatchFile | undefined, failure: string | null, needsReview = false): void {
  if (!entry) return
  entry.recognized = failure === null && !needsReview
  entry.status = failure !== null ? 'failed' : needsReview ? 'needs_review' : 'done'
  entry.error = failure ?? undefined
}

function recordFileFailure(fileId: string, message: string, options: { itemId?: string; batchEntry?: BatchFile } = {}): void {
  const { itemId, batchEntry } = options
  updateBatchRecognition(batchEntry, message)
  if (message && message === visibleMutationError.value) {
    fileRecovery.value = { fileId, itemId }
    delete durableErrors[fileId]
    if (batchEntry) batchEntry.error = undefined
  } else {
    durableErrors[fileId] = message
  }
}

function applyRecognitionStatus(entry: BatchFile | undefined, file: ReimbursementDraftFile): boolean {
  if (file.ocrStatus === 'RUNNING' && !file.ocrStale) {
    markBatchRecognizing(entry, isRetryingDurableRecognition(file))
    return false
  }
  const failure = recognitionFailure(file)
  const needsReview = isItineraryOcrResult(file.ocrResult) && !file.ocrResult.complete
  updateBatchRecognition(entry, failure, needsReview)
  return failure === null && !needsReview
}

function finishRecognitionWithoutResult(entry: BatchFile | undefined): void {
  if (!entry) return
  entry.status = 'done'
  entry.includeInRecognitionProgress = false
  entry.recognized = false
  entry.error = undefined
}

function forgetDeletedFile(fileId: string): void {
  pendingRecognitions.delete(fileId)
  delete durableErrors[fileId]
  batchFiles.value = batchFiles.value.filter(entry => entry.uploaded?.id !== fileId)
  if (!batchFiles.value.length) batchPhase.value = null
}

function finishPendingRecognition(fileId: string): void {
  const attempt = pendingRecognitions.get(fileId)
  pendingRecognitions.delete(fileId)
  attempt?.retry?.onSettled?.()
}

function settlePendingRecognitions(scope?: DurableOperationScope): void {
  const draftId = drafts.currentDraft?.id
  if (!isDurableDraftEditable() || drafts.revisionConflict) return
  for (const [fileId, attempt] of pendingRecognitions) {
    if (attempt.draftId !== draftId) continue
    // A prior batch whose final read failed can only publish after a new file read.
    const acknowledgedInBatch = scope !== undefined && scope.generation === attempt.acknowledgedInGeneration
    if (!acknowledgedInBatch && drafts.fileReadVersion <= attempt.fileReadVersion) continue

    const file = drafts.files.find(candidate => candidate.id === fileId)
    const entry = batchFiles.value.find(candidate => candidate.uploaded?.id === fileId)
    if (!file || file.status !== 'ACTIVE') {
      finishPendingRecognition(fileId)
      finishRecognitionWithoutResult(entry)
      continue
    }
    if (manualMaterialState(file) !== attempt.manualState) {
      finishPendingRecognition(fileId)
      delete durableErrors[fileId]
      if (!materialUploadNeedsOcr({
        role: file.role, attachmentKind: file.attachmentKind, autoClassify: needsMaterialConfirmation(file),
      })) finishRecognitionWithoutResult(entry)
      else updateBatchRecognition(entry, '材料已更新，请核对当前识别结果')
      continue
    }
    if (file.ocrStatus === 'NOT_REQUESTED') continue
    if (file.ocrStatus === 'RUNNING' && !file.ocrStale) {
      attempt.observedRunning = true
      delete durableErrors[fileId]
      applyRecognitionStatus(entry, file)
      continue
    }
    if (!acknowledgedInBatch && fileRecognitionEvidence(file) === attempt.evidence) {
      if (attempt.observedRunning) {
        finishPendingRecognition(fileId)
        const message = '识别结束，已保留上一次结果，请核对材料'
        durableErrors[fileId] = message
        updateBatchRecognition(entry, message)
      }
      continue
    }
    delete durableErrors[fileId]
    if (applyRecognitionStatus(entry, file) && canAdoptDurableRecognition(file)
      && !expense.dismissedOcrFileIds.includes(fileId)) {
      // Publishing a row can save the draft and invalidate other live OCR requests.
      if (drafts.runningOcrFiles.length) continue
      publishRecognizedExpense(file)
    }
    finishPendingRecognition(fileId)
  }
}

async function recognizeDurableFile(
  file: ReimbursementDraftFile,
  scope: DurableOperationScope,
  pipelineId?: number,
  retry?: PendingRecognition['retry'],
): Promise<ReimbursementDraftFile | null> {
  if (!acceptsDurableOperation(scope)) return null
  const entry = batchFiles.value.find(entry => entry.uploaded?.id === file.id)
  if (entry) entry.includeInRecognitionProgress = true
  const attempt = reactive<PendingRecognition>({
    draftId: scope.draftId, fileReadVersion: drafts.fileReadVersion, evidence: fileRecognitionEvidence(file),
    manualState: manualMaterialState(file), observedRunning: false, retry,
  })
  pendingRecognitions.set(file.id, attempt)
  try {
    const result = await drafts.recognizeFile(file.id, durableTripYear(), pipelineId)
    if (!acceptsDurableOperation(scope) || result.draftId !== scope.draftId) return null
    if (result.file.id !== file.id) throw new Error('识别结果与材料不一致，请刷新后重试')
    delete durableErrors[file.id]
    attempt.observedRunning = result.file.ocrStatus === 'RUNNING' && !result.file.ocrStale
    if (!attempt.observedRunning) {
      if (pipelineId === undefined) pendingRecognitions.delete(file.id)
      else {
        attempt.acknowledgedInGeneration = scope.generation
        attempt.manualState = manualMaterialState(result.file)
      }
    }
    return result.file
  } catch (error) {
    const rejected = axios.isAxiosError(error) && error.response && error.response.status < 500
      && apiErrorCode(error) !== 'REIMBURSEMENT_FILE_OCR_RUNNING'
    if ((rejected || axios.isCancel(error)) && pendingRecognitions.get(file.id) === attempt) {
      pendingRecognitions.delete(file.id)
    }
    throw error
  }
}

async function recognizeBatchEntry(
  entry: BatchFile, scope: DurableOperationScope, pipelineId?: number,
): Promise<ReimbursementDraftFile | null> {
  const active = () => acceptsDurableOperation(scope)
    && (pipelineId === undefined || drafts.isFilePipelineActive(pipelineId))
  const uploaded = entry.uploaded
  if (!uploaded || !active()) return null
  markBatchRecognizing(entry)
  try {
    const result = await recognizeDurableFile(uploaded, scope, pipelineId)
    if (!result || !active()) return null
    return applyRecognitionStatus(entry, result) ? result : null
  } catch (error) {
    if (active()) {
      const message = apiErrorMessage(error, '材料识别失败，请重新识别或手动处理')
      updateBatchRecognition(entry, message)
      durableErrors[uploaded.id] = message
    }
    return null
  }
}

async function onDurableSelection(
  event: Event,
  role: ReimbursementDraftFileRole,
  attachmentKind: ReimbursementAttachmentKind = 'other',
  autoClassify = false,
  options: DurableSelectionOptions = {},
): Promise<void> {
  const input = event.target as HTMLInputElement
  const files = [...(input.files ?? [])]
  input.value = ''
  await processDurableFiles(files, role, attachmentKind, autoClassify, options)
}

async function processDurableFiles(
  files: File[],
  role: ReimbursementDraftFileRole,
  attachmentKind: ReimbursementAttachmentKind,
  autoClassify: boolean,
  options: DurableSelectionOptions = {},
): Promise<void> {
  const { manualReceiptTarget: manualTarget, manualItineraryAssociation, target } = options
  if (props.readonly || !files.length || durableBusy.value) return
  if (target && !materialPicker.proof.acceptsUploadTarget(target)) {
    shortNotice.warning('费用或报销表单已变化，请在当前费用下重新选择证明材料')
    return
  }
  let proofSlots = target ? materialPicker.proof.uploadSlots(target)
    : manualItineraryAssociation ? itineraryAssociationSlots(options.itineraryEditorRevision) : undefined
  if (proofSlots === 0) {
    shortNotice.warning(proofLimitMessage(attachmentKind))
    return
  }
  const uploadLabel = editorUploadLabel(options)
  const oversizedFiles = new Set(uploadLabel
    ? files.filter(file => file.size > expense.receiptUploadLimits.maxFileBytes)
    : [])
  const rejections: RejectedEditorFile[] = Array.from(oversizedFiles, file => ({
    name: file.name,
    reason: oversizedUploadReason(),
  }))
  if (uploadLabel && oversizedFiles.size === files.length) {
    showEditorUploadRejection(uploadLabel, rejections, options)
    return
  }
  const scope = beginDurableOperation()
  if (!scope) return
  let pipelineId: number | undefined
  try {
    if (autoClassify) pipelineId = drafts.beginFilePipeline()
  } catch (error) {
    finishDurableOperation(scope)
    shortNotice.error(error instanceof Error ? error.message : '请等待当前文件操作完成')
    return
  }

  durableOperating.value = true
  drafts.processingFiles = true
  if (options.itineraryEditorRevision !== undefined) {
    itineraryBatchEditorRevision.value = files.length > 1 ? options.itineraryEditorRevision : null
  }
  batchScope = scope
  batchPipelineId = pipelineId ?? null
  batchOriginalFileIds = new Set(drafts.files.map((file) => file.id))
  batchNeedsOcr.value = materialUploadNeedsOcr({ role, attachmentKind, autoClassify })
  batchPhase.value = pipelineId === undefined ? 'uploading' : 'processing'
  const unresolvedUploads = batchFiles.value.filter(needsLocalUploadAction)
  const selectedEntries: BatchFile[] = files.map((file, index) => ({
    key: `${scope.generation}-${index}`,
    name: file.name,
    source: oversizedFiles.has(file) ? undefined : file,
    role,
    attachmentKind,
    autoClassify,
    manualItineraryAssociation,
    itineraryEditorRevision: options.itineraryEditorRevision,
    ...(target ? { target: { ...target } } : {}),
    ...(manualTarget ? { manualReceiptTarget: { ...manualTarget } } : {}),
    ...(manualTarget || target || manualItineraryAssociation ? {
      uploadOperationId: Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''),
    } : {}),
    status: oversizedFiles.has(file) ? 'rejected' : 'queued',
  }))
  batchFiles.value = [...unresolvedUploads, ...selectedEntries]
  const entries = batchFiles.value.slice(unresolvedUploads.length)
  const recognizedFileIds = new Set<string>()
  const active = () => acceptsDurableOperation(scope)
    && (pipelineId === undefined || drafts.isFilePipelineActive(pipelineId))
  let recognitionQueue = Promise.resolve()
  const recognizeEntry = async (entry: BatchFile): Promise<void> => {
    const result = await recognizeBatchEntry(entry, scope, pipelineId)
    if (result) recognizedFileIds.add(result.id)
  }
  try {
    for (const entry of entries) {
      if (!active()) break
      if (entry.status === 'rejected') continue
      if (proofSlots === 0) {
        entry.status = 'skipped'
        entry.skippedForLimit = true
        entry.source = undefined
        continue
      }
      try {
        if (!await uploadBatchEntry(entry, scope, pipelineId)) break
        if (proofSlots !== undefined) proofSlots--
        if (pipelineId !== undefined) {
          // The OCR lane drains in upload order while the next upload runs.
          // Yield only admission, never await the heavy recognition here.
          recognitionQueue = recognitionQueue.then(() => recognizeEntry(entry))
          await Promise.resolve()
        }
      } catch (error) {
        if (!acceptsDurableOperation(scope)) break
        const rejection = recordBatchUploadFailure(entry, error)
        if (rejection) {
          rejections.push(rejection)
        }
      }
    }
    if (pipelineId !== undefined) {
      await recognitionQueue
    } else if (active() && batchNeedsOcr.value) {
      batchPhase.value = 'recognizing'
      for (const entry of entries) {
        await recognizeEntry(entry)
      }
    }
    const synchronized = pipelineId === undefined || await drafts.finishFilePipeline(pipelineId)
    if (acceptsDurableOperation(scope) && synchronized) {
      // Publish together; the parent autosave/calculation watchers observe one update.
      settlePendingRecognitions(scope)
      for (const entry of entries) {
        const file = drafts.files.find(current => current.id === entry.uploaded?.id)
        if (!file || file.status !== 'ACTIVE') continue
        if (pipelineId !== undefined || file.role !== 'EXPENSE_SOURCE' || !recognizedFileIds.has(file.id)) continue
        publishRecognizedExpense(file)
      }
      const uploaded = entries.flatMap(entry => entry.uploaded ? [entry.uploaded] : [])
      preselectUploadedMaterials(uploaded, options)
      batchPhase.value = batchFiles.value.length ? 'done' : null
    }
  } finally {
    if (scope.generation === durableOperationGeneration) {
      if (pipelineId !== undefined) drafts.cancelFilePipeline(pipelineId)
      batchPipelineId = null
      if (batchPhase.value !== 'done') {
        for (const entry of entries) {
          if (!['done', 'failed', 'needs_review', 'skipped', 'rejected'].includes(entry.status)) {
            entry.status = 'failed'
            entry.error = '本批处理已中断，请检查已上传材料后重试'
          }
        }
        batchPhase.value = batchFiles.value.length ? 'done' : null
      }
      drafts.processingFiles = false
    }
    if (uploadLabel && rejections.length && acceptsDurableOperation(scope)) {
      showEditorUploadRejection(uploadLabel, rejections, options)
    }
    finishDurableOperation(scope)
  }
}

function removeFailedBatchFile(entry: BatchFile, event: MouseEvent): void {
  if (durableActionDisabledReason.value || !needsLocalUploadAction(entry)) return
  const trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  const list = trigger?.closest<HTMLElement>('.expense-material-field, .el-dialog, .reimbursement-card') ?? null
  const mainBatch = list?.matches('.reimbursement-card')
  const failureRow = mainBatch ? '.batch-progress .batch-file--upload-failed' : '.batch-file--upload-failed'
  const rowHeading = mainBatch && list?.querySelectorAll(failureRow).length === 1
    ? '.batch-progress-row' : failureRow
  const removedRow = trigger?.closest(rowHeading)
  const removedIndex = list && removedRow ? Array.from(list.querySelectorAll(rowHeading)).indexOf(removedRow) : -1
  if (!drafts.revisionConflict && matchesUploadFailure(drafts.mutationError, entry)) drafts.mutationError = ''
  batchFiles.value = batchFiles.value.filter((candidate) => candidate.key !== entry.key)
  if (!batchFiles.value.length) batchPhase.value = null
  void restoreFocusAfterRowRemoval({
    trigger, list, removedIndex, rowHeading,
    rowLabel: '.batch-file-name, .batch-progress-name, .itinerary-upload-error__filename',
    fallback: [
      '.batch-progress',
      enabledUploadButton,
      enabledMaterialSearch,
      '.receipt-card-heading, .el-dialog__headerbtn',
    ],
  })
}

async function retryFailedBatchUpload(entry: BatchFile, event?: MouseEvent): Promise<void> {
  if (props.readonly || durableBusy.value || entry.status !== 'failed' || entry.uploaded || !entry.source) return
  const target = entry.target
  const manualTarget = entry.manualReceiptTarget
  const button = event?.currentTarget
  const dialog = button instanceof HTMLElement ? button.closest<HTMLElement>('.material-association-dialog, .expense-item-editor') : null
  const field = button instanceof HTMLElement ? button.closest<HTMLElement>('.expense-material-field') ?? dialog : null
  const wasFocused = document.activeElement === button
  const positionChanged = dialog && captureVerticalScroll(dialog)
  const keepRetryVisible = keepActionVisible(event, '.material-association-feedback, .expense-review-pane, .el-dialog__body')
  if (manualTarget && manualTarget.draftId !== drafts.currentDraft?.id) {
    entry.error = '报销表单已变化，请在当前手工费用中重新选择文件'
    return
  }
  if (manualTarget && acceptsManualReceiptTarget(manualTarget)
    && editor.receiptAttachmentFileIds.length >= MAX_EXPENSE_MATERIALS_PER_KIND) {
    entry.error = `${manualReceiptLimitMessage}。请先取消一份关联，或移除此失败项。`
    return
  }
  if (target && !materialPicker.proof.acceptsUploadTarget(target)) {
    entry.error = '费用或报销表单已变化，请在当前费用下重新选择证明材料'
    return
  }
  if (target && proofPickerVisible.value && materialPicker.proof.isCurrentTarget(target)
    && !materialPicker.proof.uploadSlots(target)) {
    entry.error = proofLimitMessage(target.kind)
    return
  }
  if (entry.manualItineraryAssociation && itineraryAssociationSlots(entry.itineraryEditorRevision) === 0) {
    entry.error = proofLimitMessage('itinerary')
    return
  }
  const scope = beginDurableOperation()
  if (!scope) return
  let pipelineId: number | undefined
  try {
    if (entry.autoClassify) pipelineId = drafts.beginFilePipeline()
  } catch (error) {
    finishDurableOperation(scope)
    entry.error = readableOperationError(error, '请等待当前文件操作完成')
    return
  }

  durableOperating.value = true
  drafts.processingFiles = true
  batchScope = scope
  batchPipelineId = pipelineId ?? null
  batchOriginalFileIds = new Set(drafts.files.map((file) => file.id))
  batchPhase.value = pipelineId === undefined ? 'uploading' : 'processing'
  retryingBatchFile.value = entry.key
  try {
    const uploaded = await uploadBatchEntry(entry, scope, pipelineId)
    if (!uploaded) return
    const recognized = materialUploadNeedsOcr(entry) ? await recognizeBatchEntry(entry, scope, pipelineId) : null
    if (!acceptsDurableOperation(scope)) return
    const synchronized = pipelineId === undefined || await drafts.finishFilePipeline(pipelineId)
    if (!acceptsDurableOperation(scope) || !synchronized) return
    const current = drafts.files.find((file) => file.id === uploaded.id) ?? recognized
    settlePendingRecognitions(scope)
    if (pipelineId === undefined && current?.role === 'EXPENSE_SOURCE' && recognized) {
      publishRecognizedExpense(current)
    }
    if (current?.role === 'EXPENSE_SOURCE') void expense.refreshCalculations()
    if (current) preselectUploadedMaterials([current], entry)
    if (entry.manualItineraryAssociation && entry.itineraryEditorRevision !== undefined) {
      materialPicker.itinerary.finishUpload(entry.itineraryEditorRevision, entry.error ?? '')
    }

  } catch (error) {
    if (!acceptsDurableOperation(scope)) return
    const uploadLabel = editorUploadLabel(entry)
    const rejection = recordBatchUploadFailure(entry, error)
    if (uploadLabel && rejection) {
      showEditorUploadRejection(uploadLabel, [rejection], entry)
    }
  } finally {
    if (scope.generation === durableOperationGeneration) {
      if (pipelineId !== undefined) drafts.cancelFilePipeline(pipelineId)
      batchPipelineId = null
      batchPhase.value = batchFiles.value.length ? 'done' : null
      retryingBatchFile.value = undefined
      drafts.processingFiles = false
      batchScope = null
    }
    finishDurableOperation(scope)
    if (dialog && acceptsDurableOperation(scope) && isCurrentEditorUpload(entry)) {
      const scrolledWhileWaiting = positionChanged?.() ?? false
      if (!scrolledWhileWaiting) keepRetryVisible()
      await nextTick()
      if (wasFocused && button instanceof HTMLElement && !button.isConnected && document.activeElement === document.body
        && acceptsDurableOperation(scope) && isCurrentEditorUpload(entry) && field?.isConnected) {
        if (scrolledWhileWaiting) {
          const body = dialog.querySelector<HTMLElement>('.el-dialog__body')
          const next = (body && firstVisibleDialogAction(body)) ?? dialog.querySelector<HTMLElement>('.el-dialog__headerbtn')
          next?.focus({ preventScroll: true })
        } else if (dialog.matches('.material-association-dialog') && !associationConfirmDisabled.value) {
          associationDialog.value?.focusConfirm()
        } else {
          focusEditorUpload(field, dialog)
        }
      }
    }
  }
}

async function retryDurableRecognition(
  file: ReimbursementDraftFile,
  event?: MouseEvent,
  itemId?: string,
): Promise<void> {
  if (props.readonly || durableBusy.value || !canRetryDurableRecognition(file)) return
  const scope = beginDurableOperation()
  if (!scope) return
  const { draftId } = scope
  const trigger = event?.currentTarget as HTMLButtonElement | undefined
  const actions = trigger?.closest('.material-actions, .receipt-actions, .expense-desktop-actions, .expense-item-card__actions')
  const fileRow = trigger?.closest('.receipt-row, .expense-material-file')
  const expenseRow = trigger?.closest('.el-table__row, .expense-item-card')
  const pendingRow = trigger?.closest('.receipt-row--association')
  const receiptCard = trigger?.closest('.reimbursement-card')
  const pendingEdit = pendingRow?.querySelector<HTMLButtonElement>('[data-testid="edit-reimbursement-material"]')
  const pendingEditBox = pendingEdit?.getBoundingClientRect()
  const wasFocused = trigger === document.activeElement
  const scrollStart = window.scrollY
  const triggerBox = trigger?.getBoundingClientRect()
  const viewport = trigger && workspaceViewport(trigger)
  const linkedItemSnapshot = expenseItemSnapshot(
    expense.items.find((item) => item.sourceFileId === file.id),
  )
  const linkedItemHadEmployeeEdits = expense.hasEmployeeEditsForOcrFile(file)
  const previouslyDismissed = expense.dismissedOcrFileIds.includes(file.id)
  const batchEntry = batchFiles.value.find(entry => entry.uploaded?.id === file.id)
  const retry = reactive<NonNullable<PendingRecognition['retry']>>({ file, reason: durableFileError(file) })
  retryingRecognition.value = {
    fileId: file.id,
    fileName: file.name,
    generation: scope.generation,
  }
  durableOperating.value = true
  try {
    const recognized = await recognizeDurableFile(file, scope, undefined, retry)
    if (!recognized) return
    if (!applyRecognitionStatus(batchEntry, recognized)) return
    const showSuccessNotice = !preview.visible && !hasOpenMaterialEditor.value
    if (recognized.role !== 'EXPENSE_SOURCE' || !recognized.ocrResult || isItineraryOcrResult(recognized.ocrResult)) {
      if (hasUsableCompletedRecognition(recognized) && showSuccessNotice) {
        shortNotice.success(`已更新“${file.name}”的识别结果`)
      }
      return
    }
    if (
      previouslyDismissed || expense.dismissedOcrFileIds.includes(file.id)
      || linkedItemHadEmployeeEdits
      || expenseItemSnapshot(expense.items.find((item) => item.sourceFileId === file.id))
        !== linkedItemSnapshot
    ) {
      notifyMaterialResult('warning', '自动识别结果已更新；已保留现有费用明细，未自动新增或覆盖')
      return
    }
    if (!publishRecognizedExpense(recognized)) return
    void expense.refreshCalculations()
    if (!durableErrors[recognized.id] && showSuccessNotice) {
      shortNotice.success('已用新的自动识别结果更新明细')
    }
  } catch (error) {
    if (!acceptsDurableOperation(scope)) return
    const fallback = '票据识别失败，请重试或手工填写'
    const message = apiErrorMessage(error, fallback)
    let failure = readableOperationError(error, fallback)
    if (!drafts.revisionConflict && drafts.mutationError === `${message}；已同步报销内容最新状态`) {
      drafts.mutationError = ''
      failure = message
    }
    recordFileFailure(file.id, failure, { itemId, batchEntry })
  } finally {
    finishDurableOperation(scope)
    if (activeRecognitionRetry(file.id)) {
      retry.onSettled = () => {
        if (trigger === document.activeElement) void restoreMaterialFocus()
      }
    } else await restoreMaterialFocus()
  }

  async function restoreMaterialFocus(): Promise<void> {
    if (trigger) {
      await nextTick()
      if (!durableUnmounted && drafts.currentDraft?.id === draftId && isDurableDraftEditable()
        && wasFocused && !materialDialogOpen()
        && (document.activeElement === trigger || document.activeElement === document.body)) {
        const recoverySelector = '[data-testid="reconcile-material-state"]'
        const recovery = fileRecovery.value?.fileId === file.id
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
  }
}

async function clearDurableFiles(): Promise<void> {
  if (clearFilesDisabledReason.value || !clearableDurableFiles.value.length) return
  const scope = beginDurableOperation()
  if (!scope) return
  let deletedCount = 0
  durableOperating.value = true
  batchScope = scope
  drafts.processingFiles = true
  try {
    // File reads carry the draft revision from the same database snapshot.
    // Never replace the scope of an already confirmed bulk deletion.
    const revision = drafts.currentDraft!.revision
    const refresh = async () => {
      const before = drafts.fileReadVersion
      const outcome = await drafts.refreshCurrentFiles()
      if (!acceptsDurableOperation(scope)) return false
      if (outcome === 'revision-changed' || drafts.currentDraft?.revision !== revision) {
        drafts.mutationError = '报销内容已更新，请核对最新报销内容后再清空文件'
        drafts.revisionConflict = true
        return false
      }
      if (before === drafts.fileReadVersion) throw new Error('材料状态未确认，请重新清空文件')
      if (clearFilesWaitingReason.value) {
        shortNotice.info(clearFilesWaitingReason.value)
        return false
      }
      return true
    }
    if (!await refresh() || !clearableDurableFiles.value.length) return
    const targets = [...clearableDurableFiles.value]
    const sourceIds = new Set(targets.map(file => file.id))
    const linkedCount = expense.items.filter(item => sourceIds.has(item.sourceFileId ?? '')).length
    const signature = () => JSON.stringify([clearableDurableFiles.value, expense.buildDraftExpenseItems()])
    const confirmed = signature()
    try {
      const linkedNote = linkedCount ? `其中 ${linkedCount} 条由票据生成的费用明细也会移除。` : ''
      await ElMessageBox.confirm(
        `将删除本次报销的 ${targets.length} 个已上传文件，包括发票和各类证明材料。${linkedNote}手工费用、基本信息和关联审批会保留，费用与已删除材料的关联将移除。此操作不能撤销。`,
        '清空已上传文件',
        { confirmButtonText: '确认清空', cancelButtonText: '取消', type: 'warning' },
      )
    } catch { return }
    if (!acceptsDurableOperation(scope) || !await refresh()) return
    if (confirmed !== signature()) {
      shortNotice.info('材料或费用已变化，请重新确认清空范围')
      return
    }
    try {
      const result = await drafts.clearFiles(revision)
      if (!acceptsDurableOperation(scope)) return
      if (result.draftId !== scope.draftId) throw new Error('清空结果与当前报销不一致')
    } catch (error) {
      if (!acceptsDurableOperation(scope)) return
      // The store reloads authoritative state after an uncertain/partial deletion.
      for (const file of targets) {
        const remaining = drafts.files.find((current) => current.id === file.id)
        if (!remaining || remaining.status === 'DELETING') {
          forgetDeletedFile(file.id)
          expense.removeDraftFileAssociation(file.id)
          deletedCount += 1
        }
      }
      drafts.mutationError ||= readableOperationError(error, '清空未完成，请重试；剩余文件已保留')
      return
    }
    for (const file of targets) {
      forgetDeletedFile(file.id)
      expense.removeDraftFileAssociation(file.id)
      deletedCount += 1
    }
    batchFiles.value = batchFiles.value.filter(needsLocalUploadAction)
    batchPhase.value = batchFiles.value.length ? 'done' : null
    shortNotice.success(`已清空 ${deletedCount} 个上传文件，手工费用和基本信息已保留`)
  } catch (error) {
    if (acceptsDurableOperation(scope)) drafts.mutationError = readableOperationError(error, '材料读取失败，请重试')
  } finally {
    if (scope.generation === durableOperationGeneration) {
      drafts.processingFiles = false
      batchScope = null
      if (deletedCount) void expense.refreshCalculations()
    }
    finishDurableOperation(scope)
  }
}

async function removeDurableFile(file: ReimbursementDraftFile): Promise<void> {
  if (materialDeleteDisabledReason(file)) return
  const scope = beginDurableOperation()
  if (!scope) return
  const linked = expense.items.some((item) => item.sourceFileId === file.id)
  durableOperating.value = true
  try {
    if (linked && file.status === 'ACTIVE') {
      try {
        await ElMessageBox.confirm(
          '该票据已关联一条费用明细。删除文件会同时移除当前费用明细，是否继续？',
          '确认删除票据',
          {
            confirmButtonText: '删除',
            cancelButtonText: '取消',
            type: 'warning',
          },
        )
      } catch {
        return
      }
    }
    if (!acceptsDurableOperation(scope)) return
    if (drafts.runningOcrFiles.some(current => current.id === file.id)) {
      shortNotice.info('材料识别中，完成后可删除')
      return
    }
    const result = await drafts.removeFile(file.id)
    if (
      !acceptsDurableOperation(scope)
      || result.draftId !== scope.draftId
      || result.deletedFileId !== file.id
    ) return
    forgetDeletedFile(file.id)
    expense.removeDraftFileAssociation(file.id)
    shortNotice.success('已从本次报销移除该文件')
    void expense.refreshCalculations()
  } catch (error) {
    if (!acceptsDurableOperation(scope)) return
    const remaining = drafts.files.find((current) => current.id === file.id)
    if (!remaining) {
      forgetDeletedFile(file.id)
      expense.removeDraftFileAssociation(file.id)
      drafts.mutationError = ''
      shortNotice.success('文件已删除，相关费用明细已更新')
      void expense.refreshCalculations()
      return
    }
    if (remaining.status === 'DELETING') {
      // The deletion intent already detached the file on the server. Keep its
      // cleanup retry visible without sending obsolete expense references.
      forgetDeletedFile(file.id)
      expense.removeDraftFileAssociation(file.id)
      void expense.refreshCalculations()
    }
    recordFileFailure(file.id, readableOperationError(error, '文件删除失败，请重试'))
  } finally {
    finishDurableOperation(scope)
  }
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
  delete durableErrors[file.id]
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

function saveItineraryPicker(): void {
  itineraryConfirmationError.value = materialPicker.itinerary.confirm() ?? ''
}

async function previewItineraryMatch(event: MouseEvent): Promise<void> {
  if (itineraryMatchDisabled.value) return
  const button = event.currentTarget as HTMLButtonElement
  const restoreFocus = document.activeElement === button
  const pickerOnly = itineraryPickerOnly.value
  const reason = recognizedItinerarySource(editorSource.value) ? '' : '本笔费用缺少可用于匹配的来源票据'
  const result = reason ? undefined
    : materialPicker.itinerary.previewMatch(pickerOnly ? undefined : editorItineraryMatchFields.value)
  if (reason || result === 'not_found') {
    const dialog = button.closest('.el-dialog')
    const header = dialog?.querySelector('.el-dialog__header')?.getBoundingClientRect()
    let offset = header?.height && header.top < 80 ? Math.ceil(header.bottom) + 4 : undefined
    if (offset !== undefined) {
      const controls = button.closest('.itinerary-picker-actions')?.getBoundingClientRect()
      if (controls?.height && controls.top < offset + 64 && controls.bottom > offset) {
        const search = dialog?.querySelector('.proof-search')?.getBoundingClientRect()
        offset = Math.ceil(Math.max(controls.bottom, search?.bottom ?? 0)) + 4
      }
    }
    shortNotice.info(reason || '未匹配到行程单', {
      duration: 2400,
      ...(offset === undefined ? {} : { offset }),
    })
  }
  if (result !== 'matched') return
  itineraryConfirmationError.value = ''
  const matchId = editor.itineraryFileIds[0]!
  if (pickerOnly) await associationDialog.value?.revealMatch(matchId)
  else await editorItineraryList.value?.revealMatch(matchId)
  if (restoreFocus && editorVisible.value && pickerOnly === itineraryPickerOnly.value
    && (document.activeElement === button || document.activeElement === document.body)) {
    if (pickerOnly) associationDialog.value?.focusConfirm()
    else editorSaveButton.value?.ref?.focus({ preventScroll: true })
  }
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
    field?.querySelector<HTMLElement>('input:not([type="file"]), textarea, button')?.focus({ preventScroll: true })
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

async function removeItem(id: string): Promise<void> {
  if (props.readonly || batchActive.value) return
  const item = expense.items.find((entry) => entry.id === id)
  const file = durableFileByItemId(id)
  if (item?.sourceFileId && file) {
    await removeDurableFile(file)
  } else {
    expense.removeItem(id)
    void expense.refreshCalculations()
  }
}

async function retryItemRecognition(id: string, event: MouseEvent): Promise<void> {
  if (props.readonly) return
  const file = durableFileByItemId(id)
  if (file) await retryDurableRecognition(file, event, id)
}
</script>

<template>
  <el-card
    shadow="never"
    class="content-card reimbursement-card"
    :class="{ 'reimbursement-card--mobile': props.mobile, 'reimbursement-card--submitted': props.submitted, 'receipt-drop-active': fileDragActive }"
    @dragenter="onReceiptDragEnter"
    @dragover="onReceiptDragOver"
    @dragleave="onReceiptDragLeave"
    @drop="onReceiptDrop"
  >
    <template #header>
      <div
        class="card-header"
        :class="{ 'card-header--mobile': props.mobile && !props.submitted }"
      >
        <div
          class="receipt-card-heading"
          tabindex="-1"
        >
          <strong>费用明细</strong>
          <span
            v-if="!props.submitted && expense.generalMode"
            class="section-note"
          >
            核对识别结果，逐项选择费用科目
          </span>
        </div>
        <div
          v-if="!props.submitted"
          class="receipt-header-actions"
          :class="{ 'receipt-header-actions--mobile': props.mobile }"
        >
          <el-button
            class="clear-files-button"
            type="danger"
            :plain="!props.mobile"
            :link="props.mobile"
            :disabled="Boolean(clearFilesDisabledReason) || !clearableDurableFiles.length"
            :title="clearFilesDisabledReason || '清空当前报销已上传的文件，保留手工费用和基本信息'"
            :aria-describedby="clearFilesWaitingReason && headerActionHelp === clearFilesWaitingReason ? headerActionHelpId : undefined"
            @click="clearDurableFiles"
          >
            清空文件
          </el-button>
          <el-button
            class="manual-item-button"
            :loading="categoryOptionsLoading"
            :disabled="!canAddExpenseItem"
            :title="newItemDisabledReason"
            @click="openNewItem"
          >
            手动添加
          </el-button>
          <el-button
            :class="props.mobile ? 'mobile-upload-button' : 'receipt-upload-button'"
            type="primary"
            :loading="uploadOperationActive"
            :disabled="Boolean(receiptUploadDisabledReason)"
            :title="receiptUploadDisabledReason"
            :data-testid="props.mobile ? 'mobile-file-upload-button' : undefined"
            @click="chooseReceiptFiles()"
          >
            上传报销材料
          </el-button>
        </div>
        <input
          ref="durableExpenseInput"
          data-testid="durable-expense-input"
          hidden
          type="file"
          :accept="props.mobile ? undefined : '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf'"
          multiple
          :disabled="Boolean(durableActionDisabledReason)"
          @change="onDurableSelection($event, 'ATTACHMENT_ONLY', 'other', true)"
        >
        <input
          ref="durableItineraryInput"
          data-testid="durable-itinerary-input"
          hidden
          type="file"
          :accept="props.mobile ? undefined : '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf'"
          multiple
          :disabled="Boolean(durableActionDisabledReason)"
          @change="onItinerarySelection"
        >
        <input
          ref="durableHotelBillInput"
          data-testid="durable-hotel-bill-input"
          hidden
          type="file"
          :accept="props.mobile ? undefined : '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf'"
          multiple
          :disabled="Boolean(durableActionDisabledReason)"
          @change="onProofSelection($event, 'hotel_bill')"
        >
        <input
          ref="durablePaymentProofInput"
          data-testid="durable-payment-proof-input"
          hidden
          type="file"
          :accept="props.mobile ? undefined : '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf'"
          multiple
          :disabled="Boolean(durableActionDisabledReason)"
          @change="onProofSelection($event, 'payment_proof')"
        >
        <input
          ref="durableWaybillInput"
          data-testid="durable-waybill-input"
          hidden
          type="file"
          :accept="props.mobile ? undefined : '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf'"
          multiple
          :disabled="Boolean(durableActionDisabledReason)"
          @change="onProofSelection($event, 'waybill')"
        >
        <input
          ref="durableAttachmentInput"
          data-testid="durable-attachment-input"
          hidden
          type="file"
          :accept="props.mobile ? undefined : '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf'"
          multiple
          :disabled="Boolean(durableActionDisabledReason)"
          @change="onDurableSelection($event, 'ATTACHMENT_ONLY')"
        >
        <p
          v-if="headerActionHelp && !props.submitted"
          :id="headerActionHelpId"
          class="field-help action-help"
          role="status"
        >
          {{ headerActionHelp }}
        </p>
        <span
          :id="receiptOperationStatusId"
          class="visually-hidden receipt-operation-status"
          role="status"
          aria-live="polite"
        >{{ receiptOperationStatus }}</span>
      </div>
    </template>
    <MaterialStatusRow
      v-if="drafts.pendingUploads.length"
      data-pending-uploads
      aria-label="材料上传进度"
      :aria-busy="props.refreshingMaterialStatus"
      tabindex="-1"
      class="pending-uploads-notice"
    >
      <div class="pending-uploads-details">
        <div class="pending-uploads-heading">
          <strong>还有 {{ drafts.pendingUploads.length }} 份材料尚未完成上传</strong>
        </div>
        <ul>
          <li
            v-for="file in drafts.pendingUploads"
            :key="file.id"
          >
            {{ file.name }} · {{ file.status === 'WRITING' ? '正在上传' : '等待上传' }}
          </li>
        </ul>
        <p>上传完成后可预览 Excel 或提交 OA。</p>
      </div>
      <template #actions>
        <PendingActionButton
          class="pending-uploads-refresh"
          type="primary"
          plain
          :icon="Refresh"
          :busy="props.refreshingMaterialStatus"
          :disabled="durableBusy"
          @click="emit('refresh-material-status', $event)"
        >
          刷新材料状态
        </PendingActionButton>
      </template>
    </MaterialStatusRow>
    <ActionableAlert
      v-if="props.materialStatusError"
      :message="props.materialStatusError"
      class="receipt-alert"
    >
      <template
        v-if="!drafts.pendingUploads.length"
        #actions
      >
        <PendingActionButton
          link
          type="primary"
          :busy="props.refreshingMaterialStatus"
          :disabled="durableBusy"
          @click="emit('refresh-material-status', $event)"
        >
          刷新材料状态
        </PendingActionButton>
      </template>
    </ActionableAlert>
    <el-alert
      v-if="!props.submitted"
      description="每份材料单独成文件，可一次选择多份。住宿需附明细。除火车票外，单张票据超过 500 元需附付款凭证。"
      :type="fileDragActive ? 'primary' : 'info'"
      :closable="false"
      show-icon
      class="upload-guidance"
      :class="{ 'upload-guidance--mobile': props.mobile }"
    >
      <template #title>
        <span class="upload-guidance-heading">
          <span>批量上传，自动识别材料</span>
          <span
            v-if="previewActionReason"
            :id="previewActionReason.id"
            class="receipt-drop-tip"
          >{{ previewActionReason.text }}</span>
          <span
            v-else-if="showFileDrop"
            class="receipt-drop-tip"
          >
            <span aria-hidden="true">↓</span>
            {{ fileDragActive ? '松开即可添加报销材料' : '可将文件拖到此卡片' }}
          </span>
        </span>
      </template>
    </el-alert>
    <el-alert
      v-if="expense.ocrUnavailable && !props.submitted"
      title="自动识别当前不可用"
      description="请手工补充费用信息，并核对材料用途。"
      type="warning"
      :closable="false"
      show-icon
      class="receipt-alert"
    />
    <MaterialStateRecoveryNotice
      v-if="materialRecoveryMessage && !materialRecoveryFileId && !linkedMaterialRecovery"
      :message="materialRecoveryMessage"
      :busy="durableBusy"
      :loading="refreshingDraft"
      class="receipt-alert"
      @reload="emit('refresh-draft', $event)"
    />
    <el-alert
      v-if="unresolvedDurableOcrFiles.some(file => !hasUnrecognizedReceiptFailure(file))"
      :title="`${unresolvedDurableOcrFiles.filter(file => !hasUnrecognizedReceiptFailure(file)).length} 张票据的自动识别结果待确认`"
      description="请逐张选择“添加到费用明细”或“仅作为材料保留”，处理完成后即可提交。"
      type="warning"
      :closable="false"
      show-icon
      class="receipt-alert"
    />
    <section
      v-if="batchFiles.length"
      class="batch-progress"
      data-testid="batch-progress"
      tabindex="-1"
    >
      <header
        class="expense-section-heading batch-progress-heading"
        :class="batchBusy ? 'batch-progress-heading--active'
          : batchPendingCount ? 'expense-section-heading--warning' : 'expense-section-heading--neutral'"
      >
        <strong
          class="batch-progress-title"
          role="status"
          aria-live="polite"
        >
          <i
            v-if="batchBusy"
            class="batch-progress-spinner"
            aria-hidden="true"
          />
          {{ batchTitle }}
        </strong>
        <span class="batch-progress-summary">
          <span
            v-if="!batchBusy"
            class="batch-progress-outcome"
            data-testid="batch-outcome"
            role="status"
          >
            <span class="batch-progress-outcome--full">
              {{ batchCompletedCount }} 份已完成<span
                v-if="batchPendingCount"
                class="batch-progress-outcome-attention"
              > · {{ batchPendingCount }} 份待处理</span>
            </span>
            <span class="batch-progress-outcome--short">
              完成 {{ batchCompletedCount }}<span
                v-if="batchPendingCount"
                class="batch-progress-outcome-attention"
              > · 待处理 {{ batchPendingCount }}</span>
            </span>
          </span>
          <span v-else>共 {{ batchProgressFiles.length }} 份</span>
        </span>
      </header>
      <div
        v-if="batchStages.length"
        class="batch-progress-stages"
        data-testid="batch-lane-counts"
      >
        <div
          v-for="stage in batchStages"
          :key="stage.key"
          class="batch-progress-stage"
          :data-stage="stage.key"
        >
          <div class="batch-progress-stage-label">
            <span>{{ stage.label }}</span>
            <strong v-if="batchBusy">{{ stage.count }}/{{ stage.total }}</strong>
            <strong v-else>{{ stage.count }} 份</strong>
          </div>
          <el-progress
            v-if="batchBusy"
            :percentage="Math.round(stage.count * 100 / stage.total)"
            :stroke-width="4"
            :show-text="false"
            :aria-label="stage.label"
            :aria-valuetext="`${stage.count}/${stage.total} 份`"
          />
        </div>
      </div>
      <p
        v-if="batchSkippedCount || batchRejectedCount"
        class="batch-progress-skipped"
        role="status"
      >
        <span v-if="duplicateUploadCount">已跳过 {{ duplicateUploadCount }} 份重复文件</span>
        <span v-if="batchSkippedCount > duplicateUploadCount">超出关联上限 {{ batchSkippedCount - duplicateUploadCount }} 份</span>
        <span v-if="batchRejectedCount">未上传 {{ batchRejectedCount }} 份</span>
      </p>
      <div
        v-for="file in visibleBatchFiles"
        :key="file.key"
        class="batch-progress-row"
        :class="{ 'batch-file--upload-failed': showsUploadFailure(file) }"
        data-testid="batch-file"
        tabindex="-1"
        role="group"
        :aria-label="`${file.name} · ${batchStatus(file)}`"
      >
        <div class="batch-progress-line">
          <span
            class="batch-progress-name"
            :title="file.name"
          >{{ file.name }}</span>
          <div class="batch-progress-status">
            <el-tag
              size="small"
              effect="light"
              :type="batchStatusType(file)"
            >
              {{ batchStatus(file) }}
            </el-tag>
            <el-button
              v-if="!batchActive && batchMaterialToReview(file)"
              type="primary"
              link
              data-batch-review
              @click="focusBatchMaterial(file)"
            >
              {{ batchExpenseToComplete(file) ? '去补填' : '去处理' }}
            </el-button>
          </div>
        </div>
        <div
          v-if="retryingBatchFile === file.key || (!file.uploaded && ['failed', 'rejected'].includes(file.status))"
          class="batch-progress-recovery"
        >
          <p
            v-if="visibleFileError(file.error)"
            class="field-error"
          >
            <RequestErrorMessage
              :message="visibleFileError(file.error)"
              omit-retry-hint
            />
          </p>
          <p v-else-if="retryingBatchFile === file.key && file.uploaded">
            已上传，正在识别
          </p>
          <div class="batch-progress-actions batch-progress-actions--upload">
            <PendingActionButton
              v-if="file.status !== 'rejected'"
              type="primary"
              plain
              size="small"
              data-batch-retry
              :busy="retryingBatchFile === file.key"
              :disabled="durableBusy"
              @click="retryBatchFile(file, $event)"
            >
              重试上传
            </PendingActionButton>
            <el-button
              type="danger"
              plain
              size="small"
              :disabled="durableBusy"
              @click="removeFailedBatchFile(file, $event)"
            >
              移除
            </el-button>
          </div>
        </div>
      </div>
      <span
        class="visually-hidden"
        data-testid="batch-end"
        tabindex="-1"
      >本批文件列表结束</span>
    </section>
    <template
      v-for="group in unlinkedMaterialGroups"
      :key="group.key"
    >
      <header
        class="expense-section-heading"
        :class="{
          'expense-section-heading--warning': group.blocking,
          'expense-section-heading--neutral': group.key === 'other',
        }"
        aria-live="polite"
        :aria-label="props.submitted ? '随报销提交的材料' : '待处理票据和未关联材料'"
        tabindex="-1"
        data-testid="material-workbench"
        :data-material-group="group.key"
      >
        <strong>{{ props.submitted ? '随报销提交的材料' : group.key === 'association' ? '待关联材料' : group.blocking ? '待处理材料' : '其他报销材料' }}</strong>
        <span>{{ group.files.length }} 份</span>
      </header>
      <div
        class="receipt-list"
        :class="{ 'receipt-list--mobile': props.mobile }"
      >
        <p
          v-if="group.key === 'other'"
          class="field-help receipt-list__description"
        >
          随本次报销提交
        </p>
        <article
          v-for="file in group.files"
          :key="file.id"
          class="receipt-row"
          :class="{ 'receipt-row--mobile': props.mobile, 'receipt-row--association': group.key === 'association',
                    'receipt-row--recognition-failed': hasUnrecognizedReceiptFailure(file) }"
          :data-material-file-id="file.id"
          :data-material-confirmation="needsMaterialConfirmation(file) ? file.id : undefined"
          tabindex="-1"
          :aria-label="durableStatusLabel(file) ? `${file.name}：${durableStatusLabel(file)}` : file.name"
        >
          <div class="receipt-main">
            <div class="receipt-name-line">
              <strong v-if="props.submitted || isPurgedFile(file)">
                {{ file.name }}
              </strong>
              <button
                v-else
                type="button"
                class="receipt-file-preview-link text-action"
                :disabled="file.status !== 'ACTIVE' || previewLoading"
                :title="file.name"
                :aria-label="file.status === 'ACTIVE' ? `预览材料 ${file.name}` : file.name"
                @click="openMaterialPreview(file)"
              >
                <span class="receipt-file-preview-name text-action-label">{{ file.name }}</span>
              </button>
              <span class="receipt-tags">
                <el-tag
                  v-if="!needsMaterialConfirmation(file)"
                  size="small"
                  type="info"
                >
                  {{ file.role === 'ATTACHMENT_ONLY' ? attachmentKindLabels[file.attachmentKind ?? 'other'] : durableRoleLabels[file.role] }}
                </el-tag>
                <el-tag
                  v-if="durableStatusLabel(file) && !hasUnrecognizedReceiptFailure(file)"
                  size="small"
                  :type="durableStatusType(file)"
                >
                  {{ durableStatusLabel(file) }}
                </el-tag>
              </span>
            </div>
            <p
              v-if="materialPurposeGuidance(file)"
              class="field-help receipt-guidance"
            >
              {{ materialPurposeGuidance(file) }}
            </p>
            <p
              v-if="durableOcrSummary(recognitionDisplayFile(file))"
              class="receipt-meta"
            >
              {{ durableOcrSummary(recognitionDisplayFile(file)) }}
            </p>
            <MaterialStateRecoveryNotice
              v-if="materialRecoveryFileId === file.id"
              :message="materialRecoveryMessage"
              :busy="durableBusy"
              :loading="refreshingDraft"
              @reload="emit('refresh-draft', $event)"
            />
            <p
              v-else-if="durableFileError(file)"
              class="field-error receipt-error"
              role="alert"
            >
              <RequestErrorMessage :message="durableFileError(file)" />
            </p>
            <p
              v-if="materialBlockingDetail(file)"
              class="receipt-submit-impact"
              :class="{ 'receipt-submit-impact--error': hasDurableFileFailure(file) }"
            >
              {{ materialBlockingDetail(file) }}
            </p>
            <p
              v-if="!props.submitted && visibleUnlinkedProofLabel(file) && !proofAssociationCandidates(recognitionDisplayFile(file)).length"
              class="field-help receipt-guidance"
            >
              {{ file.attachmentKind === 'payment_proof' && expense.items.length
                ? `现有费用均已关联 ${MAX_EXPENSE_MATERIALS_PER_KIND} 份付款凭证，请先解除一份或添加费用。`
                : file.attachmentKind === 'waybill'
                  ? '暂无可关联的快递费用，请添加对应发票或调整已有的运单关联。'
                  : '暂无可关联费用，请先添加或编辑对应费用，或修改材料用途。' }}
            </p>
          </div>
          <div
            v-if="!props.submitted"
            class="receipt-actions"
          >
            <PendingActionButton
              v-if="isRetryingDurableRecognition(file) || canRetryDurableRecognition(file)"
              class="receipt-action recognition-retry-button material-recognition-retry"
              data-testid="retry-material-recognition"
              :size="props.mobile ? 'default' : 'small'"
              :plain="!hasUnrecognizedReceiptFailure(file)"
              type="primary"
              :busy="isRetryingDurableRecognition(file)"
              :disabled="Boolean(durableActionDisabledReason)"
              :title="durableActionDisabledReason"
              @click="retryDurableRecognition(file, $event)"
            >
              重新识别
            </PendingActionButton>
            <el-button
              v-if="props.mobile && visibleUnlinkedProofLabel(file)"
              class="receipt-action"
              type="primary"
              plain
              aria-haspopup="dialog"
              :disabled="Boolean(durableActionDisabledReason) || !proofAssociationCandidates(file).length"
              @click="openExpenseAssociation(file, $event)"
            >
              关联费用
            </el-button>
            <el-dropdown
              v-else-if="visibleUnlinkedProofLabel(file)"
              class="receipt-action"
              trigger="click"
              :max-height="300"
              :disabled="Boolean(durableActionDisabledReason) || !proofAssociationCandidates(file).length"
              @command="associateUnlinkedProof(file, $event)"
            >
              <el-button
                type="primary"
                plain
                size="small"
                :disabled="Boolean(durableActionDisabledReason) || !proofAssociationCandidates(file).length"
              >
                关联费用
              </el-button>
              <template #dropdown>
                <el-dropdown-menu class="proof-association-menu">
                  <el-dropdown-item
                    v-for="item in proofAssociationCandidates(file)"
                    :key="item.id"
                    :command="item.id"
                  >
                    {{ item.displayDate }} · {{ expenseCategoryName(item) }} · ¥{{ item.amount }} · {{ item.description }}
                  </el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
            <el-button
              v-if="canAdoptDurableRecognition(file)"
              class="receipt-action"
              :size="props.mobile ? 'default' : 'small'"
              plain
              type="primary"
              :disabled="Boolean(durableActionDisabledReason || expenseItemLimitReason)"
              :title="durableActionDisabledReason || expenseItemLimitReason"
              @click="adoptDurableRecognition(file, $event)"
            >
              添加到费用明细
            </el-button>
            <el-button
              v-if="isUnresolvedDurableOcrFile(file)"
              class="receipt-action"
              :size="props.mobile ? 'default' : 'small'"
              plain
              :type="hasUnrecognizedReceiptFailure(file) ? 'default' : 'warning'"
              :disabled="Boolean(durableActionDisabledReason)"
              :title="durableActionDisabledReason"
              @click="ignoreDurableRecognition(file, $event)"
            >
              {{ hasUnrecognizedReceiptFailure(file) ? '保留为附件' : '仅作为材料保留' }}
            </el-button>
            <div class="receipt-file-actions">
              <el-button
                class="receipt-action receipt-action--edit"
                :size="props.mobile ? 'default' : 'small'"
                type="primary"
                plain
                :disabled="Boolean(materialEditDisabledReason(file))"
                :title="materialEditDisabledReason(file) || undefined"
                data-testid="edit-reimbursement-material"
                @click="openMaterialEditor(file)"
              >
                {{ needsMaterialConfirmation(file) && !requiresSinglePageInvoice(file) ? '确认用途' : '编辑' }}
              </el-button>
              <el-button
                class="receipt-action receipt-action--delete"
                :size="props.mobile ? 'default' : 'small'"
                plain
                type="danger"
                :disabled="Boolean(materialDeleteDisabledReason(file))"
                :title="materialDeleteDisabledReason(file) || undefined"
                @click="removeDurableFile(file)"
              >
                {{ file.status === 'DELETING' ? '重试删除' : '删除' }}
              </el-button>
            </div>
          </div>
        </article>
      </div>
    </template>
    <ActionableAlert
      v-if="!expense.generalMode && expense.categoryLoadError && !props.submitted"
      :message="expense.categoryLoadError"
      class="category-load-error"
    >
      <template #actions>
        <el-button
          type="primary"
          link
          :loading="expense.categoriesLoading"
          :disabled="props.readonly"
          @click="expense.loadCategories(true)"
        >
          重新加载费用类别
        </el-button>
      </template>
    </ActionableAlert>
    <el-empty
      v-if="expense.items.length === 0 && !hasVisibleDurableFiles"
      description="还没有费用明细"
      :image-size="80"
    />
    <header
      v-if="expense.items.length > 0 && !props.submitted"
      ref="expenseItemsHeading"
      class="expense-section-heading expense-section-heading--neutral"
      data-testid="expense-items-group"
      tabindex="-1"
    >
      <strong>已计入费用明细</strong>
      <span>{{ expense.items.length }} 笔</span>
    </header>
    <el-table
      v-if="expense.items.length > 0"
      :data="expense.sortedItems"
      table-layout="fixed"
      class="expense-table"
      :class="{ 'expense-table--hidden': props.mobile }"
    >
      <el-table-column
        label="类型"
        :width="144"
      >
        <template #default="scope">
          <ExpenseItemCategory
            :item="scope.row"
            :label="expenseCategoryLabel"
            :name="expenseCategoryName(scope.row)"
            :options="expenseCategoryOptions"
            :general-mode="expense.generalMode"
            :readonly="props.readonly || props.mobile"
            :disabled="inlineCategoryDisabled"
            :loading="categoryOptionsLoading"
            :recognition="itemRecognitionStatus(scope.row)"
            :hints="reviewHintsFor(scope.row, 'category')"
            @change="changeItemCategory(scope.row.id, $event)"
          />
        </template>
      </el-table-column>
      <el-table-column
        label="日期"
        :width="120"
      >
        <template #default="scope">
          <span class="expense-date">{{ scope.row.displayDate || '待补充' }}</span>
          <ExpenseReviewHints
            :hints="reviewHintsFor(scope.row, 'date')"
            field="date"
          />
        </template>
      </el-table-column>
      <el-table-column
        prop="description"
        label="说明"
        :min-width="200"
      >
        <template #default="scope">
          <div
            v-if="meaningfulMobileDescription(scope.row)"
            class="expense-item-card__description"
            :data-expense-focus-id="scope.row.id"
            tabindex="-1"
          >
            {{ meaningfulMobileDescription(scope.row) }}
          </div>
          <div
            v-else
            class="expense-item-card__description expense-item-card__description--empty"
            :data-expense-focus-id="scope.row.id"
            tabindex="-1"
          >
            暂无说明
          </div>
          <ExpenseReviewHints
            :hints="reviewHintsFor(scope.row, 'description')"
            field="description"
          />
          <ExpenseItemMaterials
            :edit-disabled-reason="materialEditDisabledReason"
            :shared-action-reason="sharedMaterialActionReason"
            :proof-recognition="linkedProofRecognition"
            :recognition-display-file="recognitionDisplayFile"
            :item="scope.row"
            :files="durableFiles"
            :source="itemSourceMaterial(scope.row.id)"
            :recovery="linkedMaterialRecovery?.itemId === scope.row.id ? linkedMaterialRecovery : undefined"
            :itinerary-hints="reviewHintsFor(scope.row, 'itinerary')"
            :suggestion="suggestionFor(scope.row)"
            :submitted="props.submitted"
            :allow-purged="showLockedFileMetadata"
            :disabled="Boolean(durableActionDisabledReason)"
            :preview-loading="previewLoading"
            @preview-source="previewItemReceipt(scope.row.id)"
            @change-source-purpose="openSourceMaterialEditor(scope.row.id)"
            @confirm-itinerary-suggestion="confirmItinerarySuggestion(scope.row)"
            @preview-itinerary-suggestion="previewSuggestedItinerary(scope.row)"
            @preview="openMaterialPreview"
            @retry="(file, event) => retryDurableRecognition(file, event, scope.row.id)"
            @reconcile="emit('refresh-draft', $event)"
            @purpose="openMaterialEditor($event, scope.row.id)"
            @manage="openProofPicker(scope.row, $event)"
            @itinerary="openItineraryPicker(scope.row)"
          />
        </template>
      </el-table-column>
      <el-table-column
        label="金额 / 张数"
        :width="120"
        align="right"
      >
        <template #default="scope">
          <div class="expense-summary-cell">
            <strong>{{ scope.row.amount ? `¥${scope.row.amount}` : '金额待补充' }}</strong>
            <span>{{ scope.row.receiptCount }} 张</span>
            <div
              v-if="moneyToCents(scope.row.amount) === 0"
              class="ocr-warning"
              data-testid="zero-amount-warning"
            >
              金额为 0，请核实原票据
            </div>
            <ExpenseReviewHints
              :hints="reviewHintsFor(scope.row, 'amount')"
              field="amount"
            />
          </div>
        </template>
      </el-table-column>
      <el-table-column
        v-if="!props.submitted"
        label="操作"
        :width="145"
        fixed="right"
      >
        <template #default="scope">
          <ExpenseItemActions
            :readonly="props.readonly"
            :batch-active="batchActive"
            :disabled-reason="durableActionDisabledReason"
            :delete-disabled-reason="itemDeleteDisabledReason(scope.row.id)"
            :recognition="itemRecognitionState(scope.row.id)"
            @edit="openExpenseReview(scope.row)"
            @delete="removeItem(scope.row.id)"
            @retry="retryItemRecognition(scope.row.id, $event)"
          />
        </template>
      </el-table-column>
    </el-table>
    <div
      v-if="expense.items.length > 0"
      class="expense-mobile-list expense-item-list"
      :class="{ 'expense-mobile-list--active': props.mobile }"
      data-presentation="mobile"
    >
      <article
        v-for="item in expense.sortedItems"
        :key="item.id"
        class="expense-mobile-card expense-item-card"
      >
        <header class="mobile-expense-heading expense-item-card__header">
          <ExpenseItemCategory
            :item="item"
            :label="expenseCategoryLabel"
            :name="expenseCategoryName(item)"
            :options="expenseCategoryOptions"
            :general-mode="expense.generalMode"
            :readonly="props.readonly"
            :disabled="inlineCategoryDisabled"
            :loading="categoryOptionsLoading"
            :recognition="itemRecognitionStatus(item)"
            :hints="reviewHintsFor(item, 'category')"
            card-layout
            @change="changeItemCategory(item.id, $event)"
          >
            <template #attention>
              <el-tag
                v-if="mobileItemAttentionLabel(item)"
                size="small"
                type="warning"
              >
                {{ mobileItemAttentionLabel(item) }}
              </el-tag>
            </template>
          </ExpenseItemCategory>
          <div class="mobile-expense-amount-group">
            <span class="mobile-expense-amount">{{ item.amount ? `¥${item.amount}` : '金额待补充' }}</span>
            <ExpenseReviewHints
              :hints="reviewHintsFor(item, 'amount')"
              field="amount"
            />
          </div>
          <div class="mobile-expense-meta">
            <span class="expense-date">{{ item.displayDate || '日期待补充' }}</span> · {{ item.receiptCount }} 张
            <ExpenseReviewHints
              :hints="reviewHintsFor(item, 'date')"
              field="date"
            />
          </div>
        </header>
        <p
          v-if="meaningfulMobileDescription(item)"
          class="expense-item-card__description"
          :data-expense-focus-id="item.id"
          tabindex="-1"
        >
          {{ meaningfulMobileDescription(item) }}
        </p>
        <p
          v-else
          class="expense-item-card__description expense-item-card__description--empty"
          :data-expense-focus-id="item.id"
          tabindex="-1"
        >
          暂无说明
        </p>
        <p
          v-if="moneyToCents(item.amount) === 0"
          class="expense-item-card__notice"
          data-testid="zero-amount-warning"
        >
          金额为 0，请核实原票据
        </p>
        <ExpenseReviewHints
          :hints="reviewHintsFor(item, 'description')"
          field="description"
        />
        <ExpenseItemMaterials
          :edit-disabled-reason="materialEditDisabledReason"
          :shared-action-reason="sharedMaterialActionReason"
          :proof-recognition="linkedProofRecognition"
          :recognition-display-file="recognitionDisplayFile"
          :item="item"
          :files="durableFiles"
          :source="itemSourceMaterial(item.id)"
          :recovery="linkedMaterialRecovery?.itemId === item.id ? linkedMaterialRecovery : undefined"
          :itinerary-hints="reviewHintsFor(item, 'itinerary')"
          :suggestion="suggestionFor(item)"
          card-layout
          :submitted="props.submitted"
          :allow-purged="showLockedFileMetadata"
          :disabled="Boolean(durableActionDisabledReason)"
          :preview-loading="previewLoading"
          @preview-source="previewItemReceipt(item.id)"
          @change-source-purpose="openSourceMaterialEditor(item.id)"
          @confirm-itinerary-suggestion="confirmItinerarySuggestion(item)"
          @preview-itinerary-suggestion="previewSuggestedItinerary(item)"
          @preview="openMaterialPreview"
          @retry="(file, event) => retryDurableRecognition(file, event, item.id)"
          @reconcile="emit('refresh-draft', $event)"
          @purpose="openMaterialEditor($event, item.id)"
          @manage="openProofPicker(item, $event)"
          @itinerary="openItineraryPicker(item)"
        />
        <ExpenseItemActions
          v-if="!props.submitted"
          card-layout
          :readonly="props.readonly"
          :batch-active="batchActive"
          :disabled-reason="durableActionDisabledReason"
          :delete-disabled-reason="itemDeleteDisabledReason(item.id)"
          :recognition="itemRecognitionState(item.id)"
          @edit="openExpenseReview(item)"
          @delete="removeItem(item.id)"
          @retry="retryItemRecognition(item.id, $event)"
        />
      </article>
    </div>
  </el-card>

  <ExpenseAssociationDialog
    v-if="props.mobile"
    v-model="expenseAssociationVisible"
    :file-name="expenseAssociationFile?.name ?? ''"
    :options="expenseAssociationOptions"
    :disabled="Boolean(durableActionDisabledReason)"
    :append-to="props.dialogContainer"
    @select="chooseExpenseAssociation"
    @close-auto-focus="nextTick(restoreExpenseAssociationFocus)"
    @closed="finishMaterialDialog('expense-association')"
  />
  <el-dialog
    :model-value="preview.visible"
    :title="`票据预览：${preview.name}`"
    width="min(960px, calc(100% - 24px))"
    top="4vh"
    class="material-review-dialog receipt-preview-dialog"
    body-class="material-review-dialog__body"
    destroy-on-close
    @close="materialPreview.close"
    @closed="restoreMaterialPreviewFocus"
  >
    <MaterialPreviewContent
      class="receipt-preview--standalone"
      :controller="materialPreview"
    />
  </el-dialog>

  <MaterialAssociationDialog
    ref="associationDialog"
    v-model="associationVisible"
    v-model:selected="associationSelection"
    :label="attachmentKindLabels[associationKind]"
    :item="associationItinerary ? itineraryPickerItem : proofPickerItem"
    :append-to="props.dialogContainer"
    :files="associationItinerary ? editorItineraryFiles : currentProofOptions"
    :mobile="props.mobile"
    :disabled="Boolean(durableActionDisabledReason)"
    :confirm-disabled="associationConfirmDisabled"
    :preview-loading="previewLoading"
    :upload-reason="associationUploadReason"
    :uploading="associationItinerary ? uploadingEditorItinerary : batchActive && proofPickerBatchEntries.length > 0"
    upload-test-id="proof-picker-upload"
    :itinerary-options="associationItinerary ? editorItineraryOptions : undefined"
    :itinerary-match-disabled="itineraryMatchDisabled"
    :error="associationItinerary ? itineraryConfirmationError || itineraryPickerUploadError : proofPickerError"
    @upload="associationItinerary ? chooseItineraryFiles() : chooseProofFiles()"
    @match-itinerary="previewItineraryMatch"
    @confirm="associationItinerary ? saveItineraryPicker() : saveProofSelection()"
    @preview="openMaterialPreview"
    @close-auto-focus="nextTick(restoreAssociationFocus)"
    @closed="finishMaterialDialog('association')"
  >
    <template #status>
      <EditorUploadRejection
        v-if="activeEditorRejection"
        :label="activeEditorRejection.label"
        :files="activeEditorRejection.files"
        @dismiss="dismissEditorUploadRejection"
      />
      <ExpenseUploadBatch
        v-if="associationItinerary && editorItineraryUploads.length"
        label="本批行程单上传结果"
        :entries="editorItineraryUploads"
        :disabled="durableBusy"
        @retry="retryFailedBatchUpload"
        @remove="removeFailedBatchFile"
      />
      <div
        v-else-if="proofPickerBatchEntries.length"
        class="association-upload-status"
        role="status"
      >
        <p
          v-if="proofPickerDuplicateCount"
          class="field-help"
        >
          已跳过 {{ proofPickerDuplicateCount }} 份重复文件
        </p>
        <template
          v-for="entry in proofPickerBatchRows"
          :key="entry.key"
        >
          <UploadFailureRow
            v-if="showsUploadFailure(entry)"
            :name="entry.name"
            :message="entry.error"
            :disabled="durableBusy"
            :retrying="entry.status === 'uploading'"
            @retry="retryFailedBatchUpload(entry, $event)"
            @remove="removeFailedBatchFile(entry, $event)"
          />
          <p
            v-else
            class="field-help"
          >
            {{ entry.name }} · {{ batchStatusLabel(entry) }}
            <span
              v-if="entry.error"
              class="field-error"
            ><RequestErrorMessage :message="entry.error" /></span>
            <span v-if="entry.status === 'failed' && entry.uploaded">请关闭弹窗后在费用材料中处理。</span>
          </p>
        </template>
      </div>
    </template>
  </MaterialAssociationDialog>

  <MaterialEditDialog
    v-model="materialEditorVisible"
    :file="materialEditorFile"
    :mobile="props.mobile"
    :disabled="Boolean(durableActionDisabledReason)"
    :saving="materialEditorSaving"
    :linked-count="materialEditorLinkedCount"
    :unlinkable="Boolean(materialEditorLink)"
    :error="materialEditorError"
    @dismiss-error="materialEditorError = ''"
    @save="saveMaterialKind"
    @unlink="unlinkEditedMaterial"
    @closed="nextTick(restoreMaterialEditorFocus)"
  >
    <template #original>
      <MaterialPreviewContent :controller="editingMaterialPreview" />
    </template>
  </MaterialEditDialog>

  <el-dialog
    :model-value="editorVisible && !itineraryPickerOnly"
    class="expense-item-editor"
    :title="editor.id ? '编辑费用明细' : '新增费用明细'"
    :width="reviewingSource ? 'min(1080px, calc(100% - 24px))' : 'min(520px, calc(100% - 24px))'"
    :fullscreen="props.mobile"
    :align-center="!props.mobile && reviewingSource"
    :class="{
      'expense-editor-dialog--mobile': props.mobile,
      'expense-editor-dialog--receipt-review': !props.mobile && reviewingSource,
    }"
    :header-class="props.mobile ? 'expense-editor-dialog__header--mobile' : ''"
    :body-class="props.mobile ? 'expense-editor-dialog__body--mobile' : ''"
    :footer-class="props.mobile ? 'expense-editor-dialog__footer--mobile' : ''"
    @update:model-value="editorVisible = $event"
    @closed="finishMaterialDialog('expense')"
  >
    <ExpenseReceiptReviewLayout
      :enabled="reviewingSource"
      :mobile="props.mobile"
    >
      <template #receipt>
        <MaterialPreviewContent
          v-if="sourcePreview.state.visible"
          :controller="sourcePreview"
        />
        <p
          v-else
          class="field-help"
        >
          当前来源票据不可预览。
        </p>
      </template>
      <el-form
        class="expense-editor-form field-errors-in-flow"
        :class="{ 'expense-editor-form--mobile': props.mobile }"
        label-position="top"
        :disabled="props.readonly || batchActive"
      >
        <template v-if="!itineraryPickerOnly">
          <div class="expense-editor-basics">
            <el-form-item
              :label="expenseCategoryLabel"
              :error="editorFieldErrors?.category"
            >
              <el-select
                v-model="editorCategoryValue"
                :aria-label="expenseCategoryLabel"
                :filterable="expense.generalMode"
                class="full-width"
                :placeholder="`请选择${expenseCategoryLabel}`"
              >
                <el-option
                  v-for="option in expenseCategoryOptions"
                  :key="option.value"
                  :label="option.label"
                  :value="option.value"
                />
              </el-select>
            </el-form-item>
            <el-form-item
              label="发生日期"
              :error="editorFieldErrors?.date"
            >
              <el-date-picker
                v-model="editor.date"
                type="date"
                value-format="YYYY-MM-DD"
              />
            </el-form-item>
          </div>
          <el-form-item
            v-if="editorCategory === 'local_transport'"
            :label="expense.generalMode ? '交通类型' : '市内交通类型'"
          >
            <el-select
              v-model="editor.transportType"
              aria-label="打车类型"
              class="full-width"
            >
              <el-option
                value="other"
                label="其他市内交通"
              />
              <el-option
                value="taxi"
                label="出租车"
              />
              <el-option
                value="ride_hailing"
                label="网约车"
              />
              <el-option
                v-if="expense.generalMode"
                value="rail"
                label="铁路"
              />
            </el-select>
          </el-form-item>
          <el-form-item
            v-if="!expense.generalMode && editorCategory === 'employee_welfare'"
            label="福利费细分"
            :error="editorFieldErrors?.welfare"
          >
            <el-radio-group
              v-model="editor.welfareType"
              class="expense-welfare-options"
              aria-label="福利费细分"
            >
              <el-radio-button value="express">
                快递
              </el-radio-button>
              <el-radio-button value="other">
                其他
              </el-radio-button>
            </el-radio-group>
          </el-form-item>
          <AccessibleFormItem
            v-slot="{ inputAttrs }"
            label="说明"
            :error="editorFieldErrors?.description"
          >
            <el-input
              v-model="editor.description"
              v-bind="inputAttrs"
              type="textarea"
              :rows="3"
              maxlength="500"
              show-word-limit
            />
          </AccessibleFormItem>
          <div class="trip-grid">
            <AccessibleFormItem
              v-slot="{ inputAttrs }"
              label="金额（元）"
              :error="editorFieldErrors?.amount"
            >
              <el-input
                v-model="editor.amount"
                v-bind="inputAttrs"
                inputmode="decimal"
                placeholder="0.00"
                maxlength="15"
              />
            </AccessibleFormItem>
            <el-form-item
              v-if="!editorSourceInvoice"
              label="票据张数"
              :error="editorFieldErrors?.receiptCount"
            >
              <el-input-number
                :key="editorRevision"
                v-model="editor.receiptCount"
                :min="1"
                :max="10000"
                :step="1"
                step-strictly
                class="full-width"
              />
              <p class="field-help">
                按实际票据张数填写，证明材料不计入。
              </p>
            </el-form-item>
          </div>
          <el-form-item
            v-if="!editorSourceInvoice"
            label="票据照片/文件"
            :error="editorFieldErrors?.receipts"
            class="expense-material-field"
            tabindex="-1"
          >
            <input
              ref="manualReceiptInput"
              data-testid="manual-receipt-input"
              hidden
              type="file"
              :accept="props.mobile ? undefined : '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf'"
              multiple
              :disabled="Boolean(durableActionDisabledReason)"
              @change="onManualReceiptSelection"
            >
            <ExpenseFileSelect
              v-model="editor.receiptAttachmentFileIds"
              label="票据材料"
              :options="editorReceiptOptions"
              :disabled="props.readonly || batchActive"
              :preview-loading="previewLoading"
              :preview-open="preview.visible"
              :mobile="props.mobile"
              :multiple-limit="MAX_EXPENSE_MATERIALS_PER_KIND"
              placeholder="选择已上传的票据"
              search-placeholder="按文件名查找票据"
              @preview="openMaterialPreview"
            />
            <el-tooltip
              :disabled="props.mobile || !hasFailedManualReceiptUploads"
              :content="uploadFailureTooltip"
              :trigger="['hover', 'focus']"
              :show-after="250"
              placement="top"
            >
              <span
                class="receipt-field-upload field-upload-trigger"
                :tabindex="!props.mobile && hasFailedManualReceiptUploads ? 0 : undefined"
              >
                <el-button
                  :type="hasFailedManualReceiptUploads ? 'default' : 'primary'"
                  plain
                  :disabled="Boolean(manualReceiptUploadReason)"
                  :aria-describedby="manualReceiptUploadReason ? receiptUploadHintId : undefined"
                  data-testid="manual-receipt-upload"
                  @click="chooseManualReceiptFiles"
                >
                  上传票据
                </el-button>
              </span>
            </el-tooltip>
            <p
              v-if="manualReceiptUploadReason"
              :id="receiptUploadHintId"
              class="field-help"
            >
              {{ manualReceiptUploadReason }}
            </p>
            <EditorUploadRejection
              v-if="activeEditorRejection?.target.manualReceiptTarget"
              :label="activeEditorRejection.label"
              :files="activeEditorRejection.files"
              @dismiss="dismissEditorUploadRejection"
            />
            <ExpenseUploadBatch
              label="本批票据上传结果"
              :entries="manualReceiptBatchEntries"
              :disabled="durableBusy"
              failure-test-id="editor-receipt-upload-failure"
              @retry="retryFailedBatchUpload"
              @remove="removeFailedBatchFile"
            />
            <p class="field-help">
              请分别上传票据原件，金额需手填。
            </p>
          </el-form-item>
        </template>
        <template v-if="editorShowsItinerary">
          <el-form-item
            label="对应行程单（必填）"
            :error="editorFieldErrors?.itinerary"
            class="expense-material-field"
            tabindex="-1"
          >
            <ItineraryPickerActions
              class="itinerary-field-actions"
              editor
              :mobile="props.mobile"
              :match-disabled="itineraryMatchDisabled"
              :upload-disabled="Boolean(itineraryUploadReason)"
              :uploading="uploadingEditorItinerary"
              :upload-hint-id="itineraryUploadReason ? itineraryUploadHintId : undefined"
              :upload-failure-tooltip="failedItineraryUploads.length ? uploadFailureTooltip : undefined"
              @match="previewItineraryMatch"
              @upload="chooseItineraryFiles"
            />
            <div
              v-if="editorVisible && (editorItineraryOptions.length || editor.itineraryFileIds.length)"
              class="itinerary-field-selection"
            >
              <ProofMaterialList
                ref="editorItineraryList"
                v-model:search="editorItinerarySearch"
                v-model:revealed-match="editorRevealedItinerary"
                :model-value="editor.itineraryFileIds"
                :files="editorItineraryFiles"
                :itinerary-options="editorItineraryOptions"
                :disabled="props.readonly || batchActive"
                :mobile="props.mobile"
                :preview-loading="previewLoading"
                label="行程单"
                clear-selection
                keep-search-height
                @update:model-value="chooseEditorItineraries"
                @preview="openMaterialPreview"
              />
            </div>
            <p
              v-if="itineraryUploadReason"
              :id="itineraryUploadHintId"
              class="field-help"
            >
              {{ itineraryUploadReason }}
            </p>
            <p
              v-else-if="!editorItineraryOptions.length"
              class="field-help"
            >
              还没有可关联的行程单，请先上传。
            </p>
            <EditorUploadRejection
              v-if="activeEditorRejection && activeEditorRejection.target.itineraryEditorRevision !== undefined"
              :label="activeEditorRejection.label"
              :files="activeEditorRejection.files"
              @dismiss="dismissEditorUploadRejection"
            />
            <ExpenseUploadBatch
              v-if="itineraryBatchEditorRevision === editorRevision || editorItineraryUploads.some(isDuplicateUpload)"
              label="本批行程单上传结果"
              :entries="editorItineraryUploads"
              :disabled="durableBusy"
              @retry="retryFailedBatchUpload"
              @remove="removeFailedBatchFile"
            />
            <template v-else>
              <ActionableAlert
                v-for="entry in failedItineraryUploads"
                :key="entry.key"
                :message="`行程单上传失败，${entry.error ?? '请重试上传'}`"
                omit-retry-hint
                class="itinerary-upload-error batch-file--upload-failed"
                tabindex="-1"
              >
                <template #context>
                  <span class="itinerary-upload-error__filename">{{ entry.name }}</span>
                </template>
                <template #actions>
                  <PendingActionButton
                    class="upload-failure-action"
                    type="primary"
                    plain
                    size="small"
                    :busy="entry.status === 'uploading'"
                    :disabled="durableBusy"
                    @click="retryFailedBatchUpload(entry, $event)"
                  >
                    重试上传
                  </PendingActionButton>
                  <el-button
                    class="upload-failure-action"
                    type="danger"
                    plain
                    size="small"
                    :disabled="durableBusy"
                    @click="removeFailedBatchFile(entry, $event)"
                  >
                    移除
                  </el-button>
                </template>
              </ActionableAlert>
            </template>
          </el-form-item>
        </template>
        <el-form-item
          v-if="editorExpress"
          label="运单明细（可选）"
        >
          <el-select
            v-model="editor.waybillFileIds"
            multiple
            :multiple-limit="MAX_EXPENSE_MATERIALS_PER_KIND"
            clearable
            class="full-width"
            placeholder="选择已上传的运单明细"
          >
            <el-option
              v-for="file in waybillOptions"
              :key="file.id"
              :label="file.name"
              :value="file.id"
            />
          </el-select>
          <p class="field-help">
            关联运单后，请在本笔费用附上对应发票。
          </p>
        </el-form-item>
        <el-form-item
          v-if="(editorCategory === 'lodging' || editor.hotelBillFileIds.length)"
          label="住宿明细"
        >
          <el-select
            v-model="editor.hotelBillFileIds"
            multiple
            :multiple-limit="MAX_EXPENSE_MATERIALS_PER_KIND"
            clearable
            class="full-width"
            placeholder="选择已上传的住宿明细"
          >
            <el-option
              v-for="file in hotelBillOptions"
              :key="file.id"
              :label="file.name"
              :value="file.id"
            />
          </el-select>
          <p class="field-help">
            每笔住宿都须关联住宿明细，可选多份或与其他住宿费用共用；单张票据超过 500 元另须付款凭证。
          </p>
        </el-form-item>
        <el-form-item
          v-if="editorNeedsPaymentProof || editor.paymentProofFileIds.length || canAddOptionalPaymentProof"
          label="付款凭证"
        >
          <el-select
            v-model="editor.paymentProofFileIds"
            multiple
            :multiple-limit="MAX_EXPENSE_MATERIALS_PER_KIND"
            class="full-width"
            placeholder="选择已上传的付款凭证"
          >
            <el-option
              v-for="file in paymentProofOptions"
              :key="file.id"
              :label="file.name"
              :value="file.id"
            />
          </el-select>
          <p
            v-if="editorNeedsPaymentProof"
            class="field-help"
          >
            {{ editorRailCategory
              ? '原票识别为非铁路票据，请核对费用类别或关联付款凭证。'
              : '单张票据超过 500 元须附付款凭证。' }}
          </p>
        </el-form-item>
        <ActionableAlert
          v-if="editorSaveError"
          :message="editorSaveError"
          omit-retry-hint
        />
      </el-form>
    </ExpenseReceiptReviewLayout>
    <template #footer>
      <el-button @click="editorVisible = false">
        取消
      </el-button>
      <el-button
        ref="editorSaveButton"
        type="primary"
        :disabled="props.readonly || batchActive"
        @click="saveItem"
      >
        保存
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.reimbursement-card {
  --expense-desktop-action-width: 56.5px;
  --expense-desktop-action-gap: 8px;
}
.reimbursement-card--mobile {
  --expense-mobile-card-action-width: 64px;
  --expense-mobile-card-action-height: 44px;
}
.proof-association-menu { max-width: min(480px, calc(100vw - 32px)); }
.proof-association-menu :deep(.el-dropdown-menu__item) { white-space: normal; overflow-wrap: anywhere; }
.reimbursement-card--submitted :deep(.expense-materials .material-actions),
.reimbursement-card--submitted :deep(.expense-materials .material-needed) { display: none; }
.reimbursement-card--submitted :is(.expense-section-heading, .expense-table):first-child,
.reimbursement-card--submitted .expense-table--hidden:first-child + .expense-mobile-list { margin-top: 0; }
.receipt-upload-button { min-width: 148px; }
.expense-table.expense-table--hidden { display: none; }
.expense-table {
  width: 100%;
  max-width: 100%;
  margin-top: 12px;
}
.expense-table :deep(.el-table__cell) { vertical-align: top; }
.expense-table :deep(.el-table__row:is(:hover, .hover-row)) {
  --expense-reference-color: var(--expense-reference-on-tint);
}
.expense-table :deep(.cell) {
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
}
.expense-summary-cell {
  display: grid;
  justify-items: end;
  gap: 5px;
  white-space: normal;
}
.expense-summary-cell > strong {
  color: var(--expense-amount-color);
  font-size: var(--expense-font-size-emphasis);
  white-space: nowrap;
}
.expense-summary-cell > span {
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
  white-space: nowrap;
}
.expense-summary-cell .receipt-meta { max-width: 150px; line-height: 1.45; }
.expense-summary-cell .field-error { display: block; margin-top: 3px; }
.receipt-actions {
  align-items: center;
  gap: 8px;
}
.receipt-actions :deep(.el-button) {
  margin: 0;
}
.receipt-file-actions { display: contents; }
.receipt-actions :deep(.material-recognition-retry[aria-busy='true'])::after { inset-inline-start: 1px; }
.expense-section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 34px;
  margin-top: 20px;
  padding: 4px 12px;
  border-radius: 8px;
  background: var(--expense-list-background);
}
.expense-section-heading--neutral { background: var(--expense-section-heading-background); }
.expense-section-heading--warning { background: var(--el-color-warning-light-9); }
.expense-section-heading > strong { font-size: var(--expense-font-size-emphasis); }
.expense-section-heading > span {
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
  white-space: nowrap;
}
.expense-section-heading--warning > span { color: var(--expense-warning-text-color); }
.expense-section-heading + :is(.receipt-list, .expense-table),
.expense-section-heading + .expense-table + .expense-mobile-list { margin-top: 8px; }
.expense-section-heading + .expense-table + .expense-mobile-list {
  padding: 0;
  border: 0;
  background: transparent;
}
.receipt-list { gap: 12px; }
.receipt-list__description { margin: 0; padding-inline: 12px; }
@container expense-card (width >= 765px) {
  .receipt-list:not(.receipt-list--mobile) { gap: 0; }
  .receipt-list:not(.receipt-list--mobile) .receipt-row {
    padding: 10px 12px;
    border: 0;
    border-bottom: 1px solid var(--el-border-color-lighter);
    border-radius: 0;
  }
  .receipt-list:not(.receipt-list--mobile) .receipt-main { display: grid; gap: 4px; }
  .receipt-list:not(.receipt-list--mobile) .receipt-main > p { margin: 0; }
  .receipt-list:not(.receipt-list--mobile) .receipt-actions {
    max-width: 48%;
    column-gap: var(--expense-desktop-action-gap);
  }
  .receipt-list:not(.receipt-list--mobile) .receipt-file-actions {
    display: grid;
    grid-template-columns: repeat(2, var(--expense-desktop-action-width));
    column-gap: var(--expense-desktop-action-gap);
  }
  .receipt-list:not(.receipt-list--mobile) .receipt-file-actions > :deep(.el-button) {
    width: 100%;
    min-width: 0;
    padding-inline: 4px;
  }
}
.receipt-tags { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
.receipt-submit-impact { color: var(--expense-warning-text-color); font-size: var(--expense-font-size-supporting); }
.receipt-submit-impact--error { color: var(--expense-error-text-color); }
.expense-item-card__description {
  color: var(--el-text-color-primary);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.expense-item-card__description--empty {
  color: var(--expense-supporting-text-color);
}
.expense-item-card__materials--desktop {
  display: grid;
  gap: 4px;
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px solid var(--el-border-color-lighter);
}
.expense-item-card__materials--desktop :deep(.expense-material-group) { gap: 4px; }
.expense-item-card__materials--desktop :deep(.expense-material-group + .expense-material-group) { padding-top: 6px; }
.expense-item-card__materials--desktop :deep(.expense-source-materials) {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
}
.expense-item-card__materials--desktop :deep(.expense-source-materials .expense-material-file) { flex: 1 1 200px; }
.expense-item-card__materials--desktop :deep(.expense-material-file) {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px 8px;
}
.expense-item-card__materials--desktop :deep(.expense-material-file + .expense-material-file) { padding-top: 4px; }
.expense-item-card__materials--desktop :deep(.material-actions) { flex: none; gap: 4px 6px; margin-left: auto; justify-content: flex-end; }
.expense-item-card__materials :deep(.material-associate-button) { inline-size: 8em; }
.expense-item-card__materials--desktop :deep(.expense-material-group__actions) { margin-left: auto; justify-content: flex-end; }
.expense-item-card__materials--desktop :deep(.linked-proof-summary) { flex-basis: 100%; order: 1; }
.expense-item-card__materials--desktop :deep(.expense-materials) { gap: 6px; margin-top: 0; padding-top: 6px; }
.expense-item-card__materials--desktop > :deep(.expense-materials:first-child) { padding-top: 0; border-top: 0; }
.expense-mobile-list {
  display: none;
  gap: 12px;
  margin-top: 12px;
  padding: 14px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 14px;
  background: var(--expense-list-background);
}
.expense-mobile-list.expense-mobile-list--active { display: grid; }
.reimbursement-card > :deep(.el-card__body) { container: expense-card / inline-size; }
/* Switch before the minimum widths of the five expense columns overflow. */
@container expense-card (width < 765px) {
  .expense-table { display: none; }
  .expense-mobile-list { display: grid; }
}
.expense-mobile-list .expense-mobile-card {
  padding: 14px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 12px;
  background: var(--el-color-white);
  box-shadow: 0 2px 8px rgba(var(--expense-ink-rgb), 0.04);
}
.expense-mobile-list .mobile-expense-heading {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 4px 12px;
}
.expense-mobile-list .mobile-expense-amount-group { min-width: 0; text-align: right; }
.expense-mobile-list .mobile-expense-amount-group :deep(.expense-review-hints) { max-width: 150px; }
.expense-mobile-list .mobile-expense-amount {
  color: var(--expense-amount-color);
  font-size: 18px;
  font-weight: 700;
  white-space: nowrap;
}
.expense-mobile-list .expense-mobile-card p {
  margin: 8px 0 0;
  color: var(--expense-supporting-text-color);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.expense-mobile-list .mobile-expense-meta {
  grid-column: 1 / -1;
  margin-top: 2px;
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
}
.expense-mobile-list .expense-item-card__description {
  margin-top: 12px;
  color: var(--el-text-color-regular);
}
.expense-mobile-list .expense-item-card__notice {
  padding: 9px 11px;
  border-radius: 8px;
  background: var(--el-color-warning-light-9);
  color: var(--expense-warning-text-color);
  font-size: var(--expense-font-size-supporting);
}
.expense-mobile-list .expense-item-card__materials {
  --expense-reference-color: var(--expense-reference-on-tint);
  display: grid;
  gap: 9px;
  margin-top: 13px;
  padding: 11px 12px;
  border-radius: 10px;
  background: var(--expense-panel-background);
}
.expense-mobile-list .expense-item-card__materials :deep(.el-button) {
  margin-left: 0;
  min-height: 34px;
  padding-inline: 10px;
}
.reimbursement-card--mobile .expense-item-card__materials :deep(:is(.material-associate-button, .material-actions .el-button)) {
  min-height: 40px;
  padding-inline: 12px;
  font-size: var(--expense-font-size-body);
}
.reimbursement-card--mobile .expense-item-card__materials :deep(.material-associate-button) { inline-size: 112px; }
.receipt-list--mobile .receipt-row--mobile {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-items: stretch;
  gap: 12px;
  padding: 14px;
  border-radius: 12px;
  background: var(--el-color-white);
  box-shadow: 0 2px 8px rgba(var(--expense-ink-rgb), 0.04);
}
.receipt-list--mobile .receipt-name-line {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 8px;
}
.receipt-list--mobile .receipt-file-preview-link {
  min-width: 0;
  line-height: 1.45;
}
.receipt-list--mobile .receipt-file-preview-name {
  display: -webkit-box;
  min-width: 0;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.receipt-list--mobile .receipt-tags {
  justify-content: flex-end;
  max-width: 132px;
}
.reimbursement-card--submitted .receipt-list--mobile .receipt-tags { max-width: 156px; }
.receipt-list--mobile .receipt-meta { display: block; margin-top: 7px; font-size: var(--expense-font-size-supporting); }
.receipt-list--mobile .receipt-main > p { margin: 8px 0 0; line-height: 1.55; }
.receipt-list--mobile .receipt-guidance {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--el-color-warning-light-9);
  color: var(--expense-warning-text-color);
}
.receipt-list--mobile .receipt-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  width: 100%;
  margin-top: 0;
  padding-top: 12px;
  border-top: 1px solid var(--el-fill-color);
}
.receipt-list--mobile .receipt-actions :deep(.el-button) {
  flex: 0 0 auto;
  max-width: 100%;
  min-height: var(--expense-mobile-card-action-height);
  margin: 0;
  padding-inline: 12px;
}
.receipt-list--mobile .receipt-actions :deep(:is(.receipt-action--edit, .receipt-action--delete)) {
  min-width: var(--expense-mobile-card-action-width);
}
.receipt-list--mobile .receipt-file-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  max-width: 100%;
  gap: 8px;
}
.receipt-row--association { container: association-material / inline-size; }
.receipt-row--association .receipt-actions { justify-content: flex-end; }
.receipt-row--association .receipt-actions :deep(.el-button),
.receipt-row--association .receipt-actions :deep(.el-dropdown) {
  flex: 0 0 auto;
  width: auto;
  max-width: 100%;
}
@container association-material (width < 280px) {
  .receipt-row--association .receipt-file-actions {
    display: flex;
    flex: 0 0 100%;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
  }
  .receipt-list--mobile .receipt-row--association .receipt-name-line { grid-template-columns: minmax(0, 1fr); }
  .receipt-list--mobile .receipt-row--association .receipt-file-preview-name { display: block; overflow-wrap: anywhere; }
  .receipt-list--mobile .receipt-row--association .receipt-tags { justify-content: flex-start; max-width: none; }
}
.expense-editor-form { container: expense-editor / inline-size; }
.expense-editor-basics { display: grid; grid-template-columns: minmax(0, 1fr); }
.expense-editor-basics :deep(.el-date-editor) { width: 100%; }
@container expense-editor (min-width: 360px) {
  .expense-editor-form:not(.expense-editor-form--mobile) .expense-editor-basics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    column-gap: 16px;
  }
}
.expense-editor-form--mobile .trip-grid { grid-template-columns: minmax(0, 1fr); gap: 0; }
.expense-editor-form--mobile :deep(.el-input-number) { width: 100%; }
.card-header--mobile {
  display: grid;
  grid-template-areas:
    "heading heading clear"
    "manual upload upload";
  grid-template-columns: minmax(0, 1fr) minmax(0, .55fr) minmax(0, .8fr);
  align-items: center;
  gap: 12px 8px;
}
.reimbursement-card:not(.reimbursement-card--mobile) .receipt-header-actions { margin-inline-start: auto; justify-content: flex-end; }
.card-header--mobile .receipt-card-heading { grid-area: heading; }
.card-header--mobile .action-help { grid-column: 1 / -1; text-align: left; }
.receipt-header-actions--mobile { display: contents; }
.receipt-header-actions--mobile .manual-item-button,
.receipt-header-actions--mobile .mobile-upload-button { width: 100%; min-height: 44px; padding-inline: 8px; }
.receipt-header-actions--mobile .mobile-upload-button { grid-area: upload; }
.receipt-header-actions--mobile .manual-item-button { grid-area: manual; }
.receipt-header-actions--mobile .clear-files-button { grid-area: clear; justify-self: end; width: auto; min-height: 32px; }
.expense-date { white-space: nowrap; }
.pending-uploads-notice {
  margin-bottom: 14px;
  padding: 12px 14px;
  border: 1px solid var(--el-color-warning-light-7);
  border-radius: 10px;
  background: var(--el-color-warning-light-9);
  font-size: var(--expense-font-size-supporting);
  line-height: 1.6;
}
.pending-uploads-details { flex: 1 1 220px; min-width: 0; }
.pending-uploads-heading { display: flex; align-items: center; gap: 8px; color: var(--expense-warning-text-color); font-size: var(--expense-font-size-body); }
.pending-uploads-details ul { margin: 4px 0 0; padding-left: 20px; overflow-wrap: anywhere; }
.pending-uploads-details p { margin: 4px 0 0; color: var(--expense-supporting-text-color); }
.pending-uploads-refresh {
  margin-left: auto;
  min-height: 36px;
  font-weight: 600;
}
.reimbursement-card--mobile .pending-uploads-refresh { min-height: 44px; }
.reimbursement-card--mobile :deep(.el-card__header) { padding: 16px; }
.reimbursement-card--mobile :deep(.el-card__body) { padding: 16px; }
.reimbursement-card--mobile .section-note {
  display: block;
  margin: 4px 0 0;
  font-size: var(--expense-font-size-meta);
  line-height: 1.45;
}
.upload-guidance:not(.upload-guidance--mobile) :deep(.el-alert__content) { flex: 1; min-width: 0; }
.upload-guidance + .category-load-error { margin-top: 12px; }
.upload-guidance-heading { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 16px; }
.receipt-drop-tip { color: var(--expense-info-text-color); font-size: var(--expense-font-size-supporting); font-weight: 600; }
.receipt-drop-tip span { border-bottom: 1px solid currentColor; }
.receipt-drop-active { border-color: var(--el-color-primary-light-3); box-shadow: 0 0 0 2px var(--el-color-primary-light-7); }
.upload-guidance--mobile :deep(.el-alert__content) { min-width: 0; }
.upload-guidance--mobile :deep(.el-alert__title) { font-size: var(--expense-font-size-body); }
.upload-guidance--mobile :deep(.el-alert__description) { margin-top: 2px; line-height: 1.5; }
.batch-progress { margin-top: 16px; }
.batch-progress .batch-progress-heading { margin: 0; column-gap: 6px; }
.batch-progress-heading--active { background: var(--el-color-primary-light-9); }
.batch-progress-heading--active .batch-progress-title { color: var(--expense-info-text-color); }
.batch-progress-title, .batch-progress-summary {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
}
.batch-progress-title { white-space: nowrap; }
.batch-progress-summary { font-variant-numeric: tabular-nums; }
.batch-progress-spinner {
  display: inline-block;
  flex: 0 0 12px;
  height: 12px;
  border: 1.5px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: batch-progress-spin 900ms linear infinite;
}
@keyframes batch-progress-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .batch-progress-spinner { animation: none; } }
.batch-progress-stages {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: center;
  column-gap: 14px;
  min-block-size: 44px;
  padding: 6px 12px 8px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  font-size: var(--expense-font-size-supporting);
  color: var(--expense-supporting-text-color);
}
.batch-progress-stage-label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  line-height: 18px;
  margin-bottom: 4px;
}
.batch-progress-stage-label strong {
  color: var(--expense-emphasis-text-color);
  font-variant-numeric: tabular-nums;
}
.batch-progress-outcome { color: var(--expense-supporting-text-color); }
.batch-progress-outcome-attention { color: var(--expense-warning-text-color); }
.batch-progress-outcome--short { display: none; }
@container expense-card (width < 330px) {
  .batch-progress-outcome--full { display: none; }
  .batch-progress-outcome--short { display: inline; }
}
.reimbursement-card--mobile .batch-progress-stages { padding-inline-end: 15px; }
.batch-progress-skipped {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px 12px;
  margin: 0;
  padding: 6px 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
  text-align: end;
}
.batch-progress-row {
  min-width: 0;
  padding: 10px 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.batch-progress-row:focus-visible,
.batch-progress:focus-visible {
  outline: 2px solid var(--expense-action-color);
  outline-offset: -2px;
}
.batch-progress-line {
  display: grid;
  align-items: start;
  grid-template-columns: minmax(0, 1fr) minmax(64px, max-content);
  gap: 10px;
  font-size: var(--expense-font-size-body);
  line-height: 1.5;
}
.batch-progress-name { overflow-wrap: anywhere; }
.batch-progress-status {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: 4px 8px;
}
.batch-progress-status :deep(.el-button) { margin: 0; }
.reimbursement-card--mobile .batch-progress-status :deep(.el-button) { min-height: 36px; }
@container expense-card (width < 330px) {
  .batch-progress-status { flex-direction: column; align-items: flex-end; }
}
.batch-progress-recovery {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 6px;
}
.batch-progress-recovery > p {
  flex: 1 1 200px;
  margin: 0;
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
  overflow-wrap: anywhere;
}
.batch-progress-actions { display: flex; gap: 8px; }
.batch-progress-actions :deep(.el-button) { margin: 0; }
.batch-progress-actions--upload :deep(.el-button) { inline-size: 72px; }
.reimbursement-card--mobile .batch-progress-title { font-size: var(--expense-font-size-body); }
.reimbursement-card--mobile .batch-progress-summary { gap: 6px; }
/* Align with the material card's 14px padding and 1px border. */
.reimbursement-card--mobile :is(.batch-progress-row, .batch-progress-skipped) { padding-inline-end: 15px; }
.reimbursement-card--mobile .batch-progress-actions :deep(.el-button) { min-height: 36px; }

@media (max-width: 640px) {
  .receipt-header-actions > .el-button + .el-button { margin-left: 0; }
}

.receipt-list .receipt-row.receipt-row--recognition-failed {
  container: material-file / inline-size;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
}
.receipt-row--recognition-failed > .receipt-main { grid-area: 1 / 1; }
.receipt-list .receipt-row--recognition-failed > .receipt-actions {
  grid-area: 1 / 2;
  justify-self: end;
  justify-content: flex-end;
  width: auto;
  max-width: 100%;
  margin: 0;
  padding: 0;
  border: 0;
}
.receipt-row--recognition-failed.receipt-row--mobile .receipt-name-line {
  display: flex;
  flex-wrap: wrap;
}
@container material-file (width < 560px) {
  .receipt-row--recognition-failed > .receipt-main { grid-column: 1 / -1; }
  .receipt-list .receipt-row--recognition-failed > .receipt-actions { grid-area: 2 / 1 / auto / -1; }
  .receipt-list--mobile .receipt-row--recognition-failed > .receipt-actions {
    width: 100%;
  }
}


.expense-material-field:has(:is(.receipt-field-upload, .itinerary-field-actions)) {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px 12px;
  align-items: center;
}
.expense-material-field:has(:is(.receipt-field-upload, .itinerary-field-actions)) > :deep(.el-form-item__label) {
  grid-area: 1 / 1;
  margin: 0;
  padding: 0;
  height: auto;
  line-height: 1.4;
}
.expense-material-field:has(:is(.receipt-field-upload, .itinerary-field-actions)) > :deep(.el-form-item__content) {
  display: contents;
}
.expense-material-field:has(:is(.receipt-field-upload, .itinerary-field-actions))
  > :deep(.el-form-item__content > :not(.receipt-field-upload, .itinerary-field-actions)) {
  grid-column: 1 / -1;
  min-width: 0;
}
.expense-material-field .receipt-field-upload,
.expense-material-field .itinerary-field-actions {
  grid-area: 1 / 2;
  width: auto;
  margin: 0;
  justify-self: end;
}
.expense-material-field .field-help { margin: 0; }
.itinerary-field-selection {
  --proof-list-max-height: min(320px, 48dvh);
  --proof-list-overscroll-y: auto;
}
.field-upload-trigger { display: inline-flex; }
.field-upload-trigger[tabindex='0'] :deep(.el-button:disabled) { pointer-events: none; }
.field-upload-trigger:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
  border-radius: var(--el-border-radius-base);
}
.expense-editor-form--mobile .field-upload-trigger :deep(.el-button) { min-height: 44px; }
@container expense-editor (width < 372px) {
  .expense-material-field .itinerary-field-actions {
    grid-area: 2 / 1 / auto / -1;
  }
}
@container expense-editor (width < 228px) {
  .expense-material-field:has(:is(.receipt-field-upload, .itinerary-field-actions)) {
    grid-template-columns: minmax(0, 1fr);
  }
  .expense-material-field :is(.receipt-field-upload, .itinerary-field-actions) {
    grid-area: 2 / 1;
  }
}
.itinerary-upload-error { margin: 4px 0 8px; }
.itinerary-upload-error__filename {
  display: block;
  margin-bottom: 2px;
  color: var(--el-text-color-regular);
  font-size: var(--expense-font-size-supporting);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.expense-welfare-options :deep(.el-radio-button__inner) {
  border-block: var(--el-border);
  border-inline-end: var(--el-border);
  outline: none;
}
.expense-welfare-options :deep(.el-radio-button:first-child .el-radio-button__inner) {
  border-inline-start: var(--el-border);
}
.expense-welfare-options :deep(.el-radio-button + .el-radio-button .el-radio-button__inner) {
  border-inline-start: 0;
}
.expense-welfare-options :deep(.el-radio-button__original-radio:focus-visible + .el-radio-button__inner) {
  outline: 2px solid var(--expense-info-text-color);
  outline-offset: -2px;
}
</style>
