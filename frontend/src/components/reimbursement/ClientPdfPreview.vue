<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'

import gbkEncodingUrl from 'pdfjs-dist/cmaps/GBK-EUC-H.bcmap?url'
import gbkUnicodeUrl from 'pdfjs-dist/cmaps/Adobe-GB1-UCS2.bcmap?url'
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import { ensurePromiseWithResolvers } from '@/utils/pdfRuntime'
import { apiErrorMessage } from '@/api/errors'
import ContinuousPreviewPage from './ContinuousPreviewPage.vue'
import { checkPreviewCancelled, PreviewPageReadError, type PreviewPageSize, type PreviewPageRenderer } from './continuousPreview'

const props = defineProps<{
  source: Blob | null
  bitmap?: boolean
  readPageSizes?: (signal: AbortSignal) => Promise<PreviewPageSize[]>
  readPageImage?: (page: number, signal: AbortSignal) => Promise<Blob>
}>()
const emit = defineEmits<{ failed: [message: string]; pageFailed: [] }>()

const viewport = ref<HTMLElement>()
const pages = shallowRef<PreviewPageSize[]>([])
const viewWidth = ref(0)
const zoom = ref(100)
const visible = shallowRef(new Set<number>())
const pageNumber = ref(1)
const loading = ref(true)
const pdfReady = ref(false)
const displayBitmap = ref(false)
const toolbarBusy = computed(() => viewWidth.value <= 24 || loading.value || pages.value.length === 0)
const pageWidth = computed(() => Math.max(1, viewWidth.value - 24) * zoom.value / 100)

// Railway invoices can reference these character maps without embedding them.
const railwayCharacterMaps = new Map([
  ['GBK-EUC-H', gbkEncodingUrl], ['Adobe-GB1-UCS2', gbkUnicodeUrl],
])

class PreviewCMapReaderFactory {
  async fetch({ name }: { name: string }) {
    const url = railwayCharacterMaps.get(name)
    if (!url) throw new Error('Unsupported PDF character map')
    const response = await fetch(url)
    if (!response.ok) throw new Error('PDF character map unavailable')
    return { cMapData: new Uint8Array(await response.arrayBuffer()), isCompressed: true }
  }
}

type RenderTask = { promise: Promise<void>; cancel: () => void }
type PdfViewport = { width: number; height: number }
type PdfPage = {
  getViewport: (input: { scale: number }) => PdfViewport
  render: (input: {
    canvas: HTMLCanvasElement
    canvasContext: CanvasRenderingContext2D
    viewport: PdfViewport
  }) => RenderTask
}
type PdfDocument = {
  numPages: number
  getPage: (number: number) => Promise<PdfPage>
  destroy: () => Promise<void>
}
type LoadingTask = { promise: Promise<PdfDocument>; destroy: () => Promise<void> }

let pdf: PdfDocument | undefined
let pdfSource: Blob | undefined
let pdfLoading: LoadingTask | undefined
let bitmapLayoutKnown = false
const recoveredPages = new Set<number>()
let geometryRequest: AbortController | undefined
let pageObserver: IntersectionObserver | undefined
let pageElements: HTMLElement[] = []
let resizeObserver: ResizeObserver | undefined
let onResize: (() => void) | undefined
let imageQueue: Promise<unknown> = Promise.resolve()
let disposed = false

async function openPdf(source: Blob, signal: AbortSignal): Promise<LoadingTask> {
  ensurePromiseWithResolvers()
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  checkPreviewCancelled(signal)
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
  const data = new Uint8Array(await source.arrayBuffer())
  checkPreviewCancelled(signal)
  return pdfjs.getDocument({
    data,
    isEvalSupported: false,
    useWorkerFetch: false,
    CMapReaderFactory: PreviewCMapReaderFactory,
  }) as unknown as LoadingTask
}

async function loadGeometry(): Promise<boolean> {
  geometryRequest?.abort()
  const request = new AbortController()
  geometryRequest = request
  loading.value = props.bitmap ? !bitmapLayoutKnown : pdfSource !== props.source || !pdf
  try {
    if (props.bitmap) {
      if (!bitmapLayoutKnown && props.readPageSizes) {
        const sizes = await props.readPageSizes(request.signal)
        checkPreviewCancelled(request.signal)
        await updateGeometry(sizes)
        bitmapLayoutKnown = true
      }
      checkPreviewCancelled(request.signal)
      displayBitmap.value = true
      return pages.value.length > 0
    }
    const source = props.source
    if (!source) return false
    if (pdf && source === pdfSource) {
      displayBitmap.value = false
      return true
    }
    const pending = pdfLoading
    const previous = pdf
    pdfLoading = undefined
    pdf = undefined
    pdfSource = undefined
    pdfReady.value = false
    if (pending) await pending.destroy().catch(() => undefined)
    if (previous) await previous.destroy().catch(() => undefined)
    if (request.signal.aborted) return false
    const task = await openPdf(source, request.signal)
    if (request.signal.aborted) {
      await task.destroy().catch(() => undefined)
      return false
    }
    pdfLoading = task
    const document = await task.promise
    if (request.signal.aborted) return false

    if (pages.value.length !== document.numPages) {
      // Use the first page only as an estimate. Later pages measure themselves as they enter view.
      const estimate = await document.getPage(1).then(page => page.getViewport({ scale: 1 }))
        .catch(() => ({ width: 595, height: 842 }))
      checkPreviewCancelled(request.signal)
      await updateGeometry(Array.from({ length: document.numPages }, () => estimate))
    }
    checkPreviewCancelled(request.signal)
    pdf = document
    pdfSource = source
    pdfLoading = undefined
    recoveredPages.clear()
    pdfReady.value = true
    displayBitmap.value = false
    return true
  } catch (error) {
    if (!request.signal.aborted) emit('failed', props.bitmap
      ? apiErrorMessage(error, 'PDF 页面信息加载失败') : 'PDF 加载失败')
    return false
  } finally {
    if (!request.signal.aborted) loading.value = false
  }
}

