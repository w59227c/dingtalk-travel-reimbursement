<script setup lang="ts">
import { onBeforeUpdate, onUpdated, ref } from 'vue'
import PendingActionButton from '@/components/PendingActionButton.vue'

defineProps<{ zoom: number; page?: number; pageCount?: number; busy?: boolean }>()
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
    <nav
      v-if="page && pageCount"
      aria-label="PDF 预览翻页"
    >
      <PendingActionButton
        size="small"
        aria-label="上一页"
        :busy="Boolean(busy) && page > 1"
        :disabled="page <= 1"
        @click="emit('page', page - 1)"
      >
        上一页
      </PendingActionButton>
      <span data-testid="pdf-preview-page-status">第 {{ page }} / {{ pageCount }} 页</span>
      <PendingActionButton
        size="small"
        aria-label="下一页"
        :busy="Boolean(busy) && page < pageCount"
        :disabled="page >= pageCount"
        @click="emit('page', page + 1)"
      >
        下一页
      </PendingActionButton>
    </nav>
    <div
      role="group"
      aria-label="原票缩放"
    >
      <PendingActionButton
        size="small"
        aria-label="缩小票据"
        :busy="Boolean(busy) && zoom > 75"
        :disabled="zoom <= 75"
        @click="emit('zoom', zoom - 25)"
      >
        −
      </PendingActionButton>
      <span aria-live="polite">{{ zoom }}%</span>
      <PendingActionButton
        size="small"
        aria-label="放大票据"
        :busy="Boolean(busy) && zoom < 200"
        :disabled="zoom >= 200"
        @click="emit('zoom', zoom + 25)"
      >
        ＋
      </PendingActionButton>
      <PendingActionButton
        size="small"
        :busy="Boolean(busy) && zoom !== 100"
        :disabled="zoom === 100"
        @click="emit('zoom', 100)"
      >
        恢复 100%
      </PendingActionButton>
    </div>
  </div>
</template>

<style scoped>
.material-preview-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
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
.material-preview-toolbar :deep(.el-button) { margin: 0; }
.material-preview-toolbar :deep(.pending-action-button[aria-busy='true']:not(:focus)::after) {
  display: none;
}
</style>
