import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, nextTick, ref, shallowRef } from 'vue'

import ClientPdfPreview from './ClientPdfPreview.vue'

const pdfMocks = vi.hoisted(() => ({
  getDocument: vi.fn(),
  workerOptions: { workerSrc: '' },
}))

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  getDocument: pdfMocks.getDocument,
  GlobalWorkerOptions: pdfMocks.workerOptions,
}))

vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({
  default: '/assets/pdf.worker.mjs',
}))

vi.mock('pdfjs-dist/cmaps/UniGB-UCS2-H.bcmap?url', () => ({
  default: '/assets/UniGB-UCS2-H.bcmap',
}))

describe('ClientPdfPreview', () => {
  const render = vi.fn()
  const getPage = vi.fn()
  const destroyDocument = vi.fn(async () => undefined)
  const destroyLoadingTask = vi.fn(async () => undefined)
  const source = new Blob(['pdf'], { type: 'application/pdf' })
  const bitmapImage = new Blob(['png'], { type: 'image/png' })
  const promiseRuntime = Promise as PromiseConstructor & { withResolvers?: unknown }
  let width: number
  let updateWidth: () => void
  let showPages: (pages: number[]) => void
  let originalWithResolvers: unknown

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('AbortController', class extends AbortController {
      constructor() {
        super()
        Object.defineProperty(this.signal, 'throwIfAborted', { value: undefined })
      }
    })
    width = 342
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D)
    vi.stubGlobal('ResizeObserver', class {
      constructor(notify: () => void) { updateWidth = notify }
      observe() {}
      disconnect() {}
    })
    vi.stubGlobal('IntersectionObserver', class {
      constructor(notify: (entries: { target: HTMLElement; isIntersecting: boolean }[]) => void) {
        showPages = pages => notify(this.elements.map(target => ({
          target, isIntersecting: pages.includes(Number(target.dataset.previewPage)),
        })))
      }
      elements: HTMLElement[] = []
      observe(element: HTMLElement) { this.elements.push(element) }
      disconnect() { this.elements = [] }
    })
    render.mockImplementation(() => ({ promise: Promise.resolve(), cancel: vi.fn() }))
    getPage.mockResolvedValue({
      getViewport: ({ scale }: { scale: number }) => ({ width: 595 * scale, height: 842 * scale }),
      render,
    })
    pdfMocks.getDocument.mockReturnValue({
      promise: Promise.resolve({ numPages: 2, getPage, destroy: destroyDocument }),
      destroy: destroyLoadingTask,
    })
    originalWithResolvers = promiseRuntime.withResolvers
  })

  afterEach(() => {
    Object.defineProperty(Promise, 'withResolvers', {
      configurable: true, writable: true, value: originalWithResolvers,
    })
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const mountPdf = () => mount(ClientPdfPreview, { props: { source }, global: { plugins: [ElementPlus] } })

  it('reserves every page but renders only pages near the viewport in an older WebView', async () => {
    Object.defineProperty(Promise, 'withResolvers', { configurable: true, writable: true, value: undefined })
    const wrapper = mountPdf()
    await vi.waitFor(() => expect(wrapper.findAll('[data-preview-page]')).toHaveLength(2))
    expect(typeof promiseRuntime.withResolvers).toBe('function')
    expect(pdfMocks.getDocument).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.any(Uint8Array), isEvalSupported: false, useWorkerFetch: false,
    }))
    expect(pdfMocks.workerOptions.workerSrc).toBe('/assets/pdf.worker.mjs')
    expect(render).not.toHaveBeenCalled()
    showPages([1])
    await vi.waitFor(() => expect(wrapper.findAll('canvas')).toHaveLength(1))
    expect(render).toHaveBeenCalledOnce()
    showPages([2])
    await vi.waitFor(() => expect(wrapper.find('[data-preview-page="2"] canvas').exists()).toBe(true))
    expect(wrapper.find('[data-preview-page="1"] canvas').exists()).toBe(false)
    expect(wrapper.emitted('failed')).toBeUndefined()
    wrapper.unmount()
    expect(destroyDocument).toHaveBeenCalledOnce()
  })

  it('renders fitted text at the mobile device pixel ratio', async () => {
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(3)
    const wrapper = mountPdf()
    await vi.waitFor(() => expect(wrapper.vm.toolbarBusy).toBe(false))
    showPages([1])
    await vi.waitFor(() => expect(wrapper.find('canvas').exists()).toBe(true))
    const canvas = wrapper.get('canvas').element as HTMLCanvasElement
    expect(canvas.width).toBe(954)
    expect(canvas.height).toBe(1351)
    expect(wrapper.get('[data-preview-page="1"]').attributes('style')).toContain('width: 318px')
    wrapper.unmount()
  })

  it('falls back when PDF.js skips an unreadable character map and opens a fresh reader on return', async () => {
    const fetchMap = vi.fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(1) })
    vi.stubGlobal('fetch', fetchMap)
    render.mockImplementation(() => {
      const { CMapReaderFactory } = pdfMocks.getDocument.mock.lastCall![0]
      const reader = new CMapReaderFactory()
      return {
        // PDF.js can replace an unreadable font while still reporting a rendered page.
        promise: reader.fetch({ name: 'UniGB-UCS2-H' }).catch(() => undefined),
        cancel: vi.fn(),
      }
    })
    const bitmap = ref(false)
    const wrapper = mount({
      setup: () => () => h(ClientPdfPreview, { source, bitmap: bitmap.value, readPageImage: async () => bitmapImage }),
    }, { global: { plugins: [ElementPlus] } })
    const reader = wrapper.getComponent(ClientPdfPreview)
    await vi.waitFor(() => expect(wrapper.findAll('[data-preview-page]')).toHaveLength(2))
    showPages([1])
    await vi.waitFor(() => expect(reader.emitted('pageFailed')).toHaveLength(1))
    expect(wrapper.find('canvas').exists()).toBe(false)
    expect(fetchMap).toHaveBeenCalledExactlyOnceWith('/assets/UniGB-UCS2-H.bcmap')

    bitmap.value = true
    await vi.waitFor(() => expect(wrapper.find('img').exists()).toBe(true))
    bitmap.value = false
    await vi.waitFor(() => expect(wrapper.find('canvas').exists()).toBe(true))
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(2)
    expect(fetchMap).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('retries only the failed bitmap page and keeps the neighboring page', async () => {
    const createObjectURL = vi.fn().mockReturnValue('blob:synthetic')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL
      static revokeObjectURL = revokeObjectURL
    })
    const readPageSizes = vi.fn().mockResolvedValue([{ width: 300, height: 500 }, { width: 500, height: 300 }])
    const readPageImage = vi.fn().mockResolvedValueOnce(bitmapImage)
      .mockRejectedValueOnce(new Error('page unavailable')).mockResolvedValue(bitmapImage)
    const wrapper = mount(ClientPdfPreview, {
      props: { source: null, bitmap: true, readPageSizes, readPageImage }, global: { plugins: [ElementPlus] },
    })
    await vi.waitFor(() => expect(wrapper.findAll('[data-preview-page]')).toHaveLength(2))
    showPages([1, 2])
    await vi.waitFor(() => expect(wrapper.text()).toContain('重试第 2 页'))
    const first = wrapper.get('[data-preview-page="1"] img').element
    await wrapper.get('[data-preview-page="2"] button').trigger('click')
    await vi.waitFor(() => expect(wrapper.findAll('img')).toHaveLength(2))
    expect(readPageImage.mock.calls.map(([page]) => page)).toEqual([1, 2, 2])
    expect(wrapper.get('[data-preview-page="1"] img').element).toBe(first)
    wrapper.unmount()
    expect(revokeObjectURL).toHaveBeenCalledTimes(2)
  })

  it('retries a failed PDF page without reloading the document', async () => {
    const wrapper = mountPdf()
    await vi.waitFor(() => expect(wrapper.vm.toolbarBusy).toBe(false))
    showPages([1])
    await vi.waitFor(() => expect(wrapper.find('[data-preview-page="1"] canvas').exists()).toBe(true))
    const first = wrapper.get('canvas').element
    render.mockImplementationOnce(() => ({ promise: Promise.reject(new Error('page unavailable')), cancel: vi.fn() }))
    showPages([1, 2])
    const target = wrapper.get('[data-preview-page="2"]')
    await vi.waitFor(() => expect(target.text()).toContain('重试第 2 页'))
    expect(wrapper.emitted('pageFailed')).toHaveLength(1)
    expect(wrapper.emitted('failed')).toBeUndefined()
    await target.get('button').trigger('click')
    await vi.waitFor(() => expect(target.find('canvas').exists()).toBe(true))
    expect(wrapper.get('[data-preview-page="1"] canvas').element).toBe(first)
    expect(pdfMocks.getDocument).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('keeps an unreadable page out of the initial load and retries its metadata locally', async () => {
    const page = await getPage(1)
    getPage.mockImplementation(async (number: number) => {
      if (number === 2) throw new Error('unreadable page metadata')
      return page
    })
    const retryPage = vi.fn().mockResolvedValue(page)
    pdfMocks.getDocument.mockReturnValueOnce({
      promise: Promise.resolve({ numPages: 2, getPage, destroy: destroyDocument }),
      destroy: destroyLoadingTask,
    }).mockReturnValueOnce({
      promise: Promise.resolve({ numPages: 2, getPage: retryPage }),
      destroy: destroyLoadingTask,
    })
    const wrapper = mountPdf()
    await vi.waitFor(() => expect(wrapper.findAll('[data-preview-page]')).toHaveLength(2))
    expect(getPage).not.toHaveBeenCalledWith(2)
    showPages([1])
    await vi.waitFor(() => expect(wrapper.find('canvas').exists()).toBe(true))
    const first = wrapper.get('canvas').element
    showPages([1, 2])
    const second = wrapper.get('[data-preview-page="2"]')
    await vi.waitFor(() => expect(second.text()).toContain('重试第 2 页'))
    await second.get('button').trigger('click')
    await vi.waitFor(() => expect(second.find('canvas').exists()).toBe(true))
    expect(retryPage).toHaveBeenCalledExactlyOnceWith(2)
    expect(wrapper.get('[data-preview-page="1"] canvas').element).toBe(first)
    expect(wrapper.emitted('failed')).toBeUndefined()
    wrapper.unmount()
  })

  it('retains a rendered image while switching to a PDF that is still being read', async () => {
    const document = shallowRef<Blob | null>(null)
    const bitmap = ref(true)
    const wrapper = mount({
      setup: () => () => h(ClientPdfPreview, {
        source: document.value, bitmap: bitmap.value,
        readPageSizes: async () => [{ width: 595, height: 842 }, { width: 595, height: 842 }],
        readPageImage: async () => bitmapImage,
      }),
    })
    await vi.waitFor(() => expect(wrapper.findAll('[data-preview-page]')).toHaveLength(2))
    showPages([1])
    await vi.waitFor(() => expect(wrapper.find('img').exists()).toBe(true))
    const image = wrapper.get('img').element
    bitmap.value = false
    await nextTick()
    expect(wrapper.get('img').element).toBe(image)
    document.value = source
    await vi.waitFor(() => expect(wrapper.find('canvas').exists()).toBe(true))
    expect(wrapper.find('img').exists()).toBe(false)
    wrapper.unmount()
  })

  it('waits for the receipt tab width and redraws when it narrows', async () => {
    width = 0
    const wrapper = mountPdf()
    await vi.waitFor(() => expect(wrapper.findAll('[data-preview-page]')).toHaveLength(2))
    showPages([1])
    await flushPromises()
    expect(render).not.toHaveBeenCalled()
    expect(wrapper.vm.toolbarBusy).toBe(true)
    width = 280
    updateWidth()
    await vi.waitFor(() => expect(wrapper.vm.toolbarBusy).toBe(false))
    await vi.waitFor(() => expect(wrapper.find('canvas').exists()).toBe(true))
    width = 262
    updateWidth()
    await vi.waitFor(() => expect(wrapper.get('[data-preview-page="1"]').attributes('style')).toContain('width: 238px'))
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2))
    wrapper.unmount()
  })

  it('hands an unsupported client renderer to the compatible preview once', async () => {
    pdfMocks.getDocument.mockReturnValue({
      promise: Promise.reject(new Error('unsupported runtime')), destroy: destroyLoadingTask,
    })
    const wrapper = mountPdf()
    await vi.waitFor(() => expect(wrapper.emitted('failed')).toEqual([['PDF 加载失败']]))
    wrapper.unmount()
  })
})