function sameRatio(first: PreviewPageSize, second: PreviewPageSize): boolean {
  return Math.abs(first.width / first.height - second.width / second.height) < 0.001
}

async function updateGeometry(sizes: PreviewPageSize[]): Promise<void> {
  if (pages.value.length !== sizes.length || pages.value.some((page, index) => !sameRatio(page, sizes[index]!))) {
    await preservePosition(() => { pages.value = sizes })
  }
}

const renderPage: PreviewPageRenderer = async (number, cssWidth, signal, retry) => {
  if (displayBitmap.value) {
    // The server image renderer uses a bounded worker pool. Queue only pages
    // still near the viewport when their turn arrives.
    const request = imageQueue.then(() => {
      checkPreviewCancelled(signal)
      if (!props.readPageImage) throw new Error('Image preview unavailable')
      return props.readPageImage(number, signal)
    })
    imageQueue = request.catch(() => undefined)
    return request
  }

  if (!pdf || !pdfSource) throw new Error('PDF document unavailable')
  const original = pdf
  const source = pdfSource
  // PDF.js caches rejected getPage promises. Retry this page in a fresh local reader.
  if (recoveredPages.has(number)) return renderPageAgain(source, number, cssWidth, signal)
  let page: PdfPage
  try {
    page = await original.getPage(number)
  } catch {
    checkPreviewCancelled(signal)
    if (retry) {
      const canvas = await renderPageAgain(source, number, cssWidth, signal)
      if (!signal.aborted && pdf === original) recoveredPages.add(number)
      return canvas
    }
    throw new PreviewPageReadError('PDF page metadata unavailable')
  }
  return drawPage(page, number, cssWidth, signal)
}

async function renderPageAgain(source: Blob, number: number, cssWidth: number, signal: AbortSignal) {
  const task = await openPdf(source, signal)
  const destroy = () => task.destroy().catch(() => undefined)
  let cancelled: Promise<void> | undefined
  const cancel = () => { cancelled ??= destroy() }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    checkPreviewCancelled(signal)
    const document = await task.promise
    const page = await document.getPage(number).catch(() => {
      throw new PreviewPageReadError('PDF page metadata unavailable')
    })
    return await drawPage(page, number, cssWidth, signal)
  } finally {
    signal.removeEventListener('abort', cancel)
    await (cancelled ?? destroy())
  }
}

