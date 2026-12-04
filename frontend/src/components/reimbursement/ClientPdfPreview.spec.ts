import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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

describe('ClientPdfPreview', () => {
  const render = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }))
  const getPage = vi.fn(async () => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 200 * scale }),
    render,
  }))
  const destroyDocument = vi.fn(async () => undefined)
  const destroyLoadingTask = vi.fn(async () => undefined)
  let originalWithResolvers: unknown

  beforeEach(() => {
    vi.clearAllMocks()
    pdfMocks.workerOptions.workerSrc = ''
    pdfMocks.getDocument.mockReturnValue({
      promise: Promise.resolve({ numPages: 2, getPage, destroy: destroyDocument }),
      destroy: destroyLoadingTask,
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
    const promiseConstructor = Promise as PromiseConstructor & { withResolvers?: unknown }
    originalWithResolvers = promiseConstructor.withResolvers
  })

  afterEach(() => {
    Object.defineProperty(Promise, 'withResolvers', {
      configurable: true,
      writable: true,
      value: originalWithResolvers,
    })
    vi.restoreAllMocks()
  })

  it('renders an authenticated PDF blob on canvas and supports paging in an older WebView runtime', async () => {
    Object.defineProperty(Promise, 'withResolvers', {
      configurable: true,
      writable: true,
      value: undefined,
    })
    const wrapper = mount(ClientPdfPreview, {
      props: { source: new Blob(['pdf'], { type: 'application/pdf' }) },
      global: { plugins: [ElementPlus] },
    })
    await flushPromises()

    await vi.waitFor(() => expect(getPage).toHaveBeenCalledWith(1))
    expect(typeof (Promise as PromiseConstructor & { withResolvers?: unknown }).withResolvers).toBe('function')
    expect(pdfMocks.getDocument).toHaveBeenCalledWith({
      data: expect.any(Uint8Array),
      isEvalSupported: false,
      useWorkerFetch: false,
    })
    expect(pdfMocks.workerOptions.workerSrc).toBe('/assets/pdf.worker.mjs')
    expect(wrapper.text()).toContain('第 1 / 2 页')
    expect(render).toHaveBeenCalledOnce()
    expect(wrapper.emitted('failed')).toBeUndefined()

    await wrapper.get('[aria-label="下一页"]').trigger('click')
    await flushPromises()
    await vi.waitFor(() => expect(getPage).toHaveBeenCalledWith(2))
    expect(wrapper.text()).toContain('第 2 / 2 页')
    wrapper.unmount()
  })

  it('renders at the real mobile pixel ratio so fitted PDF text stays sharp', async () => {
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(3)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(342)
    getPage.mockResolvedValueOnce({
      getViewport: ({ scale }: { scale: number }) => ({
        width: 595 * scale,
        height: 842 * scale,
      }),
      render,
    })
    const wrapper = mount(ClientPdfPreview, {
      props: { source: new Blob(['pdf'], { type: 'application/pdf' }) },
      global: { plugins: [ElementPlus] },
    })

    await vi.waitFor(() => expect(render).toHaveBeenCalledOnce())

    const canvas = wrapper.get('canvas').element as HTMLCanvasElement
    expect(canvas.style.width).toBe('318px')
    expect(canvas.width).toBe(954)
    expect(canvas.height).toBe(1351)
    wrapper.unmount()
  })

  it('keeps the rendered page after a page turn fails and retries the requested page', async () => {
    const wrapper = mount(ClientPdfPreview, {
      props: { source: new Blob(['pdf'], { type: 'application/pdf' }) },
      global: { plugins: [ElementPlus] },
    })
    try {
      await flushPromises()
      await vi.waitFor(() => expect(wrapper.text()).toContain('第 1 / 2 页'))
      const canvas = wrapper.get('canvas').element
      const dimensions = [canvas.width, canvas.height]
      getPage.mockRejectedValueOnce(new Error('page unavailable'))
      await wrapper.get('[aria-label="下一页"]').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('当前页面已保留')
      expect(wrapper.text()).toContain('第 1 / 2 页')
      expect([canvas.width, canvas.height]).toEqual(dimensions)
      expect(wrapper.emitted('failed')).toBeUndefined()
      await wrapper.get('.actionable-alert button').trigger('click')
      await flushPromises()
      expect(getPage).toHaveBeenLastCalledWith(2)
      expect(wrapper.text()).toContain('第 2 / 2 页')
    } finally { wrapper.unmount() }
  })

  it('uses the new width when the target page is still rendering', async () => {
    let width = 342
    let resize!: (nextWidth: number) => void
    let finish!: () => void
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    vi.stubGlobal('ResizeObserver', class {
      constructor(notify: (entries: { contentRect: { width: number } }[]) => void) {
        resize = nextWidth => notify([{ contentRect: { width: nextWidth } }])
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    const wrapper = mount(ClientPdfPreview, {
      props: { source: new Blob(['pdf'], { type: 'application/pdf' }) },
      global: { plugins: [ElementPlus] },
    })
    try {
      await vi.waitFor(() => expect(wrapper.text()).toContain('第 1 / 2 页'))
      render.mockReturnValueOnce({
        promise: new Promise<void>(resolve => { finish = resolve }),
        cancel: vi.fn(),
      })
      await wrapper.get('[aria-label="下一页"]').trigger('click')
      await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2))
      width = 262
      resize(width)
      finish()
      await flushPromises()
      expect(wrapper.get('canvas').element.style.width).toBe('238px')
      expect(wrapper.text()).toContain('第 2 / 2 页')
      expect(getPage).toHaveBeenLastCalledWith(2)
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('waits for the receipt tab to have a usable width before showing the preview and zoom controls', async () => {
    let width = 0
    let resize!: (nextWidth: number) => void
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    vi.stubGlobal('ResizeObserver', class {
      constructor(notify: (entries: { contentRect: { width: number } }[]) => void) {
        resize = nextWidth => notify([{ contentRect: { width: nextWidth } }])
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    const wrapper = mount(ClientPdfPreview, {
      props: { source: new Blob(['pdf'], { type: 'application/pdf' }) },
      global: { plugins: [ElementPlus] },
    })
    try {
      await flushPromises()
      expect(pdfMocks.getDocument).toHaveBeenCalledOnce()
      expect(render).not.toHaveBeenCalled()
      expect(wrapper.find('.material-preview-toolbar').exists()).toBe(false)
      width = 280
      resize(width)
      await flushPromises()
      expect(wrapper.get('canvas').element.style.width).toBe('256px')
      expect(wrapper.get('.material-preview-toolbar').text()).toContain('100%')
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('hands unsupported client rendering to the compatible preview exactly once', async () => {
    pdfMocks.getDocument.mockReturnValue({
      promise: Promise.reject(new Error('unsupported runtime')),
      destroy: destroyLoadingTask,
    })
    const wrapper = mount(ClientPdfPreview, {
      props: { source: new Blob(['pdf'], { type: 'application/pdf' }) },
      global: { plugins: [ElementPlus] },
    })
    await flushPromises()

    await vi.waitFor(() => expect(wrapper.emitted('failed')).toHaveLength(1))
    expect(wrapper.emitted('failed')?.[0]).toEqual(['PDF 加载失败'])
    wrapper.unmount()
  })
})
