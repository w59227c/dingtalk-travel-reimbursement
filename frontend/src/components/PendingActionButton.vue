<script setup lang="ts">
import { ref } from 'vue'
import type { ButtonInstance } from 'element-plus'

const props = defineProps<{ busy: boolean; disabled?: boolean }>()
const emit = defineEmits<{ click: [event: MouseEvent] }>()
const button = ref<ButtonInstance>()
defineExpose({ focus: () => button.value?.ref?.focus({ preventScroll: true }) })

function activate(event: MouseEvent): void {
  if (props.busy || props.disabled) {
    event.preventDefault()
    return
  }
  emit('click', event)
}
</script>

<template>
  <el-button
    ref="button"
    class="pending-action-button"
    :class="{ 'is-loading': busy }"
    :disabled="disabled && !busy"
    :aria-disabled="busy || disabled"
    :aria-busy="busy"
    @click="activate"
  >
    <slot />
  </el-button>
</template>

<style scoped>
.pending-action-button { position: relative; }
.pending-action-button.is-link { padding-inline-start: 16px; }
.pending-action-button[aria-busy='true'] { cursor: wait; pointer-events: auto; }
.pending-action-button[aria-busy='true']::after {
  position: absolute;
  inset-inline-start: 4px;
  inset-block-start: calc(50% - 4px);
  width: 8px;
  height: 8px;
  box-sizing: border-box;
  border: 1px solid currentColor;
  border-inline-end-color: transparent;
  border-radius: 50%;
  animation: pending-action-spin .8s linear infinite;
  content: '';
}
@keyframes pending-action-spin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .pending-action-button[aria-busy='true']::after { animation: none; }
}
</style>
