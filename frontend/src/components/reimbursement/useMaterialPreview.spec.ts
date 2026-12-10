import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, reactive, type EffectScope } from 'vue'

import { getReimbursementFileContent, getReimbursementPdfPreviewPage } from '@/api/reimbursements'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { useMaterialPreview } from './useMaterialPreview'

vi.mock('@/api/reimbursements', () => ({
  getReimbursementFileContent: vi.fn(),
  getReimbursementPdfPreviewPage: vi.fn(),
}))

function file(id = 'image', mediaType = 'image/png'): ReimbursementDraftFile {
  return {
    id, name: `${id}.${mediaType === 'application/pdf' ? 'pdf' : 'png'}`, mediaType,
    role: 'ATTACHMENT_ONLY', attachmentKind: 'other', status: 'ACTIVE',
    sortOrder: 0, sizeBytes: 10, ocrStatus: 'NOT_REQUESTED', ocrResult: null,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const image = new Blob(['synthetic-image'], { type: 'image/png' })
const pdf = new Blob(['synthetic-pdf'], { type: 'application/pdf' })

describe('material preview lifecycle', () => {
  let scope: EffectScope
  let context: { draftId: string | undefined; submitted: boolean; files: ReimbursementDraftFile[] }
  let preview: ReturnType<typeof useMaterialPreview>
  let createUrl: ReturnType<typeof vi.fn<(blob: Blob | MediaSource) => string>>
  let revokeUrl: ReturnType<typeof vi.fn<(url: string) => void>>

  beforeEach(() => {
    vi.resetAllMocks()
    let sequence = 0
    createUrl = vi.fn(() => `blob:preview-${++sequence}`)
    revokeUrl = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createUrl
      static revokeObjectURL = revokeUrl
    })
    context = reactive({ draftId: 'draft-1', submitted: false, files: [file(), file('pdf', 'application/pdf')] })
    scope = effectScope()
    preview = scope.run(() => useMaterialPreview({
      draftId: () => context.draftId,
      files: () => context.files,
      submitted: () => context.submitted,
    }))!
    vi.mocked(getReimbursementFileContent).mockResolvedValue(image)
    vi.mocked(getReimbursementPdfPreviewPage).mockResolvedValue({ blob: image, pageNumber: 1, pageCount: 2 })
  })

  afterEach(() => {
    scope.stop()
    vi.unstubAllGlobals()
  })

  it('releases replaced and closed image URLs exactly once', async () => {
    await preview.open(context.files[0])
    expect(preview.state).toMatchObject({ visible: true, loading: false, name: 'image.png', url: 'blob:preview-1' })
    await preview.open(context.files[0])
    expect(revokeUrl.mock.calls).toEqual([['blob:preview-1']])
    preview.close()
    expect(preview.state).toMatchObject({ visible: false, url: '', blob: null, error: '', loading: false })
    scope.stop()
    expect(revokeUrl.mock.calls).toEqual([['blob:preview-1'], ['blob:preview-2']])
  })

  it('loads the original PDF for the client renderer and can return from compatible mode', async () => {
    vi.mocked(getReimbursementFileContent).mockResolvedValue(pdf)
    await preview.open(context.files[1])
    expect(preview.state.blob).toBe(pdf)
    expect(preview.state.url).toBe('')
    expect(getReimbursementPdfPreviewPage).not.toHaveBeenCalled()
    preview.setMode('compatible')
    expect(preview.state).toMatchObject({ mode: 'compatible', blob: pdf })
    expect(getReimbursementPdfPreviewPage).not.toHaveBeenCalled()
    preview.setMode('direct')
    expect(preview.state).toMatchObject({ mode: 'direct', blob: pdf })
    expect(getReimbursementFileContent).toHaveBeenCalledTimes(1)
  })

  it('retries a failed original without reopening a closed dialog', async () => {
    vi.mocked(getReimbursementFileContent).mockRejectedValueOnce(new Error('材料暂时无法读取'))
    await preview.open(context.files[0])
    expect(preview.state.error).toBe('材料暂时无法读取')
    const pending = deferred<Blob>()
    vi.mocked(getReimbursementFileContent).mockReturnValueOnce(pending.promise)
    const retry = preview.retry()
    expect(preview.state).toMatchObject({ visible: true, loading: true, error: '材料暂时无法读取' })
    pending.resolve(image)
    await retry
    expect(preview.state).toMatchObject({ error: '', url: 'blob:preview-1' })
    preview.close()
    await preview.retry()
    expect(getReimbursementFileContent).toHaveBeenCalledTimes(2)
  })

  it('retries only one transient server renderer failure', async () => {
    const resourceError = Object.assign(new Error('renderer unavailable'), {
      isAxiosError: true,
      response: { data: { error: { code: 'PDF_PREVIEW_RESOURCE_LIMIT', message: '兼容预览暂时繁忙' } } },
    })
    vi.mocked(getReimbursementPdfPreviewPage).mockRejectedValue(resourceError)
    await preview.open(context.files[1])
    preview.setMode('compatible')
    const signal = new AbortController().signal
    await expect(preview.readPageImage(2, signal)).rejects.toThrow('renderer unavailable')
    expect(getReimbursementPdfPreviewPage).toHaveBeenCalledTimes(2)
    vi.mocked(getReimbursementPdfPreviewPage).mockResolvedValueOnce({ blob: image, pageNumber: 2, pageCount: 2 })
    await expect(preview.readPageImage(2, signal)).resolves.toBe(image)
    expect(getReimbursementPdfPreviewPage).toHaveBeenLastCalledWith('draft-1', 'pdf', 2, { signal })
  })

  it.each(['resolve', 'reject'] as const)('ignores a late original %s after switching mode', async (settlement) => {
    const pending = deferred<Blob>()
    vi.mocked(getReimbursementFileContent).mockReturnValueOnce(pending.promise)
    const opening = preview.open(context.files[1])
    const signal = vi.mocked(getReimbursementFileContent).mock.calls[0]![2]!.signal!
    await preview.setMode('compatible')
    const compatibleUrl = preview.state.url
    expect(signal.aborted).toBe(true)
    if (settlement === 'resolve') pending.resolve(pdf)
    else pending.reject(new Error('迟到的原件错误'))
    await opening
    expect(preview.state).toMatchObject({ mode: 'compatible', url: compatibleUrl, error: '', loading: false })
  })

  it.each(['close', 'draft', 'removed', 'purged', 'submitted', 'dispose'] as const)(
    'cancels preview on %s and suppresses late errors', async (change) => {
      const pending = deferred<Blob>()
      vi.mocked(getReimbursementFileContent).mockReturnValueOnce(pending.promise)
      const opening = preview.open(context.files[0])
      const signal = vi.mocked(getReimbursementFileContent).mock.calls[0]![2]!.signal!
      if (change === 'close') preview.close()
      if (change === 'draft') context.draftId = 'draft-2'
      if (change === 'removed') context.files = []
      if (change === 'purged') context.files[0]!.status = 'PURGED'
      if (change === 'submitted') context.submitted = true
      if (change === 'dispose') scope.stop()
      expect(signal.aborted).toBe(true)
      pending.reject(new Error('旧预览失败'))
      await opening
      expect(preview.state).toMatchObject({ visible: false, loading: false, url: '', blob: null, error: '' })
      expect(createUrl).not.toHaveBeenCalled()
    },
  )

  it('does not open missing, inactive, foreign or submitted files', async () => {
    await preview.open(undefined)
    await preview.open(file('foreign'))
    context.files[0]!.status = 'PURGED'
    await preview.open(context.files[0])
    context.submitted = true
    await preview.open(context.files[1])
    context.submitted = false
    context.draftId = undefined
    await preview.open(context.files[1])
    expect(getReimbursementFileContent).not.toHaveBeenCalled()
    expect(preview.state.visible).toBe(false)
  })
})
