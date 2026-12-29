import axios from 'axios'
import { computed, onBeforeUnmount, reactive, ref, shallowReactive, useId, watch, type Ref } from 'vue'
import { batchResultNeedsAttention, filesForBatchProgress, materialUploadNeedsOcr, showsUploadFailure, type BatchFile } from './materialUploadBatch'
import { apiErrorCode, apiErrorMessage, withRequestId, splitRequestError } from '@/api/errors'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ExpenseItem } from '@/types/expenses'
import { isCurrentItineraryOcrResult, isItineraryOcrResult } from '@/types/receipts'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { fileRecognitionEvidence, manualMaterialState } from '@/utils/materialDetails'
import {
  isActiveProof,
  needsMaterialConfirmation,
  requiresSinglePageInvoice,
} from '@/utils/expenseProofs'
import { shortNotice } from '@/utils/shortNotice'
import { type MaterialOperations, type MaterialCardProps, type DurableOperationScope } from './useMaterialOperations'
import { type MaterialDialogFeedback } from './useMaterialDialogFeedback'
import { captureRecognitionFocus } from './expenseMaterialFocus'

export function expenseItemSnapshot(item: ExpenseItem | undefined): string | null {
  if (!item) return null
  // Protect every employee-editable field, including proof links and foreign
  // currency confirmation, from a recognition response that arrives later.
  return JSON.stringify(item)
}

export function userFacingRecognitionMessage(message: string | null | undefined): string {
  const { reason, requestId } = splitRequestError(message ?? '')
  const readableReason = reason
    .replace(/本地\s*OCR/gi, '自动识别')
    .replace(/OCR/gi, '自动识别')
    .replace(/本地识别/g, '自动识别')
    .replace(/自动识别\s*(?:模型未配置|尚未配置)/g, '自动识别暂不可用')
  return withRequestId(readableReason, requestId)
}

export type MaterialRecognition = ReturnType<typeof useMaterialRecognition>
export type MaterialRecognitionDisplay = MaterialRecognition['status']

