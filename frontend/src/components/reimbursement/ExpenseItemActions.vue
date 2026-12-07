<script setup lang="ts">
import PendingActionButton from '@/components/PendingActionButton.vue'

const props = defineProps<{
  cardLayout?: boolean
  readonly: boolean
  batchActive: boolean
  disabledReason: string
  recognition: { hasSource: boolean; retryable: boolean; retrying: boolean }
}>()

defineEmits<{ edit: []; delete: []; retry: [event: MouseEvent] }>()
</script>

<template>
  <component
    :is="props.cardLayout ? 'footer' : 'div'"
    :class="props.cardLayout ? 'mobile-actions expense-item-card__actions' : 'expense-desktop-actions'"
  >
    <el-button
      type="primary"
      plain
      size="small"
      :disabled="props.readonly || props.batchActive"
      data-testid="edit-expense-item"
      @click="$emit('edit')"
    >
      编辑
    </el-button>
    <el-button
      type="danger"
      plain
      size="small"
      :disabled="props.readonly || props.batchActive || (props.recognition.hasSource && Boolean(props.disabledReason))"
      :title="props.recognition.hasSource ? props.disabledReason : ''"
      @click="$emit('delete')"
    >
      删除
    </el-button>
    <PendingActionButton
      v-if="props.recognition.retryable || props.recognition.retrying"
      class="recognition-retry-button"
      type="primary"
      plain
      size="small"
      :busy="props.recognition.retrying"
      :disabled="props.readonly || Boolean(props.disabledReason)"
      :title="props.disabledReason"
      @click="$emit('retry', $event)"
    >
      重试识别
    </PendingActionButton>
  </component>
</template>

<style scoped>
.expense-mobile-list .mobile-actions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--el-fill-color);
}
.expense-mobile-list .mobile-actions :deep(.el-button) {
  width: 100%;
  min-height: 38px;
  margin-left: 0;
  padding-inline: 6px;
}
.expense-desktop-actions {
  display: grid;
  grid-template-columns: repeat(2, var(--expense-desktop-action-width));
  justify-content: end;
  gap: 4px var(--expense-desktop-action-gap);
}
:is(.expense-desktop-actions, .expense-item-card__actions) > :deep(.el-button) {
  width: 100%;
  margin: 0;
  min-width: 0;
  padding-inline: 4px;
}
.reimbursement-card--mobile .expense-item-card__actions {
  grid-template-columns: repeat(2, var(--expense-mobile-card-action-width));
  justify-content: end;
}
.reimbursement-card--mobile .expense-item-card__actions > :deep(.el-button) {
  min-height: var(--expense-mobile-card-action-height);
  padding-inline: 12px;
  font-size: var(--expense-font-size-body);
}
:is(.expense-desktop-actions, .expense-item-card__actions) > .recognition-retry-button {
  grid-column: 1 / -1;
  position: relative;
}
:is(.expense-desktop-actions, .expense-item-card__actions) > .recognition-retry-button[aria-busy='true']::after {
  inset-inline-start: calc(50% - 3.45em);
}
</style>
