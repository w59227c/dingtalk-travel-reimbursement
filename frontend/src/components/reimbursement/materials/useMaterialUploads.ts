import { attachmentKindLabels } from '@/utils/materialKinds'
import { computed, nextTick, ref } from 'vue'
import { materialUploadNeedsOcr, needsLocalUploadAction, type BatchFile, type DurableSelectionOptions, type EditorUploadTargets } from './materialUploadBatch'
import { apiErrorCode, apiErrorMessage, withRequestId, splitRequestError } from '@/api/errors'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ReimbursementAttachmentKind, ReimbursementDraftFile } from '@/types/reimbursements'
import { exceedsReceiptSize, formatFileSize, oversizedUploadReason } from '@/utils/receiptFiles'
import {
  captureVerticalScroll,
  firstVisibleDialogAction,
  keepActionVisible,
  restoreFocusAfterRowRemoval,
  workspaceViewport,
} from '@/utils/visibleAction'
import { shortNotice } from '@/utils/shortNotice'
import { type MaterialOperations, type MaterialCardProps, type DurableOperationScope } from './useMaterialOperations'
import { type MaterialRecognition } from './useMaterialRecognition'
import { type MaterialDialogFeedback } from './useMaterialDialogFeedback'
import { focusMaterialDestination } from './expenseMaterialFocus'

export type EditorUploads = ReturnType<typeof useMaterialUploads>['editorUploads']

