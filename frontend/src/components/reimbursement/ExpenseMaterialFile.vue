<script setup lang="ts">
import { nextTick } from 'vue'

withDefaults(defineProps<{
  name: string
  previewAvailable: boolean
  previewLoading: boolean
  previewLabel?: string
  summary?: string
  inlineActions?: boolean
  unlinkable?: boolean
  unlinkDisabled?: boolean
  mobile?: boolean
}>(), { summary: '', previewLabel: undefined })
const emit = defineEmits<{ preview: []; unlink: [] }>()

async function unlink(event: MouseEvent): Promise<void> {
  const button = event.currentTarget as HTMLButtonElement
  const fallback = document.activeElement === button
    ? button.closest('.el-table__row, .expense-mobile-card')?.querySelector<HTMLElement>('.expense-item-card__description')
    : null
  emit('unlink')
  await nextTick()
  if (fallback?.isConnected && !button.isConnected && document.activeElement === document.body) {
    fallback.focus({ preventScroll: true })
  }
}
</script>

<template>
  <div
    class="expense-material-file"
    :class="{
      'expense-material-file--inline-actions': inlineActions || unlinkable,
      'expense-material-file--mobile': mobile,
    }"
  >
    <button
      v-if="previewAvailable"
      type="button"
      class="material-preview"
      :disabled="previewLoading"
      :aria-label="previewLabel"
      @click="$emit('preview')"
    >
      {{ name }} · 预览
    </button>
    <span
      v-else
      class="expense-material-file__name"
    >{{ name }}</span>
    <p
      v-if="summary"
      class="linked-proof-summary"
    >
      {{ summary }}
    </p>
    <div
      v-if="unlinkable || $slots.actions"
      class="material-actions"
    >
      <el-button
        v-if="unlinkable"
        plain
        size="small"
        :disabled="unlinkDisabled"
        :aria-label="`解除关联 ${name}`"
        @click="unlink"
      >
        解除关联
      </el-button>
      <slot
        v-else
        name="actions"
      />
    </div>
  </div>
</template>

<style scoped>
.expense-material-file { display: grid; min-width: 0; gap: 6px; font-size: 12px; line-height: 1.6; }
.expense-material-file + .expense-material-file { padding-top: 8px; border-top: 1px solid #eaeef4; }
.material-preview { justify-self: start; max-width: 100%; padding: 0; border: 0; background: none; color: var(--el-color-primary); cursor: pointer; overflow-wrap: anywhere; text-align: left; font: inherit; font-weight: 600; }
.expense-material-file__name { color: #667085; overflow-wrap: anywhere; }
.linked-proof-summary { margin: 0; color: #98a2b3; overflow-wrap: anywhere; }
.material-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; }
.material-actions :deep(.el-button) { margin-left: 0; }
.expense-material-file--inline-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.expense-material-file--inline-actions :is(.material-preview, .expense-material-file__name) { flex: 1 1 5.5em; min-width: 0; }
.expense-material-file--inline-actions .linked-proof-summary { flex-basis: 100%; order: 1; }
.expense-material-file--inline-actions .material-actions { flex: none; margin-inline-start: auto; }
.expense-material-file--inline-actions.expense-material-file--mobile :deep(.material-actions .el-button) { min-height: 44px; }
</style>
