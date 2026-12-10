<script setup lang="ts">
import { ref } from 'vue'
import MaterialPreviewError from './MaterialPreviewError.vue'
import MaterialPreviewToolbar from './MaterialPreviewToolbar.vue'

withDefaults(defineProps<{
  zoom?: number
  page?: number
  pageCount?: number
  zoomBusy?: boolean
  zoomDisabled?: boolean
  loading: boolean
  error: string
  retry: () => Promise<void>
  retryDisabled?: boolean
}>(), { zoom: 100, page: undefined, pageCount: undefined })
const emit = defineEmits<{ zoom: [value: number]; focusPreview: [] }>()
const surface = ref<HTMLElement>()

function focusPreview(): void {
  const previous = document.activeElement
  emit('focusPreview')
  if (document.activeElement === previous) surface.value?.focus({ preventScroll: true })
}
</script>

<template>
  <div class="document-preview">
    <MaterialPreviewToolbar
      :zoom="zoom"
      :page="page"
      :page-count="pageCount"
      :busy="zoomBusy"
      :disabled="zoomDisabled"
      @zoom="emit('zoom', $event)"
      @focus-preview="focusPreview"
    >
      <template
        v-if="$slots.actions"
        #actions
      >
        <slot name="actions" />
      </template>
    </MaterialPreviewToolbar>
    <div
      ref="surface"
      class="document-preview-surface"
      tabindex="-1"
    >
      <slot />
      <MaterialPreviewError
        v-if="error"
        class="document-preview-error"
        :message="error"
        :loading="loading"
        :retry="retry"
        :retry-disabled="retryDisabled"
        :focus-preview="focusPreview"
      />
      <p
        v-else-if="loading"
        class="document-preview-loading"
        role="status"
      >
        正在加载预览…
      </p>
    </div>
    <slot name="notice" />
  </div>
</template>

<style scoped>
.document-preview {
  display: flex;
  flex-direction: column;
  min-inline-size: 0;
}
.document-preview-surface {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  block-size: var(--document-preview-surface-height, auto);
  min-block-size: var(--document-preview-surface-min-height, 0px);
  overflow: auto;
  border: 1px solid var(--el-border-color-light);
  border-radius: 10px;
  background: var(--expense-panel-background);
}
.document-preview-error {
  align-self: flex-start;
  max-inline-size: calc(100% - 24px);
  margin: 12px;
}
.document-preview-loading {
  display: grid;
  flex: 1;
  place-content: center;
  margin: 0;
  color: var(--el-text-color-secondary);
}
</style>
