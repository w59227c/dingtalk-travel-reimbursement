<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { apiErrorMessage } from '@/api/errors'
import { PreviewPageReadError, type PreviewPageRenderer } from './continuousPreview'

const props = defineProps<{
  page: number
  width: number
  bitmap: boolean
  renderPage: PreviewPageRenderer
}>()
const emit = defineEmits<{ pdfRenderFailed: []; focusPreview: [] }>()
const content = ref<HTMLElement>()
const canvasLayer = ref<HTMLElement>()
const errorId = useId()
const imageUrl = ref('')
const pending = ref(true)
const hasPreview = ref(false)
const error = ref('')
let active: AbortController | undefined

function clearImage(): void {
  if (imageUrl.value) URL.revokeObjectURL(imageUrl.value)
  imageUrl.value = ''
}

function imageIsCurrent(event: Event): boolean {
  return (event.currentTarget as HTMLImageElement).getAttribute('src') === imageUrl.value
}

function imageLoaded(event: Event): void {
  if (imageIsCurrent(event)) canvasLayer.value?.replaceChildren()
}

function imageFailed(event: Event): void {
  if (!imageIsCurrent(event)) return
  clearImage()
  hasPreview.value = Boolean(canvasLayer.value?.firstChild)
  error.value = '本页图片暂时无法显示'
}

async function render(retry = false): Promise<void> {
  active?.abort()
  const request = new AbortController()
  active = request
  pending.value = true
  try {
    const result = await props.renderPage(props.page, props.width, request.signal, retry)
    if (request.signal.aborted) return
    if (result instanceof Blob) {
      clearImage()
      imageUrl.value = URL.createObjectURL(result)
    } else {
      clearImage()
      canvasLayer.value?.replaceChildren(result)
    }
    hasPreview.value = true
    error.value = ''
  } catch (cause) {
    if (request.signal.aborted) return
    error.value = props.bitmap ? apiErrorMessage(cause, '页面暂时无法读取') : '本页暂时无法显示'
    if (!props.bitmap && !(cause instanceof PreviewPageReadError)) emit('pdfRenderFailed')
  } finally {
    if (!request.signal.aborted) pending.value = false
  }
}

async function retry(event: MouseEvent): Promise<void> {
  const trigger = event.currentTarget
  const focused = document.activeElement === trigger
  await render(true)
  await nextTick()
  if (focused && trigger instanceof HTMLElement && !trigger.isConnected
    && document.activeElement === document.body) emit('focusPreview')
}

watch([() => props.bitmap, () => props.bitmap ? 0 : Math.round(props.width)], () => { void render() }, { flush: 'post' })
watch(canvasLayer, (layer) => { if (layer) void render() }, { flush: 'post' })
onBeforeUnmount(() => {
  if (content.value?.contains(document.activeElement)) emit('focusPreview')
  active?.abort()
  clearImage()
})
</script>

<template>
  <div
    ref="content"
    class="preview-page-content"
    :aria-busy="pending"
  >
    <div
      ref="canvasLayer"
      class="preview-page-canvas"
    />
    <img
      v-if="imageUrl"
      :src="imageUrl"
      :alt="`第 ${page} 页`"
      @load="imageLoaded"
      @error="imageFailed"
    >
    <div
      v-if="!hasPreview || error"
      class="preview-page-status"
      :class="{ 'preview-page-status--with-content': hasPreview }"
    >
      <div
        v-if="error"
        class="preview-page-feedback"
      >
        <RequestErrorMessage
          :id="errorId"
          class="preview-page-error"
          :message="error"
          omit-retry-hint
        />
        <PendingActionButton
          link
          type="primary"
          :aria-describedby="errorId"
          :busy="pending"
          @click="retry"
        >
          重试第 {{ page }} 页
        </PendingActionButton>
      </div>
      <span v-else>正在加载第 {{ page }} 页…</span>
    </div>
  </div>
</template>

<style scoped>
.preview-page-content, .preview-page-canvas, .preview-page-status,
.preview-page-content > img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.preview-page-canvas :deep(canvas) { display: block; width: 100%; height: 100%; }
.preview-page-content > img { object-fit: contain; }
.preview-page-status {
  display: grid;
  place-content: center;
  place-content: safe center;
  box-sizing: border-box;
  padding: 4px;
  overflow: auto;
  color: var(--el-text-color-secondary);
  background: var(--el-color-white);
}
.preview-page-status--with-content {
  position: sticky;
  inset-block-end: auto;
  height: auto;
  max-height: 100%;
  border-block-end: 1px solid var(--el-border-color-light);
}
.preview-page-feedback {
  display: grid;
  justify-items: center;
  gap: 4px;
  min-inline-size: 0;
}
.preview-page-error {
  overflow-wrap: anywhere;
  color: var(--el-color-danger);
  font-size: var(--expense-font-size-supporting);
}
</style>
