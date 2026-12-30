import axios from 'axios'
import { defineStore } from 'pinia'
import { computed, ref, shallowRef } from 'vue'

import { apiErrorCode, apiErrorMessage, isDelegationContextError, withApiErrorRequestId } from '@/api/errors'
import {
  createReimbursementDraft,
  recoverReimbursementDraft,
  deleteReimbursementDraft,
  deleteReimbursementDraftFile,
  clearReimbursementDraftFiles,
  getReimbursementDraft,
  getReimbursementDraftExcelPreview,
  getReimbursementAttachmentPreview,
  getNativeExcelPreviewFailure,
  getOaReimbursementOptions,
  listOaTravelApprovals,
  listReimbursementDraftFiles,
  markReimbursementDraftReviewReady,
  recognizeReimbursementDraftFile,
  requestReimbursementDraftExcelPreviewTicket,
  replaceReimbursementRelatedApprovals,
  replaceGeneralApprovals,
  updateReimbursementDraft,
  updateReimbursementDraftFile,
  uploadReimbursementDraftFile,
} from '@/api/reimbursements'
import type { ListOaTravelApprovalsOptions, ReimbursementRequestOptions } from '@/api/reimbursements'
import { downloadBlob } from '@/api/excel'
import { downloadAndOpenDingTalkDocument } from '@/utils/dingtalk'
import { fileRecognitionEvidence, manualMaterialState, matchesMaterialFileUpdate } from '@/utils/materialDetails'
import { inputSignature } from '@/utils/reimbursementInput'
import { reimbursementOptionErrorKind } from '@/utils/reimbursementOptionErrors'
import type {
  OaReimbursementOptions,
  OaTravelApproval,
  OaTravelApprovalQueryWindow,
  ReimbursementDraft,
  ReimbursementDraftDepartment,
  ReimbursementDraftDeletion,
  ReimbursementDraftFile,
  ReimbursementDraftFileDeletion,
  ReimbursementDraftFileMutation,
  ReimbursementDraftFileRole,
  ReimbursementDraftFileUpdate,
  ReimbursementDraftInput,
  ReimbursementExcelPreviewTicket,
  ReimbursementKind,
  ReimbursementPendingUpload,
  ReimbursementRelatedApprovalSelection,
} from '@/types/reimbursements'

interface RequestContext {
  controller: AbortController
  epoch: number
}

interface ActiveDetailRead {
  controller: AbortController
  draftId: string
  intentVersion: number
  requestVersion: number
}

interface DraftReadGuard {
  draftId: string
  intentVersion: number
  stateGeneration: number
}

export interface DraftRead {
  draft: ReimbursementDraft
  files: ReimbursementDraftFile[]
  pendingUploads: ReimbursementPendingUpload[]
}

interface RevisionedResult {
  revision: number
}

class UnconfirmedSaveConflict extends Error {}
class MaterialEditConflict extends Error {}

interface UnconfirmedSave {
  draftId: string
  epoch: number
  intent: number
  baseline: string
  attempted: string
  scope: string
  department: ReimbursementDraftDepartment
}

export function saveScope(draft: ReimbursementDraft, files: ReimbursementDraftFile[], pending: ReimbursementPendingUpload[]): string {
  return JSON.stringify([draft.kind, draft.template,
    draft.relatedApprovals, files, pending])
}

// A missing OCR response can explain a changed classification on that file.
// Even then, file identity, order and saved manual edits must still match.
export function reviewFileSignature(files: ReimbursementDraftFile[], awaitingOcr?: ReadonlySet<string>): string {
  return JSON.stringify(files.map(file => [
    file.id, file.name, file.status, file.sortOrder, file.mediaType, file.sizeBytes, manualMaterialState(file),
    ...(awaitingOcr?.has(file.id) ? [] : [file.role, file.attachmentKind, fileRecognitionEvidence(file)]),
  ]))
}

// Reusing a revision for a future write also requires the original department.
// Readback of an already committed input can show the new department to the
// employee, who must confirm it again before submission.
export function sameDepartment(a: ReimbursementDraftDepartment, b: ReimbursementDraftDepartment): boolean {
  return a.id === b.id && a.name === b.name
}

interface MutationOptions<T extends RevisionedResult> {
  reloadAfterFailure?: boolean
  retryRevisionConflictOnce?: boolean
  reconcileApprovalReadback?: boolean
  ocrFileId?: string
  removingFileIds?: readonly string[]
  detachedFileAfterReadback?: () => string | undefined
  pipeline?: FilePipeline
  benignErrorCodes?: readonly string[]
  reportFailureInFileRow?: boolean
  reconcileReadback?: (draft: ReimbursementDraft, error: unknown) => T | undefined
}

export function inputAfterRemovingFiles(input: ReimbursementDraftInput, ids: ReadonlySet<string>): ReimbursementDraftInput {
  if (!ids.size) return input
  const retain = (id: string) => !ids.has(id)
  return {
    ...input,
    items: input.items.filter((item) => !item.sourceFileId || retain(item.sourceFileId)).map((item) => {
      return {
        ...item,
        itineraryFileIds: item.itineraryFileIds?.filter(retain),
        paymentProofFileIds: item.paymentProofFileIds?.filter(retain),
        hotelBillFileIds: item.hotelBillFileIds?.filter(retain),
        waybillFileIds: item.waybillFileIds?.filter(retain),
        receiptAttachmentFileIds: item.receiptAttachmentFileIds?.filter(retain),
      }
    }),
    dismissedOcrFileIds: input.dismissedOcrFileIds.filter(retain),
  }
}

interface FilePipeline {
  id: number
  draftId: string
  epoch: number
  intentVersion: number
  inputSignature: string
  controllers: Set<AbortController>
  uploadedIds: Set<string>
  recognizedIds: Set<string>
  missingOcrResponses: Set<string>
  fileRevisions: Map<string, number>
  uploading: boolean
  recognizing: boolean
  needsRefresh: boolean
  unverifiedRevision?: number
}

function matchesPipelineDraft(pipeline: FilePipeline, current: ReimbursementDraft, latest: ReimbursementDraft): boolean {
  return latest.id === pipeline.draftId && ['DRAFT', 'REVIEW_READY'].includes(latest.status)
    && inputSignature(latest.input) === pipeline.inputSignature
    && sameDepartment(latest.department, current.department)
    && saveScope(latest, [], []) === saveScope(current, [], [])
}

const CONSISTENT_READ_ATTEMPTS = 2
type DraftAccessState = Partial<Pick<ReimbursementDraft, 'status' | 'workspaceRetired' | 'recoveryPending'>>
const READ_ONLY_FAILURES: Record<string, DraftAccessState> = {
  REIMBURSEMENT_DRAFT_REPLACED: { workspaceRetired: true },
  REIMBURSEMENT_RECOVERY_PENDING: { recoveryPending: true },
  REIMBURSEMENT_DRAFT_EXPIRED: { status: 'EXPIRED' },
  REIMBURSEMENT_DRAFT_LOCKED: { status: 'LOCKED' },
}

export async function readConsistentDraft(
  draftId: string,
  options: ReimbursementRequestOptions,
): Promise<DraftRead> {
  for (let attempt = 0; attempt < CONSISTENT_READ_ATTEMPTS; attempt += 1) {
    const [draft, fileList] = await Promise.all([
      getReimbursementDraft(draftId, options),
      listReimbursementDraftFiles(draftId, options),
    ])
    if (draft.id === draftId && fileList.draftId === draft.id && fileList.revision === draft.revision) {
      return { draft, files: fileList.items, pendingUploads: fileList.pendingUploads ?? [] }
    }
  }
  throw new Error('报销内容读取期间持续发生变化，请稍后重试')
}

