<script setup lang="ts">
defineProps<{ zoom: number; page?: number; pageCount?: number; busy?: boolean }>()
const emit = defineEmits<{ zoom: [value: number]; page: [value: number] }>()
</script>

<template>
  <div class="material-preview-toolbar">
    <nav
      v-if="page && pageCount"
      aria-label="PDF 预览翻页"
    >
      <el-button
        size="small"
        aria-label="上一页"
        :disabled="busy || page <= 1"
        @click="emit('page', page - 1)"
      >
        上一页
      </el-button>
      <span data-testid="pdf-preview-page-status">第 {{ page }} / {{ pageCount }} 页</span>
      <el-button
        size="small"
        aria-label="下一页"
        :disabled="busy || page >= pageCount"
        @click="emit('page', page + 1)"
      >
        下一页
      </el-button>
    </nav>
    <div
      role="group"
      aria-label="原票缩放"
    >
      <el-button
        size="small"
        aria-label="缩小票据"
        :disabled="busy || zoom <= 75"
        @click="emit('zoom', zoom - 25)"
      >
        −
      </el-button>
      <span aria-live="polite">{{ zoom }}%</span>
      <el-button
        size="small"
        aria-label="放大票据"
        :disabled="busy || zoom >= 200"
        @click="emit('zoom', zoom + 25)"
      >
        ＋
      </el-button>
      <el-button
        size="small"
        :disabled="busy || zoom === 100"
        @click="emit('zoom', 100)"
      >
        恢复 100%
      </el-button>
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
  font-size: 13px;
}
.material-preview-toolbar > * {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.material-preview-toolbar span { white-space: nowrap; }
.material-preview-toolbar :deep(.el-button) { margin: 0; }
</style>
