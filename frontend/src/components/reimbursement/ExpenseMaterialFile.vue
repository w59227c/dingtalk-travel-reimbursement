<script setup lang="ts">
import { computed, useId } from 'vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import type { MaterialRecognitionStatus, MaterialRecovery } from '@/utils/receiptFiles'
import MaterialStateRecoveryNotice from './MaterialStateRecoveryNotice.vue'

const props = withDefaults(defineProps<{
  name: string
  previewAvailable: boolean
  previewLoading: boolean
  previewLabel?: string
  summary?: string
  inlineActions?: boolean
  actionReason?: string
  sharedActionReason?: { id: string; text: string }
  recognition?: MaterialRecognitionStatus
  recovery?: MaterialRecovery
}>(), { summary: '', previewLabel: undefined, actionReason: '', sharedActionReason: undefined, recognition: undefined, recovery: undefined })
defineEmits<{ preview: []; retry: [event: MouseEvent]; reconcile: [event: MouseEvent] }>()
const reasonId = useId()
const describedBy = computed(() => {
  if (!props.actionReason) return undefined
  return props.actionReason === props.sharedActionReason?.text ? props.sharedActionReason.id : reasonId
})
</script>

<template>
  <div
    class="expense-material-file"
    :class="{ 'expense-material-file--inline-actions': inlineActions }"
  >
    <button
      v-if="previewAvailable"
      type="button"
      class="material-preview text-action"
      :disabled="previewLoading"
      :aria-label="previewLabel"
      @click="$emit('preview')"
    >
      <span class="text-action-label">{{ name }}</span>{{ ' · 预览' }}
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
      v-if="$slots.actions || recognition"
      class="material-actions"
    >
      <PendingActionButton
        v-if="recognition"
        class="material-recognition-retry"
        type="primary"
        plain
        size="small"
        :busy="recognition.retrying"
        :disabled="Boolean(actionReason)"
        :aria-describedby="describedBy"
        @click="$emit('retry', $event)"
      >
        重新识别
      </PendingActionButton>
      <slot
        name="actions"
        :described-by="describedBy"
      />
    </div>
    <MaterialStateRecoveryNotice
      v-if="recovery"
      :message="recovery.message"
      :busy="recovery.busy"
      :loading="recovery.loading"
      @reload="$emit('reconcile', $event)"
    />
    <p
      v-else-if="recognition?.error"
      class="field-error expense-material-file__recognition-error"
    >
      <RequestErrorMessage
        :message="recognition.error"
        omit-retry-hint
      />
    </p>
    <p
      v-if="describedBy === reasonId"
      :id="reasonId"
      class="expense-material-file__action-reason"
    >
      {{ actionReason }}
    </p>
  </div>
</template>

<style scoped>
.expense-material-file { display: grid; min-width: 0; gap: 6px; font-size: var(--expense-font-size-meta); line-height: 1.6; }
.expense-material-file + .expense-material-file { padding-top: 8px; border-top: 1px solid var(--el-border-color-lighter); }
.material-preview { justify-self: start; max-width: 100%; padding: 0; border: 0; background: none; overflow-wrap: anywhere; text-align: left; font: inherit; font-weight: 600; }
.expense-material-file__name { color: var(--expense-supporting-text-color); overflow-wrap: anywhere; }
:is(.linked-proof-summary, .expense-material-file__action-reason) { margin: 0; color: var(--expense-supporting-text-color); overflow-wrap: anywhere; }
.material-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; }
.material-actions :deep(.el-button) { margin-left: 0; }
.material-actions :deep(.material-recognition-retry[aria-busy='true'])::after { inset-inline-start: 1px; }
.expense-material-file__recognition-error { margin: 0; overflow-wrap: anywhere; }
.expense-material-file--inline-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.expense-material-file--inline-actions :is(.material-preview, .expense-material-file__name) { flex: 1 1 5.5em; min-width: 0; }
.expense-material-file--inline-actions :is(.linked-proof-summary, .expense-material-file__action-reason, .expense-material-file__recognition-error, .material-state-recovery) { flex-basis: 100%; order: 1; }
.expense-material-file--inline-actions .material-actions { flex: none; margin-inline-start: auto; }
@media (max-width: 360px) {
  .expense-material-file--inline-actions :is(.material-preview, .expense-material-file__name) {
    flex-basis: 100%;
  }
}
</style>
