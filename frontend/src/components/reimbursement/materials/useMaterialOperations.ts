import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { needsLocalUploadAction, type BatchFile } from './materialUploadBatch'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'

export interface DurableOperationScope {
  draftId: string
  generation: number
}

export type MaterialCardProps = {
  readonly: boolean
  submitted: boolean
  mobile: boolean
  saveError: string
}

export function sameEditableDraft(draftId?: string, previousDraftId?: string): boolean {
  const drafts = useReimbursementDraftStore()
  return draftId === previousDraftId
    && ['DRAFT', 'REVIEW_READY'].includes(drafts.currentDraft?.status ?? '')
    && !drafts.currentDraft?.workspaceRetired && !drafts.currentDraft?.recoveryPending
}

export type MaterialOperations = ReturnType<typeof useMaterialOperations>

/** A card owns one running mutation. An old request must never release a newer batch's lock. */
export function useMaterialOperations(props: MaterialCardProps) {
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const durableOperating = ref(false)
  const batchFiles = ref<BatchFile[]>([])
  const batchPhase = ref<'processing' | 'uploading' | 'recognizing' | 'done' | null>(null)
  const retryingBatchFile = ref<string>()
  let batchScope: DurableOperationScope | null = null
  let batchPipelineId: number | null = null
  let batchOriginalFileIds = new Set<string>()
  const batchActive = computed(() => batchPhase.value !== null && batchPhase.value !== 'done')
  let durableOperationGeneration = 0
  let durableUnmounted = false
  let activeDurableOperation: DurableOperationScope | null = null
  const showLockedFileMetadata = computed(() => props.readonly && drafts.currentDraft?.status === 'LOCKED')
  const durableFiles = computed(() => drafts.files.filter((file) =>
    file.status !== 'PURGED' || showLockedFileMetadata.value))

  const visibleFiles = computed(() => batchActive.value
    ? durableFiles.value.filter(file => batchOriginalFileIds.has(file.id))
    : durableFiles.value)
  const durableBusy = computed(() => durableOperating.value || drafts.busy || drafts.processingFiles)
  const durableMutationDisabledReason = computed(() => {
    const current = drafts.currentDraft
    if (!current) return '正在准备报销表单'
    if (current.status === 'LOCKED') return '当前报销已进入提交处理，不能再修改附件'
    if (current.status === 'EXPIRED') return '当前报销已过期，不能再修改附件'
    if (props.readonly) return '当前操作进行中，费用明细和附件暂不可修改'
    if (current.status === 'DRAFT' || current.status === 'REVIEW_READY') return ''
    return '当前报销不能再修改附件'
  })
  const clearFilesWaitingReason = computed(() => {
    if (drafts.pendingUploads.length) return '还有材料在上传，完成后可清空'
    return drafts.runningOcrFiles.length ? '还有材料在识别，完成后可清空' : ''
  })
  const receiptUploadConstraintReason = computed(() => {
    if (durableMutationDisabledReason.value) return durableMutationDisabledReason.value
    if (durableFiles.value.length >= expense.receiptUploadLimits.maxFiles) {
      return `本次报销已达到 ${expense.receiptUploadLimits.maxFiles} 个附件上限`
    }
    return ''
  })
  const expenseItemLimitReason = computed(() => expense.items.length >= expense.maxExpenseItems
    ? `费用明细已达到 ${expense.maxExpenseItems} 条上限` : '')

  onBeforeUnmount(() => {
    if (batchPipelineId !== null) drafts.cancelFilePipeline(batchPipelineId)
    durableUnmounted = true
    durableOperationGeneration += 1
    activeDurableOperation = null
    if (batchScope?.generation === durableOperationGeneration - 1) drafts.processingFiles = false
  })

  watch(
    [() => drafts.currentDraft?.id, () => drafts.currentDraft?.status, () => props.readonly],
    ([draftId], [previousDraftId]) => {
      const preserveLocalFiles = sameEditableDraft(draftId, previousDraftId)
      if (draftId !== previousDraftId) {
        batchFiles.value = []
        batchPhase.value = null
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
      durableOperating.value = false
      batchFiles.value = preserveLocalFiles ? batchFiles.value.filter(entry =>
        needsLocalUploadAction(entry) || (!entry.uploaded && entry.source)) : []
      for (const entry of batchFiles.value) {
        if (needsLocalUploadAction(entry)) continue
        entry.status = 'failed'
        entry.error = drafts.delegationDenied ? '代报权限已失效，材料上传已中断' : '材料上传已中断，请核对最新报销内容后重试'
      }
      batchPhase.value = batchFiles.value.length ? 'done' : null
      batchScope = null
      retryingBatchFile.value = undefined
      drafts.processingFiles = false
    },
    { flush: 'sync' },
  )

  const itineraryEvidenceSignature = computed(() => durableOperating.value ? null : JSON.stringify([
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
    if (signature === null || !isDurableDraftEditable()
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
    if (!current || !isDurableDraftEditable()) return null
    const scope = {
      draftId: current.id,
      generation: ++durableOperationGeneration,
    }
    activeDurableOperation = scope
    return scope
  }

  // Individual uploads and OCR results also need their pipeline to be live.
  // Final reconciliation runs after that pipeline has already closed.
  function acceptsDurableOperation(scope: DurableOperationScope, pipelineId?: number): boolean {
    return scope.generation === durableOperationGeneration
      && drafts.currentDraft?.id === scope.draftId
      && isDurableDraftEditable()
      && (pipelineId === undefined || drafts.isFilePipelineActive(pipelineId))
  }

  function isDurableDraftEditable(): boolean {
    return !durableUnmounted && !props.readonly && (
      drafts.currentDraft?.status === 'DRAFT'
      || drafts.currentDraft?.status === 'REVIEW_READY'
    )
  }

  function finishDurableOperation(scope: DurableOperationScope): void {
    if (scope.generation !== durableOperationGeneration) return
    activeDurableOperation = null
    durableOperating.value = false
  }

  function readableOperationError(error: unknown, fallback: string): string {
    return drafts.mutationError
      || (error instanceof Error && error.message ? error.message : fallback)
  }

  function startBatch(scope: DurableOperationScope, pipelineId?: number): void {
    durableOperating.value = true
    drafts.processingFiles = true
    batchScope = scope
    batchPipelineId = pipelineId ?? null
    batchOriginalFileIds = new Set(drafts.files.map(file => file.id))
    batchPhase.value = pipelineId === undefined ? 'uploading' : 'processing'
  }

  function finishBatch(scope: DurableOperationScope, pipelineId?: number): void {
    if (scope.generation !== durableOperationGeneration) return
    if (pipelineId !== undefined) drafts.cancelFilePipeline(pipelineId)
    batchPipelineId = null
    batchScope = null
    retryingBatchFile.value = undefined
    drafts.processingFiles = false
  }

  function startClear(scope: DurableOperationScope): void {
    durableOperating.value = true
    batchScope = scope
    drafts.processingFiles = true
  }

  return {
    durableFiles, visibleFiles, showLockedFileMetadata, durableBusy, durableOperating, isDurableDraftEditable,
    durableMutationDisabledReason, receiptUploadConstraintReason, clearFilesWaitingReason, expenseItemLimitReason,
    beginDurableOperation, acceptsDurableOperation, finishDurableOperation, readableOperationError,
    current: (scope: DurableOperationScope) => scope.generation === durableOperationGeneration,
    disposed: () => durableUnmounted,
    batchFiles, batchPhase, batchActive, retryingBatchFile, startBatch, finishBatch, startClear,
  }
}
