import { onScopeDispose, ref, shallowReactive, shallowReadonly, watch } from 'vue'
import { apiErrorCode, apiErrorMessage } from '@/api/errors'
import { getReimbursementFileContent, getReimbursementPdfPreviewLayout, getReimbursementPdfPreviewPage } from '@/api/reimbursements'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { checkPreviewCancelled, type PreviewPageSize } from './continuousPreview'

type PreviewMode = 'direct' | 'compatible'

interface MaterialPreviewOptions {
  draftId: () => string | undefined
  files: () => readonly ReimbursementDraftFile[]
  submitted: () => boolean
}

/** Owns one preview session and releases the original whenever it closes. */
export function useMaterialPreview(options: MaterialPreviewOptions) {
  const state = shallowReactive({
    generation: 0,
    visible: false,
    name: '',
    kind: 'image' as 'image' | 'pdf',
    mode: 'direct' as PreviewMode,
    url: '',
    blob: null as Blob | null,
    error: '',
    loading: false,
  })
  let previewDraftId: string | undefined
  const fileId = ref('')
  let activeRequest: AbortController | undefined
  let disposed = false

  function currentFile() {
    return options.files().find(file => file.id === fileId.value && file.status === 'ACTIVE')
  }

  function close(): void {
    state.visible = false
    activeRequest?.abort()
    activeRequest = undefined
    if (state.url) URL.revokeObjectURL(state.url)
    previewDraftId = undefined
    fileId.value = ''
    Object.assign(state, {
      visible: false, name: '', kind: 'image', mode: 'direct',
      url: '', blob: null, error: '', loading: false,
    })
  }

  async function open(file: ReimbursementDraftFile | undefined): Promise<void> {
    const draftId = options.draftId()
    if (disposed || options.submitted() || !draftId || !file || file.status !== 'ACTIVE'
      || !options.files().some(entry => entry.id === file.id && entry.status === 'ACTIVE')) return
    close()
    state.generation++
    previewDraftId = draftId
    fileId.value = file.id
    state.name = file.name
    state.kind = file.mediaType === 'application/pdf' ? 'pdf' : 'image'
    state.visible = true
    await loadOriginal(draftId, file.id)
  }

  async function loadOriginal(draftId: string, id: string): Promise<void> {
    activeRequest?.abort()
    const controller = new AbortController()
    activeRequest = controller
    state.loading = true
    try {
      const blob = await getReimbursementFileContent(draftId, id, { signal: controller.signal })
      if (activeRequest !== controller || !state.visible || draftId !== options.draftId()) return
      if (state.kind === 'pdf') state.blob = blob
      else {
        if (state.url) URL.revokeObjectURL(state.url)
        state.url = URL.createObjectURL(blob)
      }
      state.error = ''
    } catch (error) {
      if (!controller.signal.aborted) state.error = apiErrorMessage(error, '材料预览失败，请重试')
    } finally {
      if (activeRequest === controller) {
        activeRequest = undefined
        state.loading = false
      }
    }
  }

  function setMode(mode: PreviewMode): void {
    if (!state.visible || state.kind !== 'pdf' || state.mode === mode) return
    state.mode = mode
    state.error = ''
    if (mode === 'compatible' && activeRequest) {
      activeRequest.abort()
      activeRequest = undefined
      state.loading = false
    }
    if (mode === 'direct' && !state.blob && !state.loading) void retry()
  }

  function imageSource(): [string, string] {
    const file = currentFile()
    if (!previewDraftId || !file || !state.visible || state.kind !== 'pdf') throw new DOMException('已关闭预览', 'AbortError')
    return [previewDraftId, file.id]
  }

  function readPageSizes(signal: AbortSignal): Promise<PreviewPageSize[]> {
    const [draftId, id] = imageSource()
    return getReimbursementPdfPreviewLayout(draftId, id, signal)
  }

  async function readPageImage(page: number, signal: AbortSignal): Promise<Blob> {
    const [draftId, id] = imageSource()
    try {
      return (await getReimbursementPdfPreviewPage(draftId, id, page, { signal })).blob
    } catch (error) {
      if (apiErrorCode(error) !== 'PDF_PREVIEW_RESOURCE_LIMIT') throw error
      checkPreviewCancelled(signal)
      return (await getReimbursementPdfPreviewPage(draftId, id, page, { signal })).blob
    }
  }

  async function retry(): Promise<void> {
    if (!state.loading && state.visible && previewDraftId && currentFile()) {
      await loadOriginal(previewDraftId, fileId.value)
    }
  }

  watch(
    () => [options.draftId(), options.submitted(), currentFile()?.id] as const,
    () => {
      if (state.visible && (options.submitted() || previewDraftId !== options.draftId() || !currentFile())) close()
    },
    { flush: 'sync' },
  )
  onScopeDispose(() => {
    disposed = true
    close()
  })

  return { state: shallowReadonly(state), open, close, setMode, readPageSizes, readPageImage, retry }
}