/** Keep failed selections across batches. Only synchronize selections back into the editor that opened them. */
export function useMaterialUploads(
  props: MaterialCardProps, operations: MaterialOperations, recognition: MaterialRecognition,
  feedback: MaterialDialogFeedback, targets: () => EditorUploadTargets | undefined,
) {
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const {
    batchFiles, batchPhase, batchActive, retryingBatchFile, durableBusy, beginDurableOperation,
    acceptsDurableOperation, finishDurableOperation, readableOperationError,
  } = operations
  const {
    durableActionDisabledReason, matchesUploadFailure, recognizeBatchEntry, settlePendingRecognitions,
    publishRecognizedExpense, receiptUploadDisabledReason,
  } = recognition
  const { materialDialogOpen, notifyMaterialResult } = feedback
  type RejectedEditorFile = { name: string; reason: string }
  const editorUploadRejection = ref<{ label: string; files: RejectedEditorFile[]; target: EditorUploadTarget }>()
  const activeEditorRejection = computed(() => {
    const rejection = editorUploadRejection.value
    return rejection && isCurrentEditorUpload(rejection.target) ? rejection : undefined
  })
  const itineraryBatchEditorRevision = ref<number | null>(null)

  function isCurrentEditorUpload(options: DurableSelectionOptions): boolean {
    return targets()?.isCurrentEditorUpload(options) ?? false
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

  async function uploadBatchEntry(
    entry: BatchFile, scope: DurableOperationScope, pipelineId?: number,
  ): Promise<ReimbursementDraftFile | null> {
    if (!entry.source) return null
    entry.status = 'uploading'
    const { file, draftId } = await drafts.uploadFile(
      entry.source, entry.role, entry.attachmentKind, entry.autoClassify, pipelineId,
      entry.manualItineraryAssociation, entry.uploadOperationId,
    )
    if (draftId !== scope.draftId || !acceptsDurableOperation(scope, pipelineId)) return null
    recognition.clearError(file.id)
    entry.error = undefined
    entry.uploaded = file
    entry.source = undefined
    entry.status = materialUploadNeedsOcr(entry) ? 'uploaded' : 'done'
    return file
  }

  function recordBatchUploadFailure(entry: BatchFile, error: unknown): RejectedEditorFile | undefined {
    if (entry.uploaded) return
    const code = apiErrorCode(error)
    const limits = expense.receiptUploadLimits
    const reason = code === 'FILE_TOO_LARGE' ? oversizedUploadReason(limits) : uploadRejectionReasons[code ?? '']
    const storageLimit = code === 'REIMBURSEMENT_DRAFT_STORAGE_LIMIT'
    const message = apiErrorMessage(error, '文件上传失败，请重试')
    if ((reason || storageLimit) && !drafts.revisionConflict
      && drafts.mutationError.replace(/；已同步报销内容最新状态$/u, '') === message) {
      drafts.mutationError = ''
    }
    if (reason) {
      entry.status = 'rejected'
      entry.source = undefined
      entry.error = editorUploadLabel(entry) ? undefined : withRequestId(reason, splitRequestError(message).requestId)
      return { name: entry.name, reason }
    }
    if (code === 'REIMBURSEMENT_FILE_DUPLICATE') {
      entry.status = 'skipped'
      entry.source = undefined
      entry.error = undefined
    } else {
      entry.status = 'failed'
      entry.error = storageLimit
        ? `本单文件总量超过 ${formatFileSize(limits.maxSessionBytes)}，请删除不需要的已上传文件后重试，或改选较小的文件`
        : message
    }
  }

  async function onDurableSelection(
    event: Event,
    attachmentKind: ReimbursementAttachmentKind,
    autoClassify: boolean,
    options: DurableSelectionOptions = {},
  ): Promise<void> {
    const input = event.target as HTMLInputElement
    const files = [...(input.files ?? [])]
    input.value = ''
    await processDurableFiles(files, attachmentKind, autoClassify, options)
  }

  async function processDurableFiles(
    files: File[],
    attachmentKind: ReimbursementAttachmentKind,
    autoClassify: boolean,
    options: DurableSelectionOptions = {},
  ): Promise<void> {
    const { manualReceiptTarget: manualTarget, manualItineraryAssociation, target } = options
    if (props.readonly || !files.length || durableBusy.value) return
    const validation = targets()?.checkUpload(options, false)
    if (validation?.error) {
      shortNotice.warning(validation.error)
      return
    }
    let proofSlots = validation?.slots
    const uploadLabel = editorUploadLabel(options)
    const limits = expense.receiptUploadLimits
    const oversized = files.map(file => exceedsReceiptSize(file, limits))
    const allRejected = oversized.every(Boolean)
    const rejections: RejectedEditorFile[] = uploadLabel ? files.flatMap((file, index) =>
      oversized[index] ? [{ name: file.name, reason: oversizedUploadReason(limits) }] : []) : []
    if (uploadLabel && allRejected) {
      showEditorUploadRejection(uploadLabel, rejections, options)
      return
    }
    const scope = beginDurableOperation()
    if (!scope) return
    let pipelineId: number | undefined
    try {
      if (autoClassify && !allRejected) pipelineId = drafts.beginFilePipeline()
    } catch (error) {
      finishDurableOperation(scope)
      shortNotice.error(error instanceof Error ? error.message : '请等待当前文件操作完成')
      return
    }

    const role = 'ATTACHMENT_ONLY'
    const batchNeedsOcr = materialUploadNeedsOcr({ role, attachmentKind, autoClassify })
    const unresolvedUploads = batchFiles.value.filter(needsLocalUploadAction)
    // Previous failures remain actionable, but only the new selection is uploaded.
    for (const file of unresolvedUploads) file.carriedOver = true
    const selectedEntries: BatchFile[] = files.map((file, index) => ({
      key: `${scope.generation}-${index}`,
      name: file.name,
      source: oversized[index] ? undefined : file,
      error: !uploadLabel && oversized[index] ? oversizedUploadReason(limits) : undefined,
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
      status: oversized[index] ? 'rejected' : 'queued',
    }))
    batchFiles.value = [...unresolvedUploads, ...selectedEntries]
    if (allRejected) {
      batchPhase.value = 'done'
      finishDurableOperation(scope)
      return
    }
    operations.startBatch(scope, pipelineId)
    if (options.itineraryEditorRevision !== undefined) {
      itineraryBatchEditorRevision.value = files.length > 1 ? options.itineraryEditorRevision : null
    }
    const entries = batchFiles.value.slice(unresolvedUploads.length)
    const recognizedFileIds = new Set<string>()
    const active = () => acceptsDurableOperation(scope, pipelineId)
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
      } else if (active() && batchNeedsOcr) {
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
        targets()?.preselectUploadedMaterials(uploaded, options)
        batchPhase.value = batchFiles.value.length ? 'done' : null
      }
    } finally {
      if (operations.current(scope)) {
        if (batchPhase.value !== 'done') {
          for (const entry of entries) {
            if (!['done', 'failed', 'needs_review', 'skipped', 'rejected'].includes(entry.status)) {
              entry.status = 'failed'
              entry.error = '本批处理已中断，请检查已上传材料后重试'
            }
          }
          batchPhase.value = batchFiles.value.length ? 'done' : null
        }
        operations.finishBatch(scope, pipelineId)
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
    const button = event?.currentTarget
    const dialog = button instanceof HTMLElement ? button.closest<HTMLElement>('.material-association-dialog, .expense-item-editor') : null
    const field = button instanceof HTMLElement ? button.closest<HTMLElement>('.expense-material-field') ?? dialog : null
    const wasFocused = document.activeElement === button
    const positionChanged = dialog && captureVerticalScroll(dialog)
    const keepRetryVisible = keepActionVisible(event, '.material-association-feedback, .expense-review-pane, .el-dialog__body')
    const errorReason = targets()?.checkUpload(entry, true).error
    if (errorReason) {
      entry.error = errorReason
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

    operations.startBatch(scope, pipelineId)
    retryingBatchFile.value = entry.key
    entry.carriedOver = false
    try {
      const uploaded = await uploadBatchEntry(entry, scope, pipelineId).catch((error: unknown) => {
        if (acceptsDurableOperation(scope)) {
          const uploadLabel = editorUploadLabel(entry)
          const rejection = recordBatchUploadFailure(entry, error)
          if (uploadLabel && rejection) showEditorUploadRejection(uploadLabel, [rejection], entry)
        }
        return null
      })
      const recognized = uploaded && materialUploadNeedsOcr(entry) ? await recognizeBatchEntry(entry, scope, pipelineId) : null
      if (!acceptsDurableOperation(scope)) return
      // A failed retry can still have reached the server. Reconcile the batch
      // before releasing the form for autosave or replacing the current draft.
      const synchronized = pipelineId === undefined || await drafts.finishFilePipeline(pipelineId)
      if (!uploaded || !synchronized || !acceptsDurableOperation(scope)) return
      const current = drafts.files.find((file) => file.id === uploaded.id) ?? recognized
      settlePendingRecognitions(scope)
      if (pipelineId === undefined && current?.role === 'EXPENSE_SOURCE' && recognized) {
        publishRecognizedExpense(current)
      }
      if (current?.role === 'EXPENSE_SOURCE') void expense.refreshCalculations()
      if (current) targets()?.preselectUploadedMaterials([current], entry)
      if (entry.manualItineraryAssociation && entry.itineraryEditorRevision !== undefined) {
        targets()?.finishItineraryUpload(entry.itineraryEditorRevision, entry.error ?? '')
      }
    } finally {
      if (operations.current(scope)) {
        batchPhase.value = batchFiles.value.length ? 'done' : null
        operations.finishBatch(scope, pipelineId)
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
          } else if (!dialog.matches('.material-association-dialog') || !targets()?.focusConfirm()) {
            focusEditorUpload(field, dialog)
          }
        }
      }
    }
  }

  return {
    onDurableSelection, processDurableFiles, retryBatchFile, removeFailedBatchFile,
    editorUploads: {
      batchFiles, batchActive, durableBusy, activeEditorRejection, itineraryBatchEditorRevision,
      receiptUploadDisabledReason, durableActionDisabledReason, isDurableDraftEditable: operations.isDurableDraftEditable,
      onDurableSelection, processDurableFiles, retryFailedBatchUpload, removeFailedBatchFile,
      closeEditorUploadRejection, dismissEditorUploadRejection, readableOperationError,
    },
  }
}
