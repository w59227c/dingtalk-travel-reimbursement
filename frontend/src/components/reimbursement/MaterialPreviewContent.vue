<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import MaterialPreviewToolbar from './MaterialPreviewToolbar.vue'
import ClientPdfPreview from './ClientPdfPreview.vue'
import type { useMaterialPreview } from './useMaterialPreview'

const props = defineProps<{ controller: ReturnType<typeof useMaterialPreview>; mobile: boolean }>()
const materialPreview = props.controller
const preview = materialPreview.state
const previewLoading = computed(() => preview.loading)
const surface = ref<HTMLElement>()
const surfaceSize = ref({ width: 0, height: 0 })
const imageSize = ref({ width: 0, height: 0 })
const zoom = ref(100)
const hasContent = computed(() => Boolean(preview.url || preview.blob))
const pdfImage = computed(() => preview.kind === 'pdf' && preview.mode === 'compatible')
const hasPageImage = computed(() => Boolean(preview.url && (preview.kind === 'image' || pdfImage.value)))
const hasToolbar = computed(() => hasPageImage.value || (pdfImage.value && preview.pageCount > 0))
const fittedWidth = computed(() => {
  const { width, height } = imageSize.value
  const available = surfaceSize.value
  if (!width || !height) return 0
  return Math.min(width, available.width, available.height * (width / height))
})
const zoomed = computed(() => hasPageImage.value && zoom.value !== 100 && fittedWidth.value > 0)
watch([() => preview.name, () => preview.mode], () => { zoom.value = 100 })
watch(() => preview.url, () => { imageSize.value = { width: 0, height: 0 } })
watch(surface, (element, _, onCleanup) => {
  if (!element) return
  const measure = () => {
    const css = getComputedStyle(element)
    // A zoomed receipt can introduce scrollbars. Keep the fit baseline stable.
    surfaceSize.value = {
      width: Math.max(0, element.offsetWidth - parseFloat(css.borderLeftWidth) - parseFloat(css.borderRightWidth)),
      height: Math.max(0, element.offsetHeight - parseFloat(css.borderTopWidth) - parseFloat(css.borderBottomWidth)),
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
</script>

<template>
  <ActionableAlert
    v-if="preview.error"
    class="receipt-preview-error"
    :message="preview.error"
    omit-retry-hint
  >
    <template #actions>
      <el-button
        type="primary"
        link
        :loading="previewLoading"
        @click="materialPreview.retry"
      >
        重试预览
      </el-button>
    </template>
  </ActionableAlert>
  <MaterialPreviewToolbar
    v-if="hasToolbar && (!preview.error || hasPageImage)"
    :zoom="zoom"
    :page="pdfImage ? preview.page : undefined"
    :page-count="pdfImage ? preview.pageCount : undefined"
    :busy="previewLoading"
    @zoom="zoom = $event"
    @page="materialPreview.goToPage"
  />
  <div
    v-if="hasContent"
    ref="surface"
    v-loading="previewLoading"
    class="receipt-preview-surface"
    :class="{ 'receipt-preview-surface--zoomed': zoomed }"
  >
    <img
      v-if="hasPageImage"
      data-testid="receipt-preview-page"
      :src="preview.url"
      :style="zoomed ? { width: fittedWidth * zoom / 100 + 'px' } : undefined"
      :alt="`${preview.name} 预览`"
      @load="measureImage"
    >
    <iframe
      v-else-if="preview.kind === 'pdf'
        && preview.mode === 'direct'
        && !props.mobile
        && preview.url"
      :src="preview.url"
      :title="`${preview.name} PDF 预览`"
      @error="materialPreview.setMode('compatible')"
    />
    <ClientPdfPreview
      v-else-if="preview.kind === 'pdf'
        && preview.mode === 'direct'
        && props.mobile
        && preview.blob"
      :source="preview.blob"
      @failed="materialPreview.setMode('compatible')"
    />
  </div>
  <p
    v-else-if="previewLoading"
    class="field-help"
    role="status"
  >
    正在读取票据…
  </p>
  <p
    v-if="hasContent || preview.kind === 'pdf'"
    class="field-help receipt-preview-help"
  >
    <span v-if="hasContent">预览本次报销的原始材料，请核对金额、日期和票面内容。</span>
    <el-button
      v-if="preview.kind === 'pdf' && preview.mode === 'direct'"
      data-testid="use-compatible-pdf-preview"
      type="primary"
      plain
      size="small"
      @click="materialPreview.setMode('compatible')"
    >
      用图片预览
    </el-button>
    <el-button
      v-else-if="preview.kind === 'pdf'"
      type="primary"
      plain
      size="small"
      @click="materialPreview.setMode('direct')"
    >
      用 PDF 预览
    </el-button>
  </p>
</template>

<style scoped>
.receipt-preview-error:not(:last-child) { margin-bottom: 8px; }
.receipt-preview-surface--zoomed {
  overflow: auto;
  justify-content: flex-start;
  align-items: flex-start;
}
.receipt-preview-surface--zoomed img {
  flex: none;
  max-width: none;
  max-height: none;
  height: auto;
}
</style>
