import { computed, ref } from 'vue'
import { type ProofKind } from '../useExpenseMaterialPicker'
import {
  isDuplicateUpload,
  proofLimitMessage,
  showsUploadFailure,
  type DurableSelectionOptions,
  type ManualReceiptTarget,
} from './materialUploadBatch'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { MAX_EXPENSE_MATERIALS_PER_KIND, isActiveProof } from '@/utils/expenseProofs'
import { shortNotice } from '@/utils/shortNotice'
import { type EditorUploads } from './useMaterialUploads'
import { type ExpenseItemForm } from './useExpenseItemForm'

/** Native file pickers may return after their expense or dialog has changed. */
export function useExpenseEditorUploads(form: ExpenseItemForm, uploads: EditorUploads) {
  const drafts = useReimbursementDraftStore()
  const {
    editor, editorVisible, editorRevision, editorShowsItinerary, materialPicker, hasFailedManualReceiptUploads,
    manualReceiptLimitMessage, acceptsManualReceiptTarget,
  } = form
  const { kind: proofPickerKind, visible: proofPickerVisible } = materialPicker.proof
  const chooseEditorItineraries = materialPicker.itinerary.choose
  const {
    batchActive, batchFiles, durableActionDisabledReason, receiptUploadDisabledReason,
    onDurableSelection, processDurableFiles, readableOperationError,
  } = uploads
  const durableItineraryInput = ref<HTMLInputElement | null>(null)
  const proofInputs = new Map<ProofKind, HTMLInputElement>()
  function bindProofInput(kind: ProofKind, element: unknown): void {
    if (element instanceof HTMLInputElement) proofInputs.set(kind, element)
    else proofInputs.delete(kind)
  }

  const manualReceiptInput = ref<HTMLInputElement | null>(null)
  const manualReceiptTarget = ref<ManualReceiptTarget | null>(null)
  const uploadFailureHint = '处理完失败文件后可继续上传。'
  const editorItineraryUploads = computed(() => batchFiles.value.filter(entry =>
    entry.itineraryEditorRevision === editorRevision.value))
  const failedItineraryUploads = computed(() => editorItineraryUploads.value.filter(showsUploadFailure))
  const uploadingEditorItinerary = computed(() => batchActive.value && editorItineraryUploads.value.some(entry =>
    ['queued', 'uploading', 'uploaded', 'recognizing'].includes(entry.status)))
  const proofPickerBatchEntries = computed(() => batchFiles.value.filter(entry =>
    entry.target && materialPicker.proof.isCurrentTarget(entry.target)))
  const proofPickerDuplicateCount = computed(() => proofPickerBatchEntries.value.filter(isDuplicateUpload).length)
  const proofPickerBatchRows = computed(() => proofPickerBatchEntries.value.filter(entry => !isDuplicateUpload(entry)))
  const proofUploadDisabledReason = computed(() => durableActionDisabledReason.value || receiptUploadDisabledReason.value)
  const manualReceiptUploadReason = computed(() => hasFailedManualReceiptUploads.value ? uploadFailureHint
    : proofUploadDisabledReason.value || (editor.receiptAttachmentFileIds.length >= MAX_EXPENSE_MATERIALS_PER_KIND
      ? manualReceiptLimitMessage : ''))
  const itineraryUploadReason = computed(() => failedItineraryUploads.value.length ? uploadFailureHint
    : proofUploadDisabledReason.value || (editor.itineraryFileIds.length >= MAX_EXPENSE_MATERIALS_PER_KIND
      ? `${proofLimitMessage('itinerary')}，取消勾选后可改选。` : ''))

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
    proofInputs.get(proofPickerKind.value)?.click()
  }

  async function onProofSelection(event: Event, kind: ProofKind): Promise<void> {
    const target = materialPicker.proof.consumeUpload(kind)
    if (!target) {
      (event.target as HTMLInputElement).value = ''
      return
    }
    await onDurableSelection(event, 'ATTACHMENT_ONLY', kind, false, { target })
  }

  function isCurrentEditorUpload({ manualReceiptTarget, itineraryEditorRevision, target }: DurableSelectionOptions): boolean {
    if (target) return proofPickerVisible.value && materialPicker.proof.isCurrentTarget(target)
    return editorVisible.value && (manualReceiptTarget
      ? acceptsManualReceiptTarget(manualReceiptTarget)
      : itineraryEditorRevision === editorRevision.value)
  }

  function preselectUploadedMaterials(
    files: ReimbursementDraftFile[],
    { manualReceiptTarget, target, itineraryEditorRevision }: DurableSelectionOptions,
  ): void {
    if (manualReceiptTarget) attachManualReceiptFiles(manualReceiptTarget, files)
    if (target) materialPicker.proof.preselectUploaded(target, files)
    preselectUploadedItineraries(itineraryEditorRevision, files)
  }

  function checkUpload(options: DurableSelectionOptions, retry: boolean): { error?: string; slots?: number } {
    const { manualReceiptTarget, target, manualItineraryAssociation, itineraryEditorRevision } = options
    if (manualReceiptTarget && retry) {
      if (manualReceiptTarget.draftId !== drafts.currentDraft?.id) {
        return { error: '报销表单已变化，请在当前手工费用中重新选择文件' }
      }
      if (acceptsManualReceiptTarget(manualReceiptTarget)
        && editor.receiptAttachmentFileIds.length >= MAX_EXPENSE_MATERIALS_PER_KIND) {
        return { error: `${manualReceiptLimitMessage}。请先取消一份关联，或移除此失败项。` }
      }
    }
    if (target && !materialPicker.proof.acceptsUploadTarget(target)) {
      return { error: '费用或报销表单已变化，请在当前费用下重新选择证明材料' }
    }
    // A retry after the picker closes can still save the original, but must not select it in a new picker.
    if (retry && target && !(proofPickerVisible.value && materialPicker.proof.isCurrentTarget(target))) return {}
    const slots = target ? materialPicker.proof.uploadSlots(target)
      : manualItineraryAssociation ? itineraryAssociationSlots(itineraryEditorRevision) : undefined
    return slots === 0 ? { error: proofLimitMessage(target?.kind ?? 'itinerary') } : { slots }
  }

  return {
    durableItineraryInput, bindProofInput, manualReceiptInput,
    onItinerarySelection, onProofSelection, onManualReceiptSelection,
    chooseItineraryFiles, chooseManualReceiptFiles, chooseProofFiles,
    manualReceiptUploadReason, itineraryUploadReason, proofUploadDisabledReason,
    editorItineraryUploads, failedItineraryUploads, uploadingEditorItinerary,
    proofPickerBatchEntries, proofPickerDuplicateCount, proofPickerBatchRows,
    targets: { checkUpload, isCurrentEditorUpload, preselectUploadedMaterials, finishItineraryUpload: materialPicker.itinerary.finishUpload },
  }
}
