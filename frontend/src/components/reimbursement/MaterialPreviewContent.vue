<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import DocumentPreviewPane from './DocumentPreviewPane.vue'
import ClientPdfPreview from './ClientPdfPreview.vue'
import type { useMaterialPreview } from './useMaterialPreview'

const props = defineProps<{ controller: ReturnType<typeof useMaterialPreview> }>()
const materialPreview = props.controller
const preview = materialPreview.state
const imageViewport = ref<HTMLElement>()
const directPdf = ref<InstanceType<typeof ClientPdfPreview>>()
const surfaceSize = ref({ width: 0, height: 0 })
const imageSize = ref({ width: 0, height: 0 })
const zoom = ref(100)
const pdfError = ref('')
const hasPdfPages = computed(() => Boolean(directPdf.value?.pageCount))
const hasContent = computed(() => Boolean(preview.url || preview.blob || pdfImage.value || hasPdfPages.value))
const isPdf = computed(() => preview.kind === 'pdf')
const pdfImage = computed(() => isPdf.value && preview.mode === 'compatible')
const hasPageImage = computed(() => Boolean(preview.url && preview.kind === 'image'))
const busy = computed(() => preview.loading || Boolean(directPdf.value?.toolbarBusy))
const fittedWidth = computed(() => {
  const { width, height } = imageSize.value
  const available = surfaceSize.value
  if (!width || !height) return 0
  return Math.min(width, available.width, available.height * (width / height))
})
const zoomed = computed(() => hasPageImage.value && zoom.value !== 100 && fittedWidth.value > 0)
watch(() => preview.generation, () => { zoom.value = 100; pdfError.value = '' })
watch(() => preview.mode, () => { pdfError.value = '' })
watch(() => preview.url, () => { imageSize.value = { width: 0, height: 0 } })
watch(imageViewport, (element, _, onCleanup) => {
  if (!element) return
  const measure = () => {
    // A zoomed receipt can introduce scrollbars. Keep the fit baseline stable.
    surfaceSize.value = { width: element.offsetWidth, height: element.offsetHeight }
  }
  measure()
  if (typeof ResizeObserver === 'undefined') {
    window.addEventListener('resize', measure)
    onCleanup(() => window.removeEventListener('resize', measure))
    return
  }
  const observer = new ResizeObserver(measure)
  observer.observe(element, { box: 'border-box' })
  onCleanup(() => observer.disconnect())
}, { flush: 'post' })

function measureImage(event: Event) {
  const image = event.currentTarget as HTMLImageElement
  imageSize.value = { width: image.naturalWidth, height: image.naturalHeight }
}

function focusPreview(): void {
  if ((!pdfError.value || hasPdfPages.value) && directPdf.value?.focusPreview) directPdf.value.focusPreview()
  else imageViewport.value?.focus({ preventScroll: true })
}

function changeZoom(value: number): void {
  if (busy.value || !hasContent.value) return
  if (directPdf.value) directPdf.value.changeZoom(value)
  else zoom.value = value
}

function handlePdfFailure(message: string): void {
  if (!pdfImage.value && !hasPdfPages.value) materialPreview.setMode('compatible')
  else pdfError.value = message
}

async function retry(): Promise<void> {
  if (!pdfError.value) {
    await materialPreview.retry()
    return
  }
  const reader = directPdf.value
  if (reader && await reader.retry() && directPdf.value === reader) pdfError.value = ''
}
</script>

<template>
  <DocumentPreviewPane
    class="receipt-preview"
    :zoom="directPdf?.zoom ?? zoom"
    :page="directPdf?.pageNumber"
    :page-count="directPdf?.pageCount"
    :zoom-busy="busy"
    :zoom-disabled="!hasContent || Boolean(pdfError)"
    :loading="pdfError ? Boolean(directPdf?.loading) : preview.loading && !hasContent"
    :error="pdfError || preview.error"
    :retry="retry"
    @focus-preview="focusPreview"
    @zoom="changeZoom"
  >
    <template
      v-if="isPdf"
      #actions
    >
      <el-button
        :data-testid="pdfImage ? undefined : 'use-compatible-pdf-preview'"
        class="receipt-preview-mode"
        :aria-label="pdfImage ? '切换为 PDF 预览' : '切换为图片预览'"
        :aria-busy="hasPdfPages && busy"
        type="primary"
        plain
        size="small"
        @click="materialPreview.setMode(pdfImage ? 'direct' : 'compatible')"
      >
        <span><span class="receipt-preview-mode-prefix">切换为</span>{{ pdfImage ? ' PDF 预览' : '图片预览' }}</span>
      </el-button>
    </template>
    <div
      v-if="hasPageImage"
      ref="imageViewport"
      v-loading="preview.loading"
      class="receipt-preview-image-viewport"
      :class="{ 'receipt-preview-image-viewport--zoomed': zoomed }"
      tabindex="0"
      role="region"
      aria-label="票面预览"
    >
      <img
        data-testid="receipt-preview-page"
        :src="preview.url"
        :class="{ 'receipt-preview-image--fitted': fittedWidth }"
        :style="fittedWidth ? { width: fittedWidth * zoom / 100 + 'px' } : undefined"
        :alt="`${preview.name} 预览`"
        @load="measureImage"
      >
    </div>
    <ClientPdfPreview
      v-else-if="isPdf && (preview.blob || pdfImage || directPdf)"
      v-show="!pdfError || hasPdfPages"
      ref="directPdf"
      :key="preview.generation"
      :source="preview.blob"
      :bitmap="pdfImage"
      :read-page-sizes="materialPreview.readPageSizes"
      :read-page-image="materialPreview.readPageImage"
      @failed="handlePdfFailure"
      @page-failed="materialPreview.setMode('compatible')"
    />
  </DocumentPreviewPane>
</template>

<style scoped>
.receipt-preview {
  --document-preview-surface-height: min(70dvh, 760px);
  --document-preview-surface-min-height: 360px;
}
@media (max-width: 600px) {
  .receipt-preview {
    --document-preview-surface-height: 68dvh;
    --document-preview-surface-min-height: 280px;
  }
}
.receipt-preview--standalone {
  flex: 1 0 0;
  min-block-size: min(280px, 40dvh);
  --document-preview-surface-height: auto;
  --document-preview-surface-min-height: 0px;
}
.receipt-preview-mode { min-inline-size: 120px; white-space: nowrap; }
.receipt-preview-image-viewport {
  display: flex;
  flex: 1 1 0;
  min-block-size: 0;
  isolation: isolate;
  justify-content: safe center;
  align-items: safe center;
  overflow: auto;
}
.receipt-preview-image-viewport--zoomed {
  justify-content: flex-start;
  align-items: flex-start;
}
.receipt-preview-image-viewport img { max-width: 100%; max-height: 100%; object-fit: contain; }
.receipt-preview-image-viewport img.receipt-preview-image--fitted {
  flex: none;
  max-width: none;
  max-height: none;
  height: auto;
}
</style>