export const useReimbursementDraftStore = defineStore('reimbursementDraft', () => {
  const reimbursementKind = ref<ReimbursementKind>('travel')
  const reimbursementOptions = ref<OaReimbursementOptions | null>(null)
  const travelApprovals = ref<OaTravelApproval[]>([])
  const travelApprovalQueryWindow = ref<OaTravelApprovalQueryWindow | null>(null)
  const travelApprovalTemplateConfigVersion = ref<number | null>(null)
  const currentDraft = ref<ReimbursementDraft | null>(null)
  const lastDetachedFileIds = shallowRef<ReadonlySet<string>>()
  const files = ref<ReimbursementDraftFile[]>([])
  const pendingUploads = ref<ReimbursementPendingUpload[]>([])
  const fileReadVersion = ref(0)
  const loadingCurrentDraft = ref(false)
  const loadingReimbursementOptions = ref(false)
  const loadingTravelApprovals = ref(false)
  const pendingMutations = ref(0)
  const downloadingPreview = ref(false)
  const uploading = ref(false)
  const processingFiles = ref(false)
  const filePipelineActive = ref(false)
  const loadError = ref('')
  const reimbursementOptionsError = ref('')
  const reimbursementOptionsErrorCode = ref('')
  const travelApprovalsError = ref('')
  const travelApprovalsErrorCode = ref('')
  const mutationError = ref('')
  const revisionConflict = ref(false)
  const delegationDenied = ref(false)

  let lifecycleEpoch = 0
  let unconfirmedSave: UnconfirmedSave | null = null
  let mutationQueue: Promise<unknown> | null = null
  let filePipeline: FilePipeline | null = null
  let filePipelineSequence = 0
  let currentIntentVersion = 0
  let detailRequestVersion = 0
  let reimbursementOptionsRequestVersion = 0
  let optionObservationVersion = 0
  let appliedOptionObservationVersion = 0
  let travelApprovalsRequestVersion = 0
  let previewRequestVersion = 0
  let uploadRequestVersion = 0
  const draftStateGenerations = new Map<string, number>()
  let activeDetailRead: ActiveDetailRead | null = null
  let activeReimbursementOptionsController: AbortController | null = null
  let activeTravelApprovalsController: AbortController | null = null
  let activePreviewController: AbortController | null = null
  let fileRefreshFlight: Promise<'revision-changed' | undefined> | null = null
  let fileReadError: { draftId: string; message: string } | null = null
  const controllers = new Set<AbortController>()

  const runningOcrFiles = computed(() => files.value.filter(file =>
    file.status === 'ACTIVE' && file.ocrStatus === 'RUNNING' && file.ocrStale !== true))
  const busy = computed(() =>
    loadingCurrentDraft.value
    || loadingReimbursementOptions.value
    || loadingTravelApprovals.value
    || pendingMutations.value > 0
    || processingFiles.value
    || filePipelineActive.value
    || downloadingPreview.value,
  )

  function applyFileRead(items: ReimbursementDraftFile[], pending: ReimbursementPendingUpload[]): void {
    if (fileReadError && fileReadError.draftId === currentDraft.value?.id && fileReadError.message === mutationError.value
      && !revisionConflict.value) mutationError.value = ''
    fileReadError = null
    files.value = items
    pendingUploads.value = pending
    fileReadVersion.value++
  }

  function isFilePipelineActive(id: number): boolean {
    return filePipeline?.id === id && filePipeline.epoch === lifecycleEpoch
      && filePipeline.intentVersion === currentIntentVersion
      && currentDraft.value?.id === filePipeline.draftId
      && !currentDraft.value.workspaceRetired && !currentDraft.value.recoveryPending
      && ['DRAFT', 'REVIEW_READY'].includes(currentDraft.value.status)
  }

  function beginFilePipeline(): number {
    const target = requireCurrentDraft()
    if (filePipeline || mutationQueue || pendingMutations.value || loadingCurrentDraft.value
      || target.workspaceRetired || target.recoveryPending || !['DRAFT', 'REVIEW_READY'].includes(target.status)) {
      throw new Error('请等待当前文件操作完成后再上传')
    }
    filePipeline = {
      id: ++filePipelineSequence, draftId: target.id,
      epoch: lifecycleEpoch, intentVersion: currentIntentVersion, inputSignature: inputSignature(target.input),
      controllers: new Set(), uploadedIds: new Set(), recognizedIds: new Set(), missingOcrResponses: new Set(),
      fileRevisions: new Map(),
      uploading: false, recognizing: false, needsRefresh: false,
    }
    filePipelineActive.value = true
    return filePipeline.id
  }

  function cancelFilePipeline(id: number): void {
    if (filePipeline?.id !== id) return
    for (const controller of filePipeline.controllers) controller.abort()
    filePipeline = null
    filePipelineActive.value = false
    uploadRequestVersion += 1
    uploading.value = false
  }

  function requireFilePipeline(id: number): FilePipeline {
    if (!isFilePipelineActive(id)) throw new Error('本批文件处理已取消，请重新操作')
    return filePipeline!
  }

  function applyPipelineFileMutation(
    result: ReimbursementDraftFileMutation, draftId: string, context: RequestContext, pipeline: FilePipeline,
  ): void {
    if (!isFilePipelineActive(pipeline.id) || !accepts(context) || result.draftId !== draftId) return
    // Only an upload claims a revision. Initial OCR may observe another page's
    // change or a later upload whose response is still in flight.
    if (!pipeline.recognizedIds.has(result.file.id)) {
      if (pipeline.unverifiedRevision === undefined) adoptFileRevision(draftId, result.revision, context)
      else pipeline.unverifiedRevision = Math.max(pipeline.unverifiedRevision, result.revision)
    }
    if (result.revision < (pipeline.fileRevisions.get(result.file.id) ?? -1)) return
    pipeline.fileRevisions.set(result.file.id, result.revision)
    upsertFile(result.file)
  }

  async function refreshPipelineRevision(pipeline: FilePipeline): Promise<void> {
    const context = requestContext()
    const guard = draftReadGuard(pipeline.draftId, pipeline.intentVersion)
    pipeline.controllers.add(context.controller)
    try {
      // A failed upload may already have reserved a revision. Read only the
      // draft here; an in-flight OCR must not be replaced by a file-list read.
      const result = await getReimbursementDraft(pipeline.draftId, { signal: context.controller.signal })
      if (!isFilePipelineActive(pipeline.id) || !accepts(context)) return
      if (observeReadOnlyDraft(result, context, guard)) throw new Error(mutationError.value)
      if (!matchesPipelineDraft(pipeline, currentDraft.value!, result)) {
        throw new Error('报销内容已发生变化，请刷新检查后继续')
      }
      // Only this batch can use a new revision until the full list is verified.
      if (result.revision > (pipeline.unverifiedRevision ?? currentDraft.value!.revision)) {
        pipeline.unverifiedRevision = result.revision
      }
    } catch (error) {
      if (isFilePipelineActive(pipeline.id) && !observeReadOnlyFailure(error, context, guard)) {
        mutationError.value = apiErrorMessage(error, '文件状态同步失败，请刷新后继续')
        revisionConflict.value = true
        cancelFilePipeline(pipeline.id)
      }
      throw error
    } finally {
      pipeline.controllers.delete(context.controller)
      releaseRequest(context)
    }
  }

  async function finishFilePipeline(id: number): Promise<boolean> {
    if (!isFilePipelineActive(id)) return false
    const pipeline = filePipeline!
    if (pipeline.uploading || pipeline.recognizing) throw new Error('本批文件尚未处理完成')
    const context = requestContext()
    const guard = draftReadGuard(pipeline.draftId, pipeline.intentVersion)
    pipeline.controllers.add(context.controller)
    const observedRevision = Math.max(
      pipeline.unverifiedRevision ?? currentDraft.value!.revision, ...pipeline.fileRevisions.values(),
    )
    const verifyRevision = observedRevision > currentDraft.value!.revision
    let readingFiles = false
    try {
      if (pipeline.needsRefresh || verifyRevision) {
        readingFiles = true
        const result = await readConsistentDraft(pipeline.draftId, { signal: context.controller.signal })
        readingFiles = false
        if (!isFilePipelineActive(id) || !accepts(context)) return false
        if (observeReadOnlyDraft(result.draft, context, guard)) return false
        const current = currentDraft.value!
        // Progress may change without a new revision. Publish it to the retry
        // controls, but do not use a different reservation to justify a newer revision.
        const advancing = verifyRevision || result.draft.revision !== current.revision
        if (result.draft.revision < observedRevision || !matchesPipelineDraft(pipeline, current, result.draft)
          || (advancing && JSON.stringify(result.pendingUploads) !== JSON.stringify(pendingUploads.value))
          || reviewFileSignature(result.files, pipeline.missingOcrResponses)
            !== reviewFileSignature(files.value, pipeline.missingOcrResponses)) {
          mutationError.value = '报销内容或材料清单已变化，请核对最新报销内容后继续'
          revisionConflict.value = true
          return false
        }
        return adoptDraftRead(result, context, guard)
      }
      return true
    } catch (error) {
      if (isFilePipelineActive(id)) {
        observeReadOnlyFailure(error, context, guard)
        const message = apiErrorMessage(error, '文件状态同步失败，请刷新后继续')
        mutationError.value = message
        if (verifyRevision) revisionConflict.value = true
        else if (readingFiles) fileReadError = { draftId: pipeline.draftId, message }
      }
      return false
    } finally {
      pipeline.controllers.delete(context.controller)
      releaseRequest(context)
      if (filePipeline?.id === id) {
        filePipeline = null
        filePipelineActive.value = false
      }
    }
  }

  function requestContext(): RequestContext {
    const controller = new AbortController()
    controllers.add(controller)
    return { controller, epoch: lifecycleEpoch }
  }

  function releaseRequest(context: RequestContext): void {
    controllers.delete(context.controller)
  }

  function accepts(context: RequestContext): boolean {
    return context.epoch === lifecycleEpoch && !context.controller.signal.aborted
  }

  function invalidateDetailRead(draftId?: string): void {
    if (draftId !== undefined && activeDetailRead?.draftId !== draftId) return
    detailRequestVersion += 1
    activeDetailRead?.controller.abort()
    activeDetailRead = null
    loadingCurrentDraft.value = false
  }

  function draftStateGeneration(draftId: string): number {
    return draftStateGenerations.get(draftId) ?? 0
  }

  function advanceDraftState(draftId: string): number {
    const generation = draftStateGeneration(draftId) + 1
    draftStateGenerations.set(draftId, generation)
    invalidateDetailRead(draftId)
    return generation
  }

  function draftReadGuard(draftId: string, intentVersion: number): DraftReadGuard {
    return {
      draftId,
      intentVersion,
      stateGeneration: draftStateGeneration(draftId),
    }
  }

  function tombstoneDraft(draftId: string): void {
    const affectsCurrentIntent = currentDraft.value?.id === draftId
      || activeDetailRead?.draftId === draftId
    if (affectsCurrentIntent) currentIntentVersion += 1
    advanceDraftState(draftId)
    if (currentDraft.value?.id === draftId) {
      previewRequestVersion += 1
      uploadRequestVersion += 1
      activePreviewController?.abort()
      activePreviewController = null
      currentDraft.value = null
      files.value = []
      pendingUploads.value = []
      loadingCurrentDraft.value = false
      downloadingPreview.value = false
      uploading.value = false
      loadError.value = ''
    }
  }

  function acceptsDraftRead(context: RequestContext, guard: DraftReadGuard): boolean {
    return accepts(context)
      && guard.intentVersion === currentIntentVersion
      && guard.stateGeneration === draftStateGeneration(guard.draftId)
  }

  function markDraftReadOnly(
    state: DraftAccessState, message: string, context: RequestContext, guard: DraftReadGuard,
    irreversible = false,
  ): boolean {
    if (!accepts(context) || guard.intentVersion !== currentIntentVersion || currentDraft.value?.id !== guard.draftId
      || (!irreversible && guard.stateGeneration !== draftStateGeneration(guard.draftId))) return false
    // A server rejection is authoritative even when a follow-up read is offline.
    // Update access metadata only; keep the employee's unsaved form and file list.
    const status = currentDraft.value.status === 'EXPIRED' ? 'EXPIRED' : state.status ?? currentDraft.value.status
    currentDraft.value = { ...currentDraft.value, ...state, status }
    mutationError.value = message
    if (filePipeline?.draftId === guard.draftId) cancelFilePipeline(filePipeline.id)
    return true
  }

  function observeDelegationDenial(context: RequestContext, guard?: DraftReadGuard): boolean {
    if (!accepts(context)) return false
    if (guard && (guard.intentVersion !== currentIntentVersion || currentDraft.value?.id !== guard.draftId)) return false
    delegationDenied.value = true
    if (filePipeline) cancelFilePipeline(filePipeline.id)
    return true
  }

  function observeReadOnlyFailure(error: unknown, context: RequestContext, guard: DraftReadGuard): boolean {
    if (isDelegationContextError(error)) return observeDelegationDenial(context, guard)
    const code = apiErrorCode(error) ?? ''
    const state = READ_ONLY_FAILURES[code]
    // Retirement, expiry and locking cannot revert to editable. A concurrent
    // upload/OCR response must not hide these failures by advancing generation.
    // Pending recovery can complete, so its older responses still need fencing.
    return Boolean(state && markDraftReadOnly(state, apiErrorMessage(error, '本次报销已不能继续修改，请核对当前状态'), context, guard,
      code !== 'REIMBURSEMENT_RECOVERY_PENDING'))
  }

  function observeReadOnlyDraft(draft: ReimbursementDraft, context: RequestContext, guard: DraftReadGuard): boolean {
    if (draft.id !== guard.draftId) return false
    const state = draft.workspaceRetired ? { workspaceRetired: true }
      : draft.recoveryPending ? { recoveryPending: true }
      : ['LOCKED', 'EXPIRED'].includes(draft.status) ? { status: draft.status } : null
    return Boolean(state && markDraftReadOnly(state, draft.workspaceRetired
      ? '已新开另一笔报销，请打开当前报销' : '报销状态已变化，请核对最新报销内容', context, guard))
  }

  function isCancellation(error: unknown): boolean {
    return axios.isCancel(error)
      || (error instanceof DOMException && error.name === 'AbortError')
  }

  function adoptDraft(
    draft: ReimbursementDraft,
    context: RequestContext,
    expectedDraftId?: string,
  ): boolean {
    if (!accepts(context)) return false
    if (expectedDraftId !== undefined && draft.id !== expectedDraftId) return false
    if (
      currentDraft.value?.id === draft.id
      && currentDraft.value.revision > draft.revision
    ) return false
    currentDraft.value = draft
    return true
  }

  function adoptDraftRead(
    result: DraftRead,
    context: RequestContext,
    guard: DraftReadGuard,
  ): boolean {
    if (result.draft.id !== guard.draftId || !acceptsDraftRead(context, guard)) return false
    if (!adoptDraft(result.draft, context, guard.draftId)) return false
    applyFileRead(result.files, result.pendingUploads)
    return true
  }

  function adoptFileRevision(
    draftId: string,
    revision: number,
    context: RequestContext,
    detached?: ReadonlySet<string>,
  ): boolean {
    if (!accepts(context) || currentDraft.value?.id !== draftId) return false
    if (revision < currentDraft.value.revision) return false
    currentDraft.value = {
      ...currentDraft.value,
      // The server detaches old references in the same transaction as the revision.
      input: detached ? inputAfterRemovingFiles(currentDraft.value.input, detached) : currentDraft.value.input,
      status: 'DRAFT',
      revision,
    }
    if (detached?.size) lastDetachedFileIds.value = detached
    return true
  }

  function upsertFile(file: ReimbursementDraftFile): void {
    const index = files.value.findIndex((item) => item.id === file.id)
    if (index >= 0) files.value[index] = file
    else files.value = [...files.value, file]
    files.value.sort((left, right) => left.sortOrder - right.sortOrder)
  }

  function clearTravelApprovals(): void {
    travelApprovals.value = []
    travelApprovalQueryWindow.value = null
    travelApprovalTemplateConfigVersion.value = null
  }

  function applyReimbursementOptions(result: OaReimbursementOptions, observation: number): boolean {
    if (observation < appliedOptionObservationVersion) return false
    appliedOptionObservationVersion = observation
    if (travelApprovalTemplateConfigVersion.value !== null
      && travelApprovalTemplateConfigVersion.value !== result.templateConfigVersion) clearTravelApprovals()
    reimbursementOptions.value = result
    reimbursementOptionsError.value = ''
    reimbursementOptionsErrorCode.value = ''
    return true
  }

  async function loadReimbursementOptions(
    { background = false, reuseRecent = false, storedOnly = false }: {
      background?: boolean; reuseRecent?: boolean; storedOnly?: boolean
    } = {},
  ): Promise<void> {
    const requestVersion = ++reimbursementOptionsRequestVersion
    const observation = ++optionObservationVersion
    activeReimbursementOptionsController?.abort()
    const context = requestContext()
    const guard = currentDraft.value ? draftReadGuard(currentDraft.value.id, currentIntentVersion) : undefined
    activeReimbursementOptionsController = context.controller
    // Native pickers can foreground the page before dispatching their files.
    // Passive reads must not make that pending selection look like a busy write.
    loadingReimbursementOptions.value = !background
    try {
      const result = await getOaReimbursementOptions({
        signal: context.controller.signal,
        ...(!storedOnly && !background && reuseRecent ? { reuseRecent: true } : {}),
        ...(!storedOnly && background ? { background: true } : {}),
        ...(storedOnly ? { storedOnly: true } : {}),
        ...(reimbursementKind.value === 'general' ? { kind: reimbursementKind.value } : {}),
      })
      if (
        !accepts(context)
        || requestVersion !== reimbursementOptionsRequestVersion
      ) return
      applyReimbursementOptions(result, observation)
    } catch (error) {
      if (
        accepts(context)
        && requestVersion === reimbursementOptionsRequestVersion
        && !isCancellation(error)
      ) {
        if (isDelegationContextError(error)) {
          observeDelegationDenial(context, guard)
          return
        }
        if (observation < appliedOptionObservationVersion) return
        const code = apiErrorCode(error)
        const status = axios.isAxiosError(error) ? error.response?.status : undefined
        const transient = status !== 401 && status !== 403 && (code
          ? reimbursementOptionErrorKind(code) === 'rate-limit' || [
              'DINGTALK_OPENAPI_FAILED', 'INTERNAL_ERROR',
              'DINGTALK_REQUEST_TIMEOUT', 'DINGTALK_CONNECTION_FAILED', 'DINGTALK_UPSTREAM_BUSY',
            ].includes(code)
          : status === undefined || status === 429 || status >= 500)
        // A passive outage is not evidence that the last validated options are
        // invalid. Keep resumed editors/pickers intact; explicit reads and the
        // server's preview/submission checks still report any failure normally.
        if (background && reimbursementOptions.value && !reimbursementOptionsError.value && transient) return
        appliedOptionObservationVersion = observation
        reimbursementOptionsErrorCode.value = code ?? ''
        reimbursementOptionsError.value = apiErrorMessage(
          error,
          '报销选项加载失败，请重试',
        )
      }
    } finally {
      releaseRequest(context)
      if (requestVersion === reimbursementOptionsRequestVersion) {
        loadingReimbursementOptions.value = false
        if (activeReimbursementOptionsController === context.controller) {
          activeReimbursementOptionsController = null
        }
      }
    }
  }

  async function loadTravelApprovals(
    query: Omit<ListOaTravelApprovalsOptions, 'signal'> = {},
  ): Promise<void> {
    const requestVersion = ++travelApprovalsRequestVersion
    const observation = ++optionObservationVersion
    activeTravelApprovalsController?.abort()
    const context = requestContext()
    const guard = currentDraft.value ? draftReadGuard(currentDraft.value.id, currentIntentVersion) : undefined
    activeTravelApprovalsController = context.controller
    loadingTravelApprovals.value = true
    try {
      const result = await listOaTravelApprovals({
        ...query,
        signal: context.controller.signal,
      })
      if (
        !accepts(context)
        || requestVersion !== travelApprovalsRequestVersion
      ) return
      if (result.reimbursementOptions) {
        if (observation < appliedOptionObservationVersion) return
        if (result.reimbursementOptions.templateConfigVersion !== result.templateConfigVersion) {
          appliedOptionObservationVersion = Math.max(appliedOptionObservationVersion, observation)
          travelApprovalsErrorCode.value = 'OA_TEMPLATE_CONFIGURATION_CHANGED'
          travelApprovalsError.value = '审批与报销选项不一致，请重新查询'
          return
        }
        if (!applyReimbursementOptions(result.reimbursementOptions, observation)) return
      }
      if (
        reimbursementOptions.value !== null
        && result.templateConfigVersion !== reimbursementOptions.value.templateConfigVersion
      ) {
        clearTravelApprovals()
        travelApprovalsErrorCode.value = 'OA_TEMPLATE_CONFIGURATION_CHANGED'
        travelApprovalsError.value = '审批模板配置已更新，请重新加载报销选项和出差审批'
        return
      }
      travelApprovals.value = result.items
      travelApprovalQueryWindow.value = result.queryWindow
      travelApprovalTemplateConfigVersion.value = result.templateConfigVersion
      travelApprovalsError.value = ''
      travelApprovalsErrorCode.value = ''
    } catch (error) {
      if (
        accepts(context)
        && requestVersion === travelApprovalsRequestVersion
        && !isCancellation(error)
      ) {
        if (isDelegationContextError(error)) {
          observeDelegationDenial(context, guard)
          return
        }
        if (observation < appliedOptionObservationVersion) return
        appliedOptionObservationVersion = observation
        travelApprovalsErrorCode.value = apiErrorCode(error) ?? ''
        travelApprovalsError.value = apiErrorMessage(
          error,
          '出差审批加载失败，请重试',
        )
      }
    } finally {
      releaseRequest(context)
      if (requestVersion === travelApprovalsRequestVersion) {
        loadingTravelApprovals.value = false
        if (activeTravelApprovalsController === context.controller) {
          activeTravelApprovalsController = null
        }
      }
    }
  }

  async function recoverDraft(sourceId: string, revision: number): Promise<ReimbursementDraft> {
    const context = requestContext()
    const intentVersion = currentIntentVersion
    const guard = currentDraft.value ? draftReadGuard(currentDraft.value.id, intentVersion) : null
    try {
      const restored = await recoverReimbursementDraft(sourceId, revision, { signal: context.controller.signal })
      if (!accepts(context) || intentVersion !== currentIntentVersion) throw new Error('当前报销已变化，请重新进入恢复结果')
      await loadDraft(restored.id, true)
      if (!currentDraft.value || currentDraft.value.id !== restored.id || loadError.value) {
        throw new Error(loadError.value || '恢复后的报销读取失败，请重试')
      }
      return currentDraft.value
    } catch (error) {
      if (guard && apiErrorCode(error) === 'REIMBURSEMENT_DRAFT_REPLACED') observeReadOnlyFailure(error, context, guard)
      throw error
    } finally { releaseRequest(context) }
  }

  async function loadDraft(
    draftId: string,
    keepCurrent = false,
    shouldAdopt?: (read: DraftRead) => boolean,
    history = false,
  ): Promise<boolean> {
    if (filePipeline) cancelFilePipeline(filePipeline.id)
    const previousDraftId = currentDraft.value?.id
    const intentVersion = previousDraftId === draftId
      ? currentIntentVersion
      : ++currentIntentVersion
    if (!keepCurrent && previousDraftId !== undefined && previousDraftId !== draftId) {
      currentDraft.value = null
      files.value = []
      pendingUploads.value = []
    }
    invalidateDetailRead()
    const requestVersion = ++detailRequestVersion
    const context = requestContext()
    const guard = draftReadGuard(draftId, intentVersion)
    activeDetailRead = {
      controller: context.controller,
      draftId,
      intentVersion,
      requestVersion,
    }
    loadingCurrentDraft.value = true
    loadError.value = ''
    try {
      const result = await readConsistentDraft(draftId, { signal: context.controller.signal, ...(history ? { history } : {}) })
      if (requestVersion !== detailRequestVersion || !acceptsDraftRead(context, guard)
        || result.draft.id !== draftId) return false
      if (shouldAdopt && !shouldAdopt(result)) return false
      return adoptDraftRead(result, context, guard)
    } catch (error) {
      const canHandleFailure = (
        accepts(context)
        && intentVersion === currentIntentVersion
        && requestVersion === detailRequestVersion
        && !isCancellation(error)
      )
      if (
        canHandleFailure
        && apiErrorCode(error) === 'REIMBURSEMENT_DRAFT_NOT_FOUND'
      ) {
        tombstoneDraft(draftId)
      } else if (canHandleFailure) {
        if (!history && isDelegationContextError(error)) observeDelegationDenial(context, guard)
        loadError.value = apiErrorMessage(error, '报销内容加载失败，请重试')
      }
    } finally {
      releaseRequest(context)
      if (requestVersion === detailRequestVersion) {
        loadingCurrentDraft.value = false
        if (activeDetailRead?.controller === context.controller) activeDetailRead = null
      }
    }
    return false
  }

  async function refreshCurrentFiles(): Promise<'revision-changed' | undefined> {
    if (fileRefreshFlight) return fileRefreshFlight
    const target = requireCurrentDraft()
    const draftId = target.id
    const revision = target.revision
    const intentVersion = currentIntentVersion
    const guard = draftReadGuard(draftId, intentVersion)
    const context = requestContext()
    const operation = (async () => {
      try {
        const result = await listReimbursementDraftFiles(draftId, {
          signal: context.controller.signal,
        })
        if (
          acceptsDraftRead(context, guard)
          && currentDraft.value?.id === draftId
          && currentDraft.value.revision === revision
          && result.draftId === draftId
        ) {
          if (result.revision !== revision) return 'revision-changed' as const
          applyFileRead(result.items, result.pendingUploads ?? [])
        }
        return undefined
      } catch (error) {
        if (isDelegationContextError(error)) observeDelegationDenial(context, guard)
        throw error
      } finally {
        releaseRequest(context)
      }
    })().finally(() => {
      if (fileRefreshFlight === operation) fileRefreshFlight = null
    })
    fileRefreshFlight = operation
    return operation
  }

  async function createDraft(
    input: ReimbursementDraftInput,
    reuseExisting = false,
    expectedDepartment?: ReimbursementDraftDepartment,
    replaceCurrent?: { id: string; revision: number },
  ): Promise<ReimbursementDraft> {
    const intentVersion = ++currentIntentVersion
    invalidateDetailRead()
    const context = requestContext()
    let createdDraftId: string | null = null
    pendingMutations.value += 1
    mutationError.value = ''
    revisionConflict.value = false
    try {
      const created = await createReimbursementDraft(input, {
        signal: context.controller.signal,
        ...(reimbursementKind.value === 'general' ? { kind: reimbursementKind.value } : {}),
        ...(reuseExisting ? { reuseExisting: true } : {}),
        ...(replaceCurrent ? { replaceCurrent } : {}),
        ...(expectedDepartment ? { expectedDepartment } : {}),
      })
      createdDraftId = created.id
      if (reuseExisting && accepts(context) && intentVersion === currentIntentVersion) {
        const guard = draftReadGuard(created.id, intentVersion)
        const result = await readConsistentDraft(created.id, { signal: context.controller.signal })
        if (result.draft.workspaceRetired) {
          throw new Error('当前报销已变化，请重新读取当前报销')
        }
        adoptDraftRead(result, context, guard)
        return result.draft
      }
      if (
        intentVersion === currentIntentVersion
        && adoptDraft(created, context)
      ) {
        files.value = []
        pendingUploads.value = []
      }
      return created
    } catch (error) {
      if (
        accepts(context)
        && intentVersion === currentIntentVersion
        && !isCancellation(error)
      ) {
        mutationError.value = apiErrorMessage(error, '报销内容创建失败，请重试')
      }
      throw error
    } finally {
      releaseRequest(context)
      if (context.epoch === lifecycleEpoch) {
        if (createdDraftId !== null) advanceDraftState(createdDraftId)
        pendingMutations.value -= 1
      }
    }
  }

  function requireCurrentDraft(): ReimbursementDraft {
    if (currentDraft.value === null) throw new Error('报销内容尚未加载，请稍后重试')
    return currentDraft.value
  }

  async function reloadAuthoritativeDraft(
    context: RequestContext,
    guard: DraftReadGuard,
  ): Promise<boolean> {
    const { draftId } = guard
    if (
      !acceptsDraftRead(context, guard)
      || currentDraft.value?.id !== draftId
    ) return false
    const refresh = requestContext()
    try {
      const result = await readConsistentDraft(draftId, { signal: refresh.controller.signal })
      if (!acceptsDraftRead(context, guard) || currentDraft.value?.id !== draftId) return false
      return adoptDraftRead(result, refresh, guard)
    } catch (error) {
      if (isDelegationContextError(error) && observeReadOnlyFailure(error, context, guard)) throw error
      if (
        !isCancellation(error)
        && apiErrorCode(error) === 'REIMBURSEMENT_DRAFT_NOT_FOUND'
        && accepts(context)
        && accepts(refresh)
      ) {
        tombstoneDraft(draftId)
        return true
      }
      return false
    } finally {
      releaseRequest(refresh)
    }
  }

  async function confirmMissingDraft(draftId: string, context: RequestContext): Promise<boolean> {
    if (!accepts(context)) return false
    const stateGeneration = draftStateGeneration(draftId)
    const refresh = requestContext()
    try {
      await getReimbursementDraft(draftId, { signal: refresh.controller.signal })
      return false
    } catch (error) {
      if (!accepts(context) || !accepts(refresh) || stateGeneration !== draftStateGeneration(draftId)
        || apiErrorCode(error) !== 'REIMBURSEMENT_DRAFT_NOT_FOUND') return false
      tombstoneDraft(draftId)
      return true
    } finally {
      releaseRequest(refresh)
    }
  }

  async function performMutation<T extends RevisionedResult>(
    request: (
      draftId: string,
      expectedRevision: number,
      signal: AbortSignal,
    ) => Promise<T>,
    apply: (result: T, draftId: string, context: RequestContext) => void,
    fallbackMessage: string,
    options: MutationOptions<T> = {},
  ): Promise<T> {
    let target = requireCurrentDraft()
    const draftId = target.id
    const originalFiles = files.value
    const originalPending = pendingUploads.value
    let expectedRevision = options.pipeline?.unverifiedRevision ?? target.revision
    let retryScope = options.retryRevisionConflictOnce ? saveScope(target, files.value, pendingUploads.value) : null
    const intentVersion = currentIntentVersion
    advanceDraftState(draftId)
    const refreshGuard = draftReadGuard(draftId, intentVersion)
    const context = requestContext()
    options.pipeline?.controllers.add(context.controller)
    pendingMutations.value += 1
    mutationError.value = ''
    revisionConflict.value = false
    try {
      while (true) {
        try {
          if (unconfirmedSave?.draftId === draftId && unconfirmedSave.epoch === lifecycleEpoch
            && unconfirmedSave.intent === intentVersion) {
            const reconciled = await reconcileUnconfirmedSave(draftId, context, options.pipeline)
            if (reconciled) {
              target = reconciled
              expectedRevision = reconciled.revision
            }
          }
          const result = await request(draftId, expectedRevision, context.controller.signal)
          if (
            accepts(context)
            && intentVersion === currentIntentVersion
            && currentDraft.value?.id === draftId
          ) {
            apply(result, draftId, context)
          }
          return result
        } catch (error) {
          const cancelled = isCancellation(error)
          if (!cancelled && observeReadOnlyFailure(error, context, refreshGuard)) throw error
          const errorCode = apiErrorCode(error)
          const conflict = errorCode === 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT'
            || error instanceof UnconfirmedSaveConflict || error instanceof MaterialEditConflict
          const benign = errorCode !== null && options.benignErrorCodes?.includes(errorCode) === true
          const shouldReload = !benign && !options.pipeline && (conflict || options.reloadAfterFailure === true)
          const refreshed = accepts(context) && !cancelled && shouldReload
            ? await reloadAuthoritativeDraft(context, refreshGuard) : false
          const readback = currentDraft.value?.id === draftId ? currentDraft.value : null
          const refreshedRevision = readback?.revision ?? null
          const removedFileIds = new Set(options.removingFileIds?.filter((id) =>
            !files.value.some((file) => file.id === id && file.status === 'ACTIVE')))
          const detachedFileId = refreshed ? options.detachedFileAfterReadback?.() : undefined
          if (detachedFileId) removedFileIds.add(detachedFileId)
          // A newer revision is safe to reuse only if the server still holds the
          // same business input. The view may still be editing the old snapshot.
          // Approval readback handles derived fields separately. Neither it nor
          // a single OCR attempt can account for changes to other materials.
          const awaitingOcr = options.ocrFileId ? new Set([options.ocrFileId]) : undefined
          const materialsChanged = refreshed && (options.reconcileApprovalReadback || awaitingOcr)
            && (JSON.stringify(originalPending) !== JSON.stringify(pendingUploads.value)
              || reviewFileSignature(originalFiles, awaitingOcr) !== reviewFileSignature(files.value, awaitingOcr))
          const inputChanged = materialsChanged || refreshed && readback !== null && !options.reconcileApprovalReadback
            && (inputSignature(readback.input) !== inputSignature(inputAfterRemovingFiles(target.input, removedFileIds))
              || JSON.stringify(readback.relatedApprovals) !== JSON.stringify(target.relatedApprovals)
              || readback.department.id !== target.department.id
              || readback.workspaceRetired || readback.recoveryPending
              || !['DRAFT', 'REVIEW_READY'].includes(readback.status))
          if (refreshed && readback && !(error instanceof UnconfirmedSaveConflict || error instanceof MaterialEditConflict) && !inputChanged
            && accepts(context) && intentVersion === currentIntentVersion) {
            if (!conflict && removedFileIds.size) lastDetachedFileIds.value = removedFileIds
            const reconciled = options.reconcileReadback?.(readback, error)
            if (reconciled) return reconciled
          }
          if (
            errorCode === 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT'
            && refreshed
            && !inputChanged
            && retryScope !== null
            && readback && refreshedRevision !== null
            && refreshedRevision > expectedRevision
            && sameDepartment(readback.department, target.department)
            && retryScope === saveScope(readback, files.value, pendingUploads.value)
            && accepts(context)
            && intentVersion === currentIntentVersion
          ) {
            retryScope = null
            expectedRevision = refreshedRevision
            continue
          }
          if (
            accepts(context)
            && intentVersion === currentIntentVersion
            && currentDraft.value?.id === draftId
            && !cancelled
          ) {
            if (benign) {
              mutationError.value = ''
            } else if (conflict || inputChanged) {
              revisionConflict.value = true
              mutationError.value = refreshed
                ? '报销内容在操作期间已更新，请核对最新报销内容后重新操作'
                : '报销内容在操作期间已更新，但最新内容加载失败；请手动重新加载'
            } else if (!options.reportFailureInFileRow) {
              const message = apiErrorMessage(error, fallbackMessage)
              mutationError.value = options.reloadAfterFailure
                ? refreshed
                  ? `${message}；已同步报销内容最新状态`
                  : `${message}；最新状态同步失败，请手动重新加载`
                : message
            }
          }
          throw error
        }
      }
    } finally {
      options.pipeline?.controllers.delete(context.controller)
      releaseRequest(context)
      if (context.epoch === lifecycleEpoch) {
        advanceDraftState(draftId)
        pendingMutations.value -= 1
      }
    }
  }

  function mutateCurrent<T extends RevisionedResult>(
    request: (draftId: string, expectedRevision: number, signal: AbortSignal) => Promise<T>,
    apply: (result: T, draftId: string, context: RequestContext) => void,
    fallbackMessage: string,
    options: MutationOptions<T> = {},
  ): Promise<T> {
    if (filePipeline) return Promise.reject(new Error('请等待本批文件处理完成'))
    const draftId = requireCurrentDraft().id
    const epoch = lifecycleEpoch
    const run = () => {
      if (epoch !== lifecycleEpoch || currentDraft.value?.id !== draftId) {
        throw new Error('当前报销已切换，请重新操作')
      }
      return performMutation(request, apply, fallbackMessage, options)
    }
    const operation = mutationQueue ? mutationQueue.then(run) : run()
    const settled = operation.catch(() => undefined).finally(() => {
      if (mutationQueue === settled) mutationQueue = null
    })
    mutationQueue = settled
    return operation
  }

  function applyDraftMutation(
    result: ReimbursementDraft,
    draftId: string,
    context: RequestContext,
  ): void {
    adoptDraft(result, context, draftId)
  }

  function applyFileMutation(
    result: ReimbursementDraftFileMutation,
    draftId: string,
    context: RequestContext,
  ): void {
    if (result.draftId !== draftId) return
    const previous = files.value.find(file => file.id === result.file.id)
    const detached = previous && (previous.role !== result.file.role || previous.attachmentKind !== result.file.attachmentKind)
      ? new Set([result.file.id]) : undefined
    if (adoptFileRevision(draftId, result.revision, context, detached)) upsertFile(result.file)
  }

  async function reconcileUnconfirmedSave(
    draftId: string, context: RequestContext, pipeline?: FilePipeline,
  ): Promise<ReimbursementDraft | null> {
    const previous = unconfirmedSave
    if (!previous || previous.draftId !== draftId || previous.epoch !== lifecycleEpoch
      || previous.intent !== currentIntentVersion) return null
    const { draft: readback, files: currentFiles, pendingUploads: pending } = await readConsistentDraft(
      draftId, { signal: context.controller.signal },
    )
    if (!accepts(context) || previous.epoch !== lifecycleEpoch
      || previous.intent !== currentIntentVersion || currentDraft.value?.id !== draftId
      || (pipeline && !isFilePipelineActive(pipeline.id))) {
      throw new DOMException('Save context changed', 'AbortError')
    }
    const signature = inputSignature(readback.input)
    if (readback.id !== draftId || !['DRAFT', 'REVIEW_READY'].includes(readback.status)
      || readback.workspaceRetired || readback.recoveryPending
      || !sameDepartment(readback.department, previous.department)
      || (signature !== previous.attempted && signature !== previous.baseline)) {
      throw new UnconfirmedSaveConflict('报销内容已发生变化，请核对最新报销内容')
    }
    if (saveScope(readback, currentFiles, pending) !== previous.scope) {
      throw new UnconfirmedSaveConflict('材料信息已变化，请核对最新报销内容')
    }
    if (!adoptDraft(readback, context, draftId)) {
      throw new DOMException('Save context changed', 'AbortError')
    }
    // The first upload starts its pipeline before this read. Its baseline may
    // advance only to this proven result of our own save, before any file runs.
    if (pipeline) pipeline.inputSignature = inputSignature(readback.input)
    if (unconfirmedSave === previous) unconfirmedSave = null
    return readback
  }

  function acknowledgeDraftInput(draftId: string, revision: number): void {
    // A full form hydration has adopted this server input. An automatic
    // readback alone must not abandon the unresolved write's comparison base.
    if (currentDraft.value?.id !== draftId || currentDraft.value.revision !== revision) return
    if (unconfirmedSave?.draftId === draftId && unconfirmedSave.epoch === lifecycleEpoch
      && unconfirmedSave.intent === currentIntentVersion) unconfirmedSave = null
  }

  async function saveDraft(input: ReimbursementDraftInput): Promise<ReimbursementDraft> {
    const payload = JSON.parse(JSON.stringify(input)) as ReimbursementDraftInput
    const desired = inputSignature(payload)
    return mutateCurrent(
      async (draftId, revision, signal) => {
        const epoch = lifecycleEpoch
        const intent = currentIntentVersion
        const acceptsSave = () => !signal.aborted && epoch === lifecycleEpoch
          && intent === currentIntentVersion && currentDraft.value?.id === draftId
        const editable = (draft: ReimbursementDraft) => draft.id === draftId
          && ['DRAFT', 'REVIEW_READY'].includes(draft.status) && !draft.workspaceRetired && !draft.recoveryPending
        const baseline = requireCurrentDraft()
        const previous = unconfirmedSave
        const attempt: UnconfirmedSave = {
          draftId, epoch, intent, baseline: inputSignature(baseline.input), attempted: desired,
          scope: saveScope(baseline, files.value, pendingUploads.value), department: { ...baseline.department },
        }
        try {
          const result = await updateReimbursementDraft(draftId, revision, payload, { signal })
          if (acceptsSave() && unconfirmedSave === previous) unconfirmedSave = null
          return result
        } catch (error) {
          const uncertain = !isCancellation(error) && (apiErrorCode(error) === null
            || (axios.isAxiosError(error) && (error.response?.status ?? 0) >= 500))
          if (!uncertain || !acceptsSave()) throw error
          unconfirmedSave = attempt
          let readback: DraftRead | null = null
          try {
            readback = await readConsistentDraft(draftId, { signal })
          } catch (readError) {
            if (isDelegationContextError(readError)) throw readError
            // Retry reconciles other failures before another write.
          }
          if (readback && acceptsSave() && editable(readback.draft)
            && saveScope(readback.draft, readback.files, readback.pendingUploads) === attempt.scope
            && inputSignature(readback.draft.input) === desired) {
            if (unconfirmedSave === attempt) unconfirmedSave = null
            return readback.draft
          }
          throw error
        }
      },
      applyDraftMutation,
      '报销内容保存失败，请重试',
      { retryRevisionConflictOnce: true },
    )
  }

  async function deleteDraft(
    draftId: string,
    expectedRevision: number,
  ): Promise<ReimbursementDraftDeletion> {
    const intentVersion = currentIntentVersion
    advanceDraftState(draftId)
    const refreshGuard = draftReadGuard(draftId, intentVersion)
    const context = requestContext()
    pendingMutations.value += 1
    mutationError.value = ''
    revisionConflict.value = false
    try {
      const result = await deleteReimbursementDraft(
        draftId,
        expectedRevision,
        { signal: context.controller.signal },
      )
      if (result.deletedDraftId !== draftId) {
        throw new Error('报销内容删除响应无效，请刷新后确认报销内容状态')
      }
      if (!accepts(context)) return result
      tombstoneDraft(draftId)
      return result
    } catch (error) {
      const cancelled = isCancellation(error)
      const conflict = apiErrorCode(error) === 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT'
      const targetsCurrentDraft = intentVersion === currentIntentVersion
        && currentDraft.value?.id === draftId
      const refreshed = !cancelled
        ? targetsCurrentDraft
          ? await reloadAuthoritativeDraft(context, refreshGuard)
          : await confirmMissingDraft(draftId, context)
        : false
      if (accepts(context) && !cancelled) {
        if (conflict) {
          revisionConflict.value = true
          mutationError.value = refreshed
            ? '报销内容在删除期间已更新，已加载最新内容；请检查后重新删除'
            : '报销内容在删除期间已更新，未删除报销内容；请刷新后重试'
        } else {
          const message = apiErrorMessage(error, '报销内容删除失败，请重试')
          mutationError.value = refreshed
            ? `${message}；已同步报销内容最新状态`
            : `${message}；最新状态同步失败，请手动重新加载`
        }
      }
      throw error
    } finally {
      releaseRequest(context)
      if (context.epoch === lifecycleEpoch) {
        advanceDraftState(draftId)
        pendingMutations.value -= 1
      }
    }
  }

  async function deleteCurrentDraft(): Promise<ReimbursementDraftDeletion> {
    const target = requireCurrentDraft()
    return deleteDraft(target.id, target.revision)
  }

  async function saveRelatedApprovals(
    selections: ReimbursementRelatedApprovalSelection[],
    retryRevision?: number,
  ): Promise<ReimbursementDraft> {
    const confirmed = requireCurrentDraft()
    return mutateCurrent(
      async (draftId, revision, signal) => {
        if (retryRevision !== undefined) {
          const latest = await getReimbursementDraft(draftId, { signal })
          if (draftId !== confirmed.id || latest.id !== draftId
            || revision !== retryRevision || latest.revision !== retryRevision
            || JSON.stringify(latest.relatedApprovals) !== JSON.stringify(confirmed.relatedApprovals)) {
            throw new UnconfirmedSaveConflict('审批已变化，请核对后重新取消关联')
          }
        }
        return replaceReimbursementRelatedApprovals(draftId, revision, selections, { signal })
      },
      applyDraftMutation,
      '关联出差审批保存失败，请重试',
      { reloadAfterFailure: true, reconcileApprovalReadback: true },
    )
  }

  async function markReviewReady(confirmedFiles = reviewFileSignature(files.value)): Promise<ReimbursementDraft> {
    return mutateCurrent(
      async (draftId, revision, signal) => {
        const list = await listReimbursementDraftFiles(draftId, { signal })
        if (signal.aborted || currentDraft.value?.id !== draftId) throw new DOMException('Draft changed', 'AbortError')
        if (list.draftId !== draftId || list.revision !== revision || list.pendingUploads?.length
          || confirmedFiles !== reviewFileSignature(list.items)) {
          throw new MaterialEditConflict('材料清单已变化，请核对最新报销内容')
        }
        return markReimbursementDraftReviewReady(draftId, revision, { signal })
      },
      applyDraftMutation,
      '报销内容检查失败，请核对内容后重试',
      { reloadAfterFailure: true },
    )
  }

  async function saveGeneralApprovals(instanceIds: string[]): Promise<ReimbursementDraft> {
    return mutateCurrent(
      (draftId, revision, signal) => replaceGeneralApprovals(draftId, revision, instanceIds, signal),
      applyDraftMutation,
      '关联审批保存失败，请重试',
      { reloadAfterFailure: true },
    )
  }

  async function uploadFile(
    file: File,
    role: ReimbursementDraftFileRole = 'EXPENSE_SOURCE',
    attachmentKind: ReimbursementDraftFile['attachmentKind'] = 'other',
    autoClassify = false,
    pipelineId?: number,
    manualItineraryAssociation = false,
    uploadOperationId?: string,
  ): Promise<ReimbursementDraftFileMutation> {
    if (uploading.value) throw new Error('已有文件正在上传，请稍后再试')
    const pipeline = pipelineId === undefined ? null : requireFilePipeline(pipelineId)
    if (pipeline && !autoClassify) throw new Error('并行上传只支持本批自动分类材料')
    if (pipeline) pipeline.uploading = true
    const requestVersion = ++uploadRequestVersion
    uploading.value = true
    const benignErrorCodes = ['REIMBURSEMENT_FILE_DUPLICATE']
    if (attachmentKind !== 'other') benignErrorCodes.push('FILE_TOO_LARGE')
    try {
      const result = await (pipeline ? performMutation : mutateCurrent)(
        (draftId, revision, signal) => uploadReimbursementDraftFile(
          draftId,
          revision,
          file,
          {
            role,
            attachmentKind,
            ...(autoClassify ? { autoClassify: true } : {}),
            ...(manualItineraryAssociation ? { manualItineraryAssociation: true } : {}),
            ...(uploadOperationId ? { uploadOperationId } : {}),
            signal,
          },
        ),
        pipeline ? (result, draftId, context) => applyPipelineFileMutation(result, draftId, context, pipeline) : applyFileMutation,
        '文件上传失败，请检查格式后重试',
        pipeline
          ? { pipeline, benignErrorCodes }
          : {
              reloadAfterFailure: true,
              benignErrorCodes,
              reconcileReadback: (draft, error) => {
                if (!uploadOperationId) return
                if (axios.isAxiosError(error) && error.response && error.response.status < 500
                  && apiErrorCode(error) !== 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT') return
                // FormData escapes these bytes in multipart filenames before the server reads them.
                const wireName = file.name.replace(/["\r\n]/g, value => encodeURIComponent(value))
                const basename = wireName.replace(/\\/g, '/').split('/').at(-1)?.trim() ?? ''
                const storedName = Array.from(basename).slice(0, 255).join('') || '票据'
                const uploaded = files.value.find(candidate => candidate.uploadOperationId === uploadOperationId
                  && candidate.status === 'ACTIVE' && candidate.role === role
                  && candidate.attachmentKind === attachmentKind && candidate.sizeBytes === file.size
                  && candidate.name === storedName
                  && Boolean(candidate.materialClassification?.manualAssociation) === manualItineraryAssociation)
                if (uploaded) return { draftId: draft.id, revision: draft.revision, file: uploaded }
              },
            },
      )
      if (pipeline && isFilePipelineActive(pipeline.id)) pipeline.uploadedIds.add(result.file.id)
      return result
    } catch (error) {
      if (
        pipeline
        && isFilePipelineActive(pipeline.id)
        && apiErrorCode(error) !== 'REIMBURSEMENT_FILE_DUPLICATE'
      ) {
        pipeline.needsRefresh = true
        await refreshPipelineRevision(pipeline).catch(() => undefined)
      }
      throw error
    } finally {
      if (pipeline) pipeline.uploading = false
      if (requestVersion === uploadRequestVersion) {
        uploading.value = false
      }
    }
  }

  async function updateFile(
    fileId: string,
    change: Omit<ReimbursementDraftFileUpdate, 'expectedRevision'>,
  ): Promise<ReimbursementDraftFileMutation> {
    const previous = files.value.find(file => file.id === fileId)
    const baseline = JSON.stringify(previous)
    let revisionAtAttempt = 0
    const purposeChanged = Boolean(previous && (
      (change.role !== undefined && change.role !== previous.role)
      || (change.attachmentKind !== undefined && change.attachmentKind !== previous.attachmentKind)
    ))
    const verifiedReadbackFile = () => files.value.find(file => file.id === fileId && matchesMaterialFileUpdate(file, change))
    return mutateCurrent(
      async (draftId, revision, signal) => {
        const readback = await listReimbursementDraftFiles(draftId, { signal })
        const current = readback.items.find(file => file.id === fileId)
        if (readback.draftId !== draftId || readback.revision !== revision || !current
          || JSON.stringify(current) !== baseline) {
          throw new MaterialEditConflict('材料信息已变化，请关闭后重新打开核对')
        }
        revisionAtAttempt = revision
        return updateReimbursementDraftFile(draftId, fileId, { expectedRevision: revision, ...change }, { signal })
      },
      applyFileMutation,
      '文件信息保存失败，请重试',
      {
        reloadAfterFailure: true,
        detachedFileAfterReadback: () =>
          purposeChanged && (currentDraft.value?.revision ?? 0) > revisionAtAttempt && verifiedReadbackFile() ? fileId : undefined,
        reconcileReadback: (draft, error) => {
          if (draft.revision <= revisionAtAttempt || (axios.isAxiosError(error) && error.response && error.response.status < 500)) return
          const file = verifiedReadbackFile()
          if (file) return { draftId: draft.id, revision: draft.revision, file }
        },
      },
    )
  }

  async function removeFile(fileId: string): Promise<ReimbursementDraftFileDeletion> {
    return mutateCurrent(
      (draftId, revision, signal) => deleteReimbursementDraftFile(
        draftId,
        fileId,
        revision,
        { signal },
      ),
      (result, draftId, context) => {
        if (result.draftId !== draftId) return
        if (adoptFileRevision(draftId, result.revision, context, new Set([result.deletedFileId]))) {
          files.value = files.value.filter((file) => file.id !== result.deletedFileId)
        }
      },
      '文件删除失败，请重试',
      { reloadAfterFailure: true, removingFileIds: [fileId] },
    )
  }

  async function clearFiles(confirmedRevision: number): Promise<Awaited<ReturnType<typeof clearReimbursementDraftFiles>>> {
    return mutateCurrent(
      (draftId, revision, signal) => {
        if (revision !== confirmedRevision) throw new UnconfirmedSaveConflict('材料已变化，请重新确认清空范围')
        return clearReimbursementDraftFiles(draftId, confirmedRevision, { signal })
      },
      (result, draftId, context) => {
        if (result.draftId !== draftId) return
        const removed = new Set(result.deletedFileIds)
        if (adoptFileRevision(draftId, result.revision, context, removed)) {
          files.value = files.value.filter((file) => !removed.has(file.id))
        }
      },
      '清空文件失败，请重试',
      { reloadAfterFailure: true, removingFileIds: files.value
        .filter((file) => file.status === 'ACTIVE' || file.status === 'DELETING').map((file) => file.id) },
    )
  }

  async function recognizeFile(
    fileId: string,
    tripYear?: number,
    pipelineId?: number,
  ): Promise<ReimbursementDraftFileMutation> {
    const pipeline = pipelineId === undefined ? null : requireFilePipeline(pipelineId)
    let attempt: { revision: number; evidence: string; manualState: string } | undefined
    if (pipeline) {
      if (pipeline.recognizing || !pipeline.uploadedIds.has(fileId) || pipeline.recognizedIds.has(fileId)) {
        throw new Error('本批仅可逐份识别已上传的新文件')
      }
      pipeline.recognizing = true
      pipeline.recognizedIds.add(fileId)
    }
    try {
      return await (pipeline ? performMutation : mutateCurrent)(
        (draftId, revision, signal) => {
          if (!pipeline) {
            const file = files.value.find(candidate => candidate.id === fileId)
            attempt = file ? {
              revision, evidence: fileRecognitionEvidence(file), manualState: manualMaterialState(file),
            } : undefined
          }
          return recognizeReimbursementDraftFile(
            draftId,
            fileId,
            {
              expectedRevision: revision,
              ...(tripYear === undefined ? {} : { tripYear }),
              ...(pipeline ? { allowUploadOverlap: true } : {}),
            },
            { signal },
          )
        },
        pipeline ? (result, draftId, context) => applyPipelineFileMutation(result, draftId, context, pipeline) : applyFileMutation,
        '票据识别失败，请重试或手工填写',
        pipeline ? { pipeline, reportFailureInFileRow: true } : {
          reloadAfterFailure: true,
          retryRevisionConflictOnce: true,
          ocrFileId: fileId,
          reconcileReadback: (draft, error) => {
            if (!attempt || draft.revision !== attempt.revision + 1
              || (axios.isAxiosError(error) && error.response && error.response.status < 500)) return
            const file = files.value.find(candidate => candidate.id === fileId)
            // Manual edits can change which OCR dates the server shows at the same next revision.
            if (file?.status === 'ACTIVE' && file.ocrStatus !== 'NOT_REQUESTED'
              && manualMaterialState(file) === attempt.manualState
              && fileRecognitionEvidence(file) !== attempt.evidence) {
              return { draftId: draft.id, revision: draft.revision, file }
            }
          },
        },
      )
    } catch (error) {
      if (pipeline) {
        pipeline.missingOcrResponses.add(fileId)
        pipeline.needsRefresh = true
      }
      throw error
    } finally {
      if (pipeline) pipeline.recognizing = false
    }
  }

  async function refreshGeneralPreviewOptions(
    target: ReimbursementDraft, error: unknown, nativeDownloadStarted = false,
  ): Promise<void> {
    if (target.kind !== 'general' || target.status === 'LOCKED') return
    const code = apiErrorCode(error)
    const kind = reimbursementOptionErrorKind(code)
    if (nativeDownloadStarted || code === 'REIMBURSEMENT_PREVIEW_CHANGED'
      || kind === 'selection' || kind === 'general-template' || kind === 'draft-template-changed') {
      await loadReimbursementOptions({ storedOnly: true })
    }
  }

  function syncOptionsAfterPreview(target: ReimbursementDraft): void {
    if (target.kind === 'general' && target.status !== 'LOCKED') {
      void loadReimbursementOptions({ background: true, storedOnly: true })
    }
  }

  function beginPreview(signal?: AbortSignal) {
    const target = requireCurrentDraft()
    const { id: draftId, revision } = target
    const intentVersion = currentIntentVersion
    const refreshGuard = draftReadGuard(draftId, intentVersion)
    const requestVersion = ++previewRequestVersion
    activePreviewController?.abort()
    const context = requestContext()
    const cancel = () => context.controller.abort()
    if (signal?.aborted) cancel()
    else signal?.addEventListener('abort', cancel, { once: true })
    activePreviewController = context.controller
    downloadingPreview.value = true
    mutationError.value = ''
    revisionConflict.value = false
    const latestRequest = () => context.epoch === lifecycleEpoch && requestVersion === previewRequestVersion
    const ownsPreview = () => latestRequest() && intentVersion === currentIntentVersion && currentDraft.value?.id === draftId
    const isCurrent = () => accepts(context) && ownsPreview() && currentDraft.value?.revision === revision
    function finish() {
      signal?.removeEventListener('abort', cancel)
      releaseRequest(context)
      if (!latestRequest()) return
      downloadingPreview.value = false
      if (activePreviewController === context.controller) activePreviewController = null
    }
    return { target, context, refreshGuard, ownsPreview, isCurrent, finish }
  }

  function reportPreviewConflict(error: unknown, refreshed: boolean): void {
    revisionConflict.value = true
    mutationError.value = withApiErrorRequestId(refreshed
      ? '报销内容在操作期间已更新，已加载最新内容；请检查后重新操作'
      : '报销内容在操作期间已更新，但最新内容加载失败；请手动重新加载', error)
  }

  async function runSavedPreview<T>(
    read: (draftId: string, revision: number, signal: AbortSignal) => Promise<T>,
    options: { signal?: AbortSignal; accept?: (result: T) => void } = {},
  ): Promise<T | undefined> {
    const { target, context, refreshGuard, ownsPreview, isCurrent, finish } = beginPreview(options.signal)
    try {
      const preview = await read(target.id, target.revision, context.controller.signal)
      if (isCurrent()) {
        options.accept?.(preview)
        syncOptionsAfterPreview(target)
        return preview
      }
    } catch (error) {
      if (observeReadOnlyFailure(error, context, refreshGuard)) throw error
      if (accepts(context) && apiErrorCode(error) === 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT') {
        const refreshed = await reloadAuthoritativeDraft(context, refreshGuard)
        // Adopting the latest revision closes the old dialog and can abort its request.
        if (ownsPreview() && (refreshed || accepts(context))) reportPreviewConflict(error, refreshed)
      } else if (isCurrent() && !isCancellation(error)) {
        await refreshGeneralPreviewOptions(target, error)
        if (isCurrent()) mutationError.value = apiErrorMessage(error, 'Excel 预览生成失败，请重试')
      }
      throw error
    } finally {
      finish()
    }
  }

  function hasEditableGeneralApprovals(): boolean {
    const draft = currentDraft.value
    return draft?.kind === 'general' && draft.status !== 'LOCKED' && !!draft.input.generalApprovalIds?.length
  }

  async function downloadExcelPreview(history = false): Promise<void> {
    await runSavedPreview(
      (draftId, revision, signal) => getReimbursementDraftExcelPreview(draftId, revision, {
        signal, hasGeneralApprovals: hasEditableGeneralApprovals(), ...(history ? { history } : {}),
      }),
      { accept: preview => downloadBlob(preview.blob, preview.filename) },
    )
  }

  function readAttachmentPreview(kind: 'excel' | 'bundle', signal: AbortSignal): Promise<Blob | undefined> {
    return runSavedPreview(
      (draftId, revision, active) => getReimbursementAttachmentPreview(
        draftId, revision, kind, active, hasEditableGeneralApprovals(),
      ),
      { signal },
    )
  }

  async function openExcelPreviewInDingTalk(history = false, signal?: AbortSignal): Promise<void> {
    const { target, context, refreshGuard, ownsPreview, isCurrent, finish } = beginPreview(signal)
    const cancelled = () => new DOMException('已取消原报销文件预览', 'AbortError')
    let nativeTicket: ReimbursementExcelPreviewTicket | undefined
    try {
      const ticket = await requestReimbursementDraftExcelPreviewTicket(target.id, target.revision, {
        signal: context.controller.signal,
        ...(history ? { history } : {}),
      })
      if (!isCurrent()) throw cancelled()
      nativeTicket = ticket
      await downloadAndOpenDingTalkDocument({
        url: new URL(ticket.downloadUrl, window.location.origin).href,
        headers: { 'X-Reimbursement-Download-Token': ticket.downloadToken },
        fileType: ticket.fileType,
        signal: context.controller.signal,
        isCurrent,
      })
      if (!isCurrent()) throw cancelled()
      syncOptionsAfterPreview(target)
    } catch (nativeError) {
      if (!isCurrent() || isCancellation(nativeError)) throw cancelled()
      const reported = nativeTicket
        ? await getNativeExcelPreviewFailure(target.id, nativeTicket.downloadToken, context.controller.signal)
          .catch(() => null)
        : null
      if (!isCurrent()) throw cancelled()
      const error = reported ?? nativeError
      if (observeReadOnlyFailure(error, context, refreshGuard)) throw error
      if (accepts(context) && apiErrorCode(error) === 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT') {
        const refreshed = await reloadAuthoritativeDraft(context, refreshGuard)
        if (ownsPreview() && accepts(context)) reportPreviewConflict(error, refreshed)
      } else if (isCurrent() && !isCancellation(error)) {
        await refreshGeneralPreviewOptions(target, error, Boolean(nativeTicket && !reported))
        if (isCurrent()) mutationError.value = apiErrorMessage(error, 'Excel 预览打开失败，请重试')
      }
      throw error
    } finally {
      finish()
    }
  }

  function reset(): void {
    delegationDenied.value = false
    fileReadError = null
    if (filePipeline) cancelFilePipeline(filePipeline.id)
    lifecycleEpoch += 1
    unconfirmedSave = null
    mutationQueue = null
    currentIntentVersion += 1
    detailRequestVersion += 1
    reimbursementOptionsRequestVersion += 1
    travelApprovalsRequestVersion += 1
    previewRequestVersion += 1
    uploadRequestVersion += 1
    for (const controller of controllers) controller.abort()
    controllers.clear()
    draftStateGenerations.clear()
    activeDetailRead = null
    activeReimbursementOptionsController = null
    activeTravelApprovalsController = null
    activePreviewController = null
    reimbursementOptions.value = null
    clearTravelApprovals()
    currentDraft.value = null
    lastDetachedFileIds.value = undefined
    files.value = []
    pendingUploads.value = []
    loadingCurrentDraft.value = false
    loadingReimbursementOptions.value = false
    loadingTravelApprovals.value = false
    pendingMutations.value = 0
    downloadingPreview.value = false
    uploading.value = false
    processingFiles.value = false
    loadError.value = ''
    reimbursementOptionsError.value = ''
    reimbursementOptionsErrorCode.value = ''
    travelApprovalsError.value = ''
    travelApprovalsErrorCode.value = ''
    mutationError.value = ''
    revisionConflict.value = false
  }

  function restoreWorkspace(read: DraftRead, options: PromiseSettledResult<OaReimbursementOptions>): void {
    reimbursementOptions.value = options.status === 'fulfilled' ? options.value : null
    reimbursementOptionsErrorCode.value = options.status === 'rejected' ? apiErrorCode(options.reason) ?? '' : ''
    reimbursementOptionsError.value = options.status === 'rejected'
      ? apiErrorMessage(options.reason, '报销选项加载失败，请重试') : ''
    currentDraft.value = read.draft
    applyFileRead(read.files, read.pendingUploads)
  }

  return {
    reimbursementKind,
    saveGeneralApprovals,
    reimbursementOptions,
    travelApprovals,
    travelApprovalQueryWindow,
    travelApprovalTemplateConfigVersion,
    currentDraft,
    lastDetachedFileIds,
    files,
    runningOcrFiles,
    pendingUploads,
    fileReadVersion,
    loadingCurrentDraft,
    loadingReimbursementOptions,
    loadingTravelApprovals,
    pendingMutations,
    downloadingPreview,
    uploading,
    processingFiles,
    loadError,
    reimbursementOptionsError,
    reimbursementOptionsErrorCode,
    travelApprovalsError,
    travelApprovalsErrorCode,
    mutationError,
    revisionConflict,
    delegationDenied,
    busy,
    loadReimbursementOptions,
    loadTravelApprovals,
    loadDraft,
    restoreWorkspace,
    refreshCurrentFiles,
    createDraft,
    recoverDraft,
    saveDraft,
    acknowledgeDraftInput,
    deleteDraft,
    deleteCurrentDraft,
    saveRelatedApprovals,
    markReviewReady,
    uploadFile,
    beginFilePipeline,
    isFilePipelineActive,
    cancelFilePipeline,
    finishFilePipeline,
    updateFile,
    removeFile,
    clearFiles,
    recognizeFile,
    downloadExcelPreview,
    readAttachmentPreview,
    openExcelPreviewInDingTalk,
    reset,
  }
})
