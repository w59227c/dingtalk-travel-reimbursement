<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import MaterialPreviewError from './MaterialPreviewError.vue'
import MaterialPreviewToolbar from './MaterialPreviewToolbar.vue'
import ClientPdfPreview from './ClientPdfPreview.vue'
import type { useMaterialPreview } from './useMaterialPreview'

const props = defineProps<{ controller: ReturnType<typeof useMaterialPreview> }>()
const materialPreview = props.controller
const preview = materialPreview.state
const previewLoading = computed(() => preview.loading)
const surface = ref<HTMLElement>()
const directPdf = ref<InstanceType<typeof ClientPdfPreview>>()
const surfaceSize = ref({ width: 0, height: 0 })
const imageSize = ref({ width: 0, height: 0 })
const zoom = ref(100)
const hasContent = computed(() => Boolean(preview.url || preview.blob))
const isPdf = computed(() => preview.kind === 'pdf')
const pdfImage = computed(() => isPdf.value && preview.mode === 'compatible')
const hasPageImage = computed(() => Boolean(preview.url && (preview.kind === 'image' || pdfImage.value)))
const hasSurface = computed(() => isPdf.value || hasContent.value)
const busy = computed(() => previewLoading.value || Boolean(directPdf.value?.toolbarBusy))
const fittedWidth = computed(() => {
  const { width, height } = imageSize.value
  const available = surfaceSize.value
  if (!width || !height) return 0
  return Math.min(width, available.width, available.height * (width / height))
})
const zoomed = computed(() => hasPageImage.value && zoom.value !== 100 && fittedWidth.value > 0)
watch([() => preview.name, () => preview.mode], () => { zoom.value = 100 })
watch(() => preview.url, () => { imageSize.value = { width: 0, height: 0 } })
watch([surface, () => Boolean(preview.url && preview.error)], ([element, keepScale], _, onCleanup) => {
  if (!element) return
  const measure = () => {
    const css = getComputedStyle(element)
    // A zoomed receipt can introduce scrollbars. Keep the fit baseline stable.
    surfaceSize.value = {
      width: Math.max(0, element.offsetWidth - parseFloat(css.borderLeftWidth) - parseFloat(css.borderRightWidth)),
      // Ignore height taken by the error, but continue to fit the available width.
      height: keepScale ? surfaceSize.value.height
        : Math.max(0, element.offsetHeight - parseFloat(css.borderTopWidth) - parseFloat(css.borderBottomWidth)),
    }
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
  if (directPdf.value?.focusPreview) directPdf.value.focusPreview()
  else surface.value?.focus({ preventScroll: true })
}

function changeZoom(value: number): void {
  if (busy.value || !hasContent.value) return
  if (directPdf.value) directPdf.value.changeZoom(value)
  else zoom.value = value
}

function changePage(page: number): void {
  if (busy.value || !hasContent.value) return
  if (directPdf.value) directPdf.value.changePage(page)
  else void materialPreview.goToPage(page)
}
</script>

<template>
  <MaterialPreviewError
    v-if="preview.error && !hasSurface"
    :message="preview.error"
    :loading="previewLoading"
    :retry="materialPreview.retry"
    :focus-preview="focusPreview"
  />
  <MaterialPreviewToolbar
    v-if="hasSurface"
    :zoom="directPdf?.zoom ?? zoom"
    :page="isPdf && preview.pageCount > 1 ? directPdf?.pageNumber ?? preview.page : undefined"
    :page-count="preview.pageCount"
    :busy="busy"
    :disabled="!hasContent"
    @focus-preview="focusPreview"
    @zoom="changeZoom"
    @page="changePage"
  />
  <div
    v-if="hasSurface"
    class="receipt-preview-page"
  >
    <div
      ref="surface"
      v-loading="previewLoading && hasPageImage"
      class="receipt-preview-surface"
      :class="{ 'receipt-preview-surface--zoomed': zoomed }"
      :tabindex="hasPageImage ? 0 : -1"
      role="region"
      aria-label="票面预览"
    >
      <img
        v-if="hasPageImage"
        data-testid="receipt-preview-page"
        :src="preview.url"
        :class="{ 'receipt-preview-image--fitted': fittedWidth }"
        :style="fittedWidth ? { width: fittedWidth * zoom / 100 + 'px' } : undefined"
        :alt="`${preview.name} 预览`"
        @load="measureImage"
      >
      <ClientPdfPreview
        v-else-if="isPdf && preview.mode === 'direct' && preview.blob"
        ref="directPdf"
        :source="preview.blob"
        @failed="materialPreview.setMode('compatible')"
        @page-count="materialPreview.setPdfPageCount"
      />
      <MaterialPreviewError
        v-else-if="preview.error"
        class="receipt-preview-initial-error"
        :message="preview.error"
        :loading="previewLoading"
        :retry="materialPreview.retry"
        :focus-preview="focusPreview"
      />
      <p
        v-else-if="previewLoading"
        class="field-help"
        role="status"
      >
        正在读取票据…
      </p>
    </div>
    <MaterialPreviewError
      v-if="preview.error && hasPageImage"
      class="receipt-preview-page-error"
      :message="preview.error"
      :loading="previewLoading"
      :retry="materialPreview.retry"
      :focus-preview="focusPreview"
    />
  </div>
  <p
    v-else-if="previewLoading && !preview.error"
    class="field-help receipt-preview-loading"
    role="status"
  >
    正在读取票据…
  </p>
  <p
    v-if="hasSurface"
    class="field-help receipt-preview-help"
  >
    <span>预览本次报销的原始材料，请核对金额、日期和票面内容。</span>
    <el-button
      v-if="isPdf"
      :data-testid="pdfImage ? undefined : 'use-compatible-pdf-preview'"
      class="receipt-preview-mode"
      type="primary"
      plain
      size="small"
      @click="materialPreview.setMode(pdfImage ? 'direct' : 'compatible')"
    >
      {{ pdfImage ? '用 PDF 预览' : '用图片预览' }}
    </el-button>
  </p>
</template>

<style scoped>
.receipt-preview-page { display: flex; flex-direction: column; min-inline-size: 0; }
.receipt-preview-page-error { margin-block-start: 8px; }
.receipt-preview-mode { flex: none; min-inline-size: 96px; margin-inline-start: auto; }
.receipt-preview-initial-error { margin: 12px; width: max-content; max-width: calc(100% - 24px); }
.receipt-preview-surface {
  isolation: isolate;
  justify-content: safe center;
  align-items: safe center;
}
.receipt-preview-surface--zoomed {
  overflow: auto;
  justify-content: flex-start;
  align-items: flex-start;
}
.receipt-preview-surface img.receipt-preview-image--fitted {
  flex: none;
  max-width: none;
  max-height: none;
  height: auto;
}
</style>
