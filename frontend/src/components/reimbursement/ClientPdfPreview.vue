<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import gbkEncodingUrl from 'pdfjs-dist/cmaps/GBK-EUC-H.bcmap?url'
import gbkUnicodeUrl from 'pdfjs-dist/cmaps/Adobe-GB1-UCS2.bcmap?url'
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'
import { ensurePromiseWithResolvers } from '@/utils/pdfRuntime'
import MaterialPreviewError from './MaterialPreviewError.vue'

const props = defineProps<{
  source: Blob
}>()

const emit = defineEmits<{
  failed: [message: string]
  'page-count': [count: number]
}>()

const surface = ref<HTMLElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const pageNumber = ref(1)
const pageCount = ref(0)
const zoom = ref(100)
const loading = ref(false)
const rendering = ref(false)
const hasRenderedPage = ref(false)
const failedRender = ref<{ page: number; zoom: number } | null>(null)
const toolbarBusy = computed(() => loading.value || rendering.value || !hasRenderedPage.value)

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

type LoadingTask = { promise: Promise<PdfDocument>; destroy: () => Promise<void> }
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

let loadingTask: LoadingTask | null = null
let pdfDocument: PdfDocument | null = null
let renderTask: RenderTask | null = null
let resizeObserver: ResizeObserver | null = null
let loadGeneration = 0
let renderGeneration = 0
let failedGeneration = -1

function isCancelledRender(error: unknown): boolean {
  return error instanceof Error && error.name === 'RenderingCancelledException'
}

function fail(generation: number, message: string): void {
  if (generation !== loadGeneration || failedGeneration === generation) return
  failedGeneration = generation
  emit('failed', message)
}

async function releaseDocument(): Promise<void> {
  renderGeneration += 1
  renderTask?.cancel()
  renderTask = null
  const activeLoadingTask = loadingTask
  const activeDocument = pdfDocument
  loadingTask = null
  pdfDocument = null
  if (activeLoadingTask) await activeLoadingTask.destroy().catch(() => undefined)
  else if (activeDocument) await activeDocument.destroy().catch(() => undefined)
}

function boundedScale(viewport: PdfViewport, cssScale: number): number {
  const devicePixelRatio = window.devicePixelRatio
  const pixelRatio = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0
    ? Math.max(devicePixelRatio, 1)
    : 1
  const requested = cssScale * pixelRatio
  const maxEdgeScale = Math.min(2200 / viewport.width, 2200 / viewport.height)
  const maxPixelScale = Math.sqrt(2_500_000 / (viewport.width * viewport.height))
  return Math.max(0.1, Math.min(requested, maxEdgeScale, maxPixelScale))
}

async function renderPage(nextPage = pageNumber.value, nextZoom = zoom.value): Promise<void> {
  const pdf = pdfDocument
  const currentCanvas = canvas.value
  const currentSurface = surface.value
  if (!pdf || !currentCanvas || !currentSurface) return
  const surfaceWidth = currentSurface.clientWidth
  // A hidden receipt tab can be mounted before it has a usable drawing width.
  if (!surfaceWidth && typeof ResizeObserver !== 'undefined') return

  const generation = ++renderGeneration
  const currentLoadGeneration = loadGeneration
  renderTask?.cancel()
  renderTask = null
  rendering.value = true
  try {
    const page = await pdf.getPage(nextPage)
    if (generation !== renderGeneration) return
    const baseViewport = page.getViewport({ scale: 1 })
    const availableWidth = Math.max(surfaceWidth - 24, 1)
    const cssScale = availableWidth * nextZoom / (100 * baseViewport.width)
    const renderScale = boundedScale(baseViewport, cssScale)
    const viewport = page.getViewport({ scale: renderScale })
    const nextCanvas = document.createElement('canvas')
    const context = nextCanvas.getContext('2d')
    const visibleContext = currentCanvas.getContext('2d')
    if (!context || !visibleContext) throw new Error('canvas unavailable')

    nextCanvas.width = Math.ceil(viewport.width)
    nextCanvas.height = Math.ceil(viewport.height)
    const task = page.render({ canvas: nextCanvas, canvasContext: context, viewport })
    renderTask = task
    await task.promise
    if (generation !== renderGeneration) return
    const latestWidth = currentSurface.clientWidth
    if (latestWidth > 0 && latestWidth !== surfaceWidth) {
      renderTask = null
      await renderPage(nextPage, nextZoom)
      return
    }
    currentCanvas.width = nextCanvas.width
    currentCanvas.height = nextCanvas.height
    currentCanvas.style.width = `${Math.ceil(baseViewport.width * cssScale)}px`
    visibleContext.drawImage(nextCanvas, 0, 0)
    pageNumber.value = nextPage
    zoom.value = nextZoom
    hasRenderedPage.value = true
    failedRender.value = null
  } catch (error) {
    if (generation === renderGeneration && !isCancelledRender(error)) {
      if (hasRenderedPage.value) failedRender.value = { page: nextPage, zoom: nextZoom }
      else fail(currentLoadGeneration, 'PDF 页面渲染失败')
    }
  } finally {
    if (generation === renderGeneration) {
      renderTask = null
      rendering.value = false
    }
  }
}

