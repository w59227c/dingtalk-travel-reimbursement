<script setup lang="ts">
import { WarningFilled } from '@element-plus/icons-vue'
</script>

<template>
  <div class="material-status-row">
    <el-icon
      class="material-status-icon"
      aria-hidden="true"
    >
      <WarningFilled />
    </el-icon>
    <div class="material-status-content">
      <slot />
    </div>
    <div
      v-if="$slots.actions"
      class="material-status-actions"
    >
      <slot name="actions" />
    </div>
  </div>
</template>

<style scoped>
.material-status-row {
  container: material-status / inline-size;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) fit-content(50%);
  align-items: center;
  gap: 4px 12px;
}
.material-status-icon { grid-area: 1 / 1; color: var(--el-color-warning-dark-2); font-size: 16px; }
.material-status-content { grid-area: 1 / 2; min-width: 0; overflow-wrap: anywhere; }
.material-status-actions { grid-area: 1 / 3; display: flex; justify-content: flex-end; }
@container material-status (width < 360px) {
  .material-status-content { grid-column: 2 / -1; }
  .material-status-actions { grid-area: 2 / 2 / auto / -1; }
  .material-status-actions :deep(.el-button) { min-height: 36px; }
}
</style>
