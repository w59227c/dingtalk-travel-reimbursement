<script setup lang="ts">
import { onBeforeUpdate, onUpdated, ref } from 'vue'
import { ArrowLeft, ArrowRight, RefreshRight } from '@element-plus/icons-vue'
import PendingActionButton from '@/components/PendingActionButton.vue'

defineProps<{ zoom: number; page?: number; pageCount?: number; busy?: boolean; disabled?: boolean }>()
const emit = defineEmits<{ zoom: [value: number]; page: [value: number]; focusPreview: [] }>()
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
    <div
      role="group"
      aria-label="原票缩放"
    >
      <PendingActionButton
        size="small"
        aria-label="缩小票据"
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
        aria-label="放大票据"
        :busy="Boolean(busy) && !disabled && zoom < 200"
        :disabled="disabled || zoom >= 200"
        @click="emit('zoom', zoom + 25)"
      >
        ＋
      </PendingActionButton>
      <PendingActionButton
        size="small"
        aria-label="恢复 100%"
        title="恢复 100%"
        :busy="Boolean(busy) && !disabled && zoom !== 100"
        :disabled="disabled || zoom === 100"
        @click="emit('zoom', 100)"
      >
        <span class="preview-toolbar-label">恢复 100%</span>
        <el-icon
          class="preview-toolbar-icon"
          aria-hidden="true"
        >
          <RefreshRight />
        </el-icon>
      </PendingActionButton>
    </div>
    <nav
      v-if="page && pageCount"
      aria-label="PDF 预览翻页"
    >
      <PendingActionButton
        size="small"
        aria-label="上一页"
        title="上一页"
        :busy="Boolean(busy) && !disabled && page > 1"
        :disabled="disabled || page <= 1"
        @click="emit('page', page - 1)"
      >
        <span class="preview-toolbar-label">上一页</span>
        <el-icon
          class="preview-toolbar-icon"
          aria-hidden="true"
        >
          <ArrowLeft />
        </el-icon>
      </PendingActionButton>
      <span data-testid="pdf-preview-page-status"><span class="preview-page-label">第 </span>{{ page }} / {{ pageCount }}<span class="preview-page-label"> 页</span></span>
      <PendingActionButton
        size="small"
        aria-label="下一页"
        title="下一页"
        :busy="Boolean(busy) && !disabled && page < pageCount"
        :disabled="disabled || page >= pageCount"
        @click="emit('page', page + 1)"
      >
        <span class="preview-toolbar-label">下一页</span>
        <el-icon
          class="preview-toolbar-icon"
          aria-hidden="true"
        >
          <ArrowRight />
        </el-icon>
      </PendingActionButton>
    </nav>
  </div>
</template>

<style scoped>
.material-preview-toolbar {
  container: preview-toolbar / inline-size;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  flex: none;
  padding: 8px;
  margin-bottom: 8px;
  background: var(--el-fill-color-light);
  border-radius: 6px;
  color: var(--el-text-color-regular);
  font-size: var(--expense-font-size-supporting);
}
.material-preview-toolbar > * {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.material-preview-toolbar span { white-space: nowrap; }
.preview-zoom-value { min-width: 4ch; text-align: center; }
.preview-toolbar-icon { display: none; }
.material-preview-toolbar :deep(.el-button) { margin: 0; }
.material-preview-toolbar :deep(.pending-action-button[aria-busy='true']:not(:focus)::after) {
  display: none;
}
@container preview-toolbar (width < 422px) {
  .material-preview-toolbar > * { gap: 4px; }
  .material-preview-toolbar :deep(.el-button) { inline-size: 28px; min-height: 32px; padding-inline: 0; }
  .preview-toolbar-label { display: none; }
  .preview-toolbar-icon { display: inline-flex; }
}
@container preview-toolbar (width < 256px) {
  .preview-page-label { position: absolute; clip-path: inset(50%); }
}
</style>