/** Reconcile in-flight OCR with later server reads, even when the original upload batch is gone. */
export function useMaterialRecognition(
  props: MaterialCardProps, operations: MaterialOperations, feedback: MaterialDialogFeedback,
  expenseItemsHeading: Ref<HTMLElement | null>, revisionChanged: () => void,
) {
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const {
    batchFiles, batchPhase, batchActive, durableOperating, durableBusy, durableMutationDisabledReason,
    receiptUploadConstraintReason, expenseItemLimitReason, beginDurableOperation, acceptsDurableOperation,
    finishDurableOperation, readableOperationError, isDurableDraftEditable,
  } = operations
  const { notifyMaterialResult, materialDialogOpen } = feedback
  const retryingRecognition = ref<{
    fileId: string
    fileName: string
  } | null>(null)
  const durableErrors = reactive<Record<string, string>>({})
  const fileRecovery = ref<{ fileId: string; itemId?: string }>()
  watch(() => drafts.mutationError, () => { fileRecovery.value = undefined }, { flush: 'sync' })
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
  const uploadOperationActive = computed(() => batchActive.value && batchFiles.value.some((file) =>
    ['queued', 'uploading'].includes(file.status)))
  const shouldPollDurableOcr = computed(() =>
    isDurableDraftEditable() && drafts.runningOcrFiles.length > 0)
  let durableOcrPollTimer: number | null = null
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
  const previewActionReasonId = useId()
  const previewActionReason = computed(() => !props.mobile && !props.submitted && drafts.downloadingPreview
    ? { text: 'Excel 预览生成中', id: previewActionReasonId }
    : undefined)
  const receiptOperationStatus = computed(() => {
    if (activeRecognitionStatus.value) return activeRecognitionStatus.value.title
    if (uploadOperationActive.value) {
      const files = filesForBatchProgress(batchFiles.value, operations.retryingBatchFile.value)
      return `正在上传本批 ${files.length} 个文件`
    }
    return previewActionReason.value?.text || (durableBusy.value ? '请等待当前文件操作完成' : '')
  })
  const receiptOperationStatusId = useId()
  const sharedMaterialActionReason = computed(() => retryingRecognition.value && activeRecognitionStatus.value
    ? { id: receiptOperationStatusId, text: activeRecognitionStatus.value.title }
    : previewActionReason.value)
  const durableActionDisabledReason = computed(() => durableMutationDisabledReason.value
    || (durableBusy.value ? receiptOperationStatus.value : ''))
  const receiptUploadDisabledReason = computed(() => receiptUploadConstraintReason.value || receiptOperationStatus.value)

  onBeforeUnmount(() => {
    if (durableOcrPollTimer !== null) window.clearTimeout(durableOcrPollTimer)
  })
  watch(() => drafts.currentDraft?.id, () => {
    pendingRecognitions.clear()
    for (const fileId of Object.keys(durableErrors)) delete durableErrors[fileId]
    fileRecovery.value = undefined
  }, { flush: 'sync' })
  watch(durableOperating, busy => {
    if (!busy) retryingRecognition.value = null
  }, { flush: 'sync' })

  function scheduleDurableOcrPoll(): void {
    if (durableOcrPollTimer !== null) window.clearTimeout(durableOcrPollTimer)
    durableOcrPollTimer = null
    if (operations.disposed() || !shouldPollDurableOcr.value) return
    durableOcrPollTimer = window.setTimeout(async () => {
      durableOcrPollTimer = null
      if (!shouldPollDurableOcr.value || operations.disposed()) return
      try {
        if (await drafts.refreshCurrentFiles() === 'revision-changed' && !operations.disposed()) {
          revisionChanged()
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

  function isRetryingDurableRecognition(file: ReimbursementDraftFile | undefined): boolean {
    return Boolean(file && (retryingRecognition.value?.fileId === file.id || activeRecognitionRetry(file.id)))
  }

  function activeRecognitionRetry(fileId: string): PendingRecognition['retry'] {
    const attempt = pendingRecognitions.get(fileId)
    if (attempt?.observedRunning || retryingRecognition.value?.fileId === fileId) return attempt?.retry
  }

  function recognitionDisplayFile(file: ReimbursementDraftFile): ReimbursementDraftFile {
    return activeRecognitionRetry(file.id)?.file ?? file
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

  function canAdoptDurableRecognition(file: ReimbursementDraftFile): boolean {
    return file.status === 'ACTIVE'
      && file.role === 'EXPENSE_SOURCE'
      && ['COMPLETE', 'FAILED'].includes(file.ocrStatus)
      && file.ocrResult !== null
      && !expense.items.some((item) => item.sourceFileId === file.id)
  }

  function publishRecognizedExpense(file: ReimbursementDraftFile, incompleteMessage = '识别结果不完整，请重试或手工添加费用明细'): boolean {
    if (expense.upsertDraftOcrItem(file)) return true
    if (!expenseItemLimitReason.value) durableErrors[file.id] = incompleteMessage
    return false
  }

  function durableTripYear(): number | undefined {
    return expense.includeSubsidy && /^\d{4}-/.test(expense.trip.startDate)
      ? Number(expense.trip.startDate.slice(0, 4))
      : undefined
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
    const active = () => acceptsDurableOperation(scope, pipelineId)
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
    const restoreMaterialFocus = captureRecognitionFocus(event, file, expenseItemsHeading,
      () => drafts.currentDraft?.id === draftId && isDurableDraftEditable() && !materialDialogOpen(),
      () => fileRecovery.value?.fileId === file.id)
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
    }
    durableOperating.value = true
    try {
      const recognized = await recognizeDurableFile(file, scope, undefined, retry)
      if (!recognized) return
      if (!applyRecognitionStatus(batchEntry, recognized)) return
      const showSuccessNotice = feedback.canShowSuccess()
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
  }

  function confirmFilePurpose(file: ReimbursementDraftFile): void {
    pendingRecognitions.delete(file.id)
    const batchEntry = batchFiles.value.find(entry => entry.uploaded?.id === file.id)
    const needsOcr = materialUploadNeedsOcr({ ...file, autoClassify: false })
    if (batchEntry && (!needsOcr || batchResultNeedsAttention(batchEntry) || batchEntry.status === 'recognizing')) {
      finishRecognitionWithoutResult(batchEntry)
    }
  }

  async function recognizeEditedFile(file: ReimbursementDraftFile, scope: DurableOperationScope, itemId: string) {
    const batchEntry = batchFiles.value.find(entry => entry.uploaded?.id === file.id)
    markBatchRecognizing(batchEntry)
    const recognized = await recognizeDurableFile(file, scope).catch((error: unknown) => {
      if (acceptsDurableOperation(scope)) {
        const message = readableOperationError(error, '自动识别未完成，请在材料列表中重试')
        recordFileFailure(file.id, message, { itemId, batchEntry })
      }
      return null
    })
    if (!acceptsDurableOperation(scope) || !recognized) return null
    return applyRecognitionStatus(batchEntry, recognized) ? recognized : null
  }

  return {
    status: {
      isRetryingDurableRecognition, recognitionDisplayFile, isDurableRecognitionRunning,
      canRetryDurableRecognition, durableFileError, materialEditDisabledReason, materialDeleteDisabledReason,
      hasError: (id: string) => Boolean(durableErrors[id]),
    },
    receiptOperationStatus, receiptOperationStatusId, previewActionReason, sharedMaterialActionReason,
    durableActionDisabledReason, receiptUploadDisabledReason, uploadOperationActive, visibleMutationError,
    fileRecovery, visibleFileError, matchesUploadFailure, canAdoptDurableRecognition, publishRecognizedExpense,
    settlePendingRecognitions, recognizeBatchEntry, confirmFilePurpose, recognizeEditedFile, retryDurableRecognition,
    recordFileFailure, forgetDeletedFile, clearError: (id: string) => { delete durableErrors[id] },
  }
}
