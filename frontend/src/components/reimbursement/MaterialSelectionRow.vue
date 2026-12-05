<script setup lang="ts">
import type { ReimbursementDraftFile } from '@/types/reimbursements'

defineProps<{
  file: ReimbursementDraftFile
  mobile?: boolean
  previewLoading?: boolean
}>()

defineEmits<{ preview: [file: ReimbursementDraftFile] }>()
</script>

<template>
  <div
    class="material-selection-row"
    :class="{ 'material-selection-row--mobile': mobile }"
  >
    <el-checkbox
      :value="file.id"
      :aria-label="file.name"
      class="material-selection-row__checkbox"
    >
      <slot />
    </el-checkbox>
    <el-button
      class="material-selection-row__preview"
      type="primary"
      link
      :aria-label="`预览 ${file.name}`"
      :disabled="previewLoading"
      @click="$emit('preview', file)"
    >
      预览
    </el-button>
  </div>
</template>

<style scoped>
.material-selection-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
}
.material-selection-row:has(.el-checkbox.is-checked) { background: var(--el-color-primary-light-9); }
.material-selection-row__checkbox.el-checkbox {
  display: flex;
  min-width: 0;
  height: auto;
  min-height: 40px;
  margin: 0;
}
.material-selection-row__checkbox :deep(.el-checkbox__label) {
  display: grid;
  min-width: 0;
  white-space: normal;
}
.material-selection-row__preview { min-width: 32px; min-height: 32px; }
.material-selection-row--mobile .material-selection-row__checkbox.el-checkbox,
.material-selection-row--mobile .material-selection-row__preview { min-height: 44px; }
.material-selection-row__preview:focus-visible { outline: 2px solid var(--expense-info-text-color); outline-offset: -2px; }
</style>