async function loadDocument(): Promise<void> {
  const generation = ++loadGeneration
  failedGeneration = -1
  hasRenderedPage.value = false
  failedRender.value = null
  loading.value = true
  pageNumber.value = 1
  pageCount.value = 0
  zoom.value = 100
  await releaseDocument()
  try {
    ensurePromiseWithResolvers()
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    if (generation !== loadGeneration) return
    pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
    const data = new Uint8Array(await props.source.arrayBuffer())
    if (generation !== loadGeneration) return
    const task = pdfjs.getDocument({
      data,
      isEvalSupported: false,
      useWorkerFetch: false,
      CMapReaderFactory: PreviewCMapReaderFactory,
    }) as unknown as LoadingTask
    loadingTask = task
    const document = await task.promise
    if (generation !== loadGeneration) return
    loadingTask = null
    pdfDocument = document
    pageCount.value = document.numPages
    emit('page-count', document.numPages)
    await nextTick()
    await renderPage()
  } catch {
    fail(generation, 'PDF 加载失败')
  } finally {
    if (generation === loadGeneration) loading.value = false
  }
}

function changePage(nextPage: number): void {
  if (nextPage < 1 || nextPage > pageCount.value || nextPage === pageNumber.value || rendering.value) return
  void renderPage(nextPage)
}

watch(() => props.source, () => {
  void loadDocument()
}, { immediate: true })

function changeZoom(value: number): void {
  if (value === zoom.value || loading.value || rendering.value) return
  void renderPage(pageNumber.value, value)
}

async function retryRender(): Promise<void> {
  if (failedRender.value) await renderPage(failedRender.value.page, failedRender.value.zoom)
}

function focusPreview(): void {
  surface.value?.focus({ preventScroll: true })
}

defineExpose({ pageNumber, zoom, toolbarBusy, changePage, changeZoom, focusPreview })

onMounted(() => {
  if (typeof ResizeObserver === 'undefined' || !surface.value) return
  let previousWidth = surface.value.clientWidth
  resizeObserver = new ResizeObserver((entries) => {
    const width = entries[0]?.contentRect.width ?? 0
    if (!width || Math.abs(width - previousWidth) < 1) return
    previousWidth = width
    if (!rendering.value && !failedRender.value) void renderPage()
  })
  resizeObserver.observe(surface.value)
})

onBeforeUnmount(() => {
  loadGeneration += 1
  resizeObserver?.disconnect()
  resizeObserver = null
  void releaseDocument()
})
</script>

<template>
  <div
    class="client-pdf-preview"
    data-testid="client-pdf-preview"
  >
    <div class="client-pdf-preview__frame">
      <div
        ref="surface"
        class="client-pdf-preview__surface"
        :class="{ 'client-pdf-preview__surface--zoomed': zoom > 100 }"
        :aria-busy="!hasRenderedPage || loading || rendering"
        tabindex="0"
        role="region"
        aria-label="PDF 票面"
      >
        <div
          v-if="!hasRenderedPage"
          class="client-pdf-preview__state"
        >
          正在加载 PDF…
        </div>
        <canvas
          ref="canvas"
          class="client-pdf-preview__canvas"
          :class="{ 'client-pdf-preview__canvas--hidden': !hasRenderedPage }"
          aria-label="PDF 页面"
        />
      </div>
      <MaterialPreviewError
        v-if="failedRender"
        class="client-pdf-preview__error"
        message="无法显示请求的 PDF 页面，当前页面已保留"
        :loading="rendering"
        :retry="retryRender"
        :focus-preview="focusPreview"
      />
    </div>
  </div>
</template>

<style scoped>
.client-pdf-preview {
  display: flex;
  width: 100%;
  height: 100%;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
  background: var(--el-fill-color-light);
}
.client-pdf-preview__frame { display: flex; flex: 1; flex-direction: column; min-block-size: 0; }
.client-pdf-preview__error { margin: 8px; }
.client-pdf-preview__surface {
  position: relative;
  display: flex;
  min-height: 0;
  flex: 1;
  align-items: flex-start;
  justify-content: center;
  overflow: auto;
  scrollbar-gutter: stable;
  padding: 12px;
}
.client-pdf-preview__canvas {
  display: block;
  max-width: 100%;
  height: auto;
  background: var(--el-color-white);
  box-shadow: 0 2px 10px rgba(var(--expense-ink-rgb), 0.12);
}
.client-pdf-preview__surface--zoomed { justify-content: flex-start; }
.client-pdf-preview__surface--zoomed .client-pdf-preview__canvas { flex: none; max-width: none; }
.client-pdf-preview__canvas--hidden { visibility: hidden; }
.client-pdf-preview__state {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--el-text-color-secondary);
}
</style>