async function drawPage(page: PdfPage, number: number, cssWidth: number, signal: AbortSignal) {
  checkPreviewCancelled(signal)
  const base = page.getViewport({ scale: 1 })
  const layout = pages.value[number - 1]
  if (layout && !bitmapLayoutKnown && !sameRatio(layout, base)) {
    await preservePosition(() => {
      const sizes = [...pages.value]
      sizes[number - 1] = base
      pages.value = sizes
    })
    checkPreviewCancelled(signal)
  }
  const requested = cssWidth / base.width * Math.max(1, window.devicePixelRatio || 1)
  const scale = Math.max(0.1, Math.min(
    requested, 2200 / Math.max(base.width, base.height),
    Math.sqrt(2_500_000 / (base.width * base.height)),
  ))
  const size = page.getViewport({ scale })
  const canvas = document.createElement('canvas')
  canvas.setAttribute('aria-label', `PDF 第 ${number} 页`)
  canvas.width = Math.ceil(size.width)
  canvas.height = Math.ceil(size.height)
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas unavailable')
  const task = page.render({ canvas, canvasContext: context, viewport: size })
  const cancel = () => task.cancel()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    await task.promise
    checkPreviewCancelled(signal)
    return canvas
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

function pageAtViewportTop(scroller: HTMLElement): HTMLElement | undefined {
  const top = scroller.scrollTop + 12
  let first = 0
  let last = pageElements.length
  while (first < last) {
    const middle = Math.floor((first + last) / 2)
    const page = pageElements[middle]!
    if (page.offsetTop + page.offsetHeight <= top) first = middle + 1
    else last = middle
  }
  return pageElements[first]
}

async function preservePosition(change: () => void): Promise<void> {
  const scroller = viewport.value
  const page = scroller && pageAtViewportTop(scroller)
  const number = page?.dataset.previewPage
  const ratio = page && scroller ? (scroller.scrollTop - page.offsetTop) / page.offsetHeight : 0
  change()
  await nextTick()
  const updated = number && scroller?.querySelector<HTMLElement>(`[data-preview-page="${number}"]`)
  if (scroller && updated && !disposed) scroller.scrollTop = updated.offsetTop + updated.offsetHeight * ratio
  trackPage()
}

function trackPage(): void {
  const scroller = viewport.value
  const page = scroller && pageAtViewportTop(scroller)
  if (page) pageNumber.value = Number(page.dataset.previewPage)
  if (scroller && !pageObserver) {
    const top = scroller.scrollTop - 320
    const bottom = scroller.scrollTop + scroller.clientHeight + 320
    visible.value = new Set(pageElements.filter(element =>
      element.offsetTop < bottom && element.offsetTop + element.offsetHeight > top,
    ).map(element => Number(element.dataset.previewPage)))
  }
}

function observePages(): void {
  pageObserver?.disconnect()
  visible.value = new Set()
  const scroller = viewport.value
  if (!scroller) return
  pageElements = [...scroller.querySelectorAll<HTMLElement>('[data-preview-page]')]
  if (!pageElements.length) return
  if (typeof IntersectionObserver === 'undefined') { trackPage(); return }
  pageObserver = new IntersectionObserver(entries => {
    const near = new Set(visible.value)
    for (const entry of entries) {
      const page = Number((entry.target as HTMLElement).dataset.previewPage)
      if (entry.isIntersecting) near.add(page)
      else near.delete(page)
    }
    visible.value = near
  }, { root: scroller, rootMargin: '320px 0px' })
  pageElements.forEach(element => pageObserver?.observe(element))
  trackPage()
}

function changeZoom(value: number): void {
  if (toolbarBusy.value || zoom.value === value) return
  void preservePosition(() => { zoom.value = value })
}

function focusPreview(): void {
  if (!disposed) viewport.value?.focus({ preventScroll: true })
}

watch([() => props.source, () => props.bitmap], () => { void loadGeometry() }, { immediate: true })
watch(() => pages.value.length, observePages, { flush: 'post' })
onMounted(() => {
  const scroller = viewport.value
  if (!scroller) return
  viewWidth.value = scroller.clientWidth
  onResize = () => {
    const width = scroller.clientWidth
    if (width && viewWidth.value !== width) void preservePosition(() => { viewWidth.value = width })
  }
  if (typeof ResizeObserver === 'undefined') window.addEventListener('resize', onResize)
  else {
    resizeObserver = new ResizeObserver(onResize)
    resizeObserver.observe(scroller)
  }
  observePages()
})
onBeforeUnmount(() => {
  disposed = true
  geometryRequest?.abort()
  pageObserver?.disconnect()
  resizeObserver?.disconnect()
  if (onResize) window.removeEventListener('resize', onResize)
  void pdfLoading?.destroy().catch(() => undefined)
  void pdf?.destroy().catch(() => undefined)
})

defineExpose({ pageNumber, pageCount: computed(() => pages.value.length), zoom, toolbarBusy, loading, changeZoom, focusPreview, retry: loadGeometry })
</script>

<template>
  <div
    ref="viewport"
    class="continuous-preview"
    data-testid="client-pdf-preview"
    role="region"
    aria-label="文档预览"
    tabindex="0"
    @scroll.passive="trackPage"
  >
    <div
      v-if="!pages.length"
      class="continuous-preview-loading"
      role="status"
    >
      正在加载预览…
    </div>
    <div
      v-else
      class="continuous-preview-stack"
    >
      <div
        v-for="(page, index) in pages"
        :key="index"
        class="continuous-preview-sheet"
        :data-preview-page="index + 1"
        :style="{ width: pageWidth + 'px', aspectRatio: page.width + '/' + page.height }"
      >
        <ContinuousPreviewPage
          v-if="viewWidth > 24 && visible.has(index + 1) && (displayBitmap || pdfReady)"
          :page="index + 1"
          :width="pageWidth"
          :bitmap="displayBitmap"
          :render-page="renderPage"
          @pdf-render-failed="emit('pageFailed')"
          @focus-preview="focusPreview"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.continuous-preview {
  position: relative;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  overflow-anchor: none;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  background: var(--el-fill-color-light);
}
.continuous-preview-stack {
  display: flex;
  flex-direction: column;
  align-items: center;
  width: max-content;
  min-width: 100%;
  padding: 12px;
  gap: 12px;
  box-sizing: border-box;
}
.continuous-preview-sheet {
  position: relative;
  flex: none;
  background: var(--el-color-white);
  box-shadow: 0 2px 10px rgba(var(--expense-ink-rgb), 0.12);
}
.continuous-preview-loading {
  display: grid;
  height: 100%;
  place-content: center;
  color: var(--el-text-color-secondary);
}
</style>
