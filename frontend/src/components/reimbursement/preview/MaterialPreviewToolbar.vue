<script setup lang="ts">
import { onBeforeUpdate, onUpdated, ref } from 'vue'
import PendingActionButton from '@/components/PendingActionButton.vue'

defineProps<{ zoom: number; page?: number; pageCount?: number; busy?: boolean; disabled?: boolean }>()
const emit = defineEmits<{ zoom: [value: number]; focusPreview: [] }>()
const toolbar = ref<HTMLElement>()
let focusedButton: HTMLButtonElement | undefined

onBeforeUpdate(() => {
  const focused = document.activeElement
  focusedButton = focused instanceof HTMLButtonElement && toolbar.value?.contains(focused) ? focused : undefined
})
onUpdated(() => {
  if (focusedButton?.disabled && document.activeElement === document.body) emit('focusPreview')
})
</script>

<template>
  <div
    ref="toolbar"
    class="material-preview-toolbar"
  >
    <div class="preview-toolbar-row">
      <div
        class="preview-toolbar-zoom"
        role="group"
        aria-label="预览缩放"
      >
        <PendingActionButton
          size="small"
          aria-label="缩小预览"
          :busy="Boolean(busy) && !disabled && zoom > 75"
          :disabled="disabled || zoom <= 75"
          @click="emit('zoom', zoom - 25)"
        >
          −
        </PendingActionButton>
        <span
          class="preview-zoom-value"
          aria-live="polite"
        >{{ zoom }}%</span>
        <PendingActionButton
          size="small"
          aria-label="放大预览"
          :busy="Boolean(busy) && !disabled && zoom < 200"
          :disabled="disabled || zoom >= 200"
          @click="emit('zoom', zoom + 25)"
        >
          ＋
        </PendingActionButton>
      </div>
      <span
        v-if="page && pageCount && pageCount > 1"
        class="preview-page-position"
        data-testid="pdf-preview-page-status"
      >
        <span class="preview-page-label">第 </span>{{ page }} / {{ pageCount }}<span class="preview-page-label"> 页</span>
      </span>
      <div
        v-if="$slots.actions"
        class="preview-toolbar-actions"
      >
        <slot name="actions" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.material-preview-toolbar {
  container: preview-toolbar / inline-size;
  flex: none;
  padding: 8px;
  margin-bottom: 8px;
  background: var(--el-fill-color-light);
  border-radius: 6px;
  color: var(--el-text-color-regular);
  font-size: var(--expense-font-size-supporting);
}
.preview-toolbar-row {
  display: grid;
  grid-template-columns: minmax(max-content, 1fr) auto minmax(max-content, 1fr);
  align-items: center;
  gap: 8px;
}
.preview-toolbar-zoom,
.preview-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.preview-toolbar-zoom { grid-column: 1; justify-self: start; }
.preview-page-position {
  grid-column: 2;
  justify-self: center;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.preview-toolbar-actions { grid-column: 3; justify-self: end; }
.preview-zoom-value { min-width: 4ch; text-align: center; font-variant-numeric: tabular-nums; }
.material-preview-toolbar :deep(.el-button) { block-size: 32px; margin: 0; }
.material-preview-toolbar :deep(.pending-action-button[aria-busy='true']:not(:focus)::after) {
  display: none;
}
@container preview-toolbar (width < 520px) {
  .preview-toolbar-row { grid-template-columns: max-content minmax(0, 1fr) max-content; }
}
@container preview-toolbar (width < 422px) {
  .preview-toolbar-row, .preview-toolbar-zoom { gap: 4px; }
  .preview-toolbar-zoom :deep(.el-button) { inline-size: 28px; padding-inline: 0; }
}
@container preview-toolbar (width < 350px) {
  .preview-page-label { position: absolute; clip-path: inset(50%); }
  .preview-toolbar-actions :deep(.receipt-preview-mode) { min-inline-size: 68px; padding-inline: 6px; }
  .preview-toolbar-actions :deep(.receipt-preview-mode-prefix) { display: none; }
}
@container preview-toolbar (width < 300px) {
  .preview-toolbar-actions :deep(.attachment-download) { min-inline-size: 60px; padding-inline: 6px; }
}
</style>
