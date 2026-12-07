<script setup lang="ts">
import RequestErrorMessage from './RequestErrorMessage.vue'

withDefaults(defineProps<{
  message: string
  messageId?: string
  type?: 'error' | 'warning' | 'info' | 'primary'
  omitRetryHint?: boolean
  compact?: boolean
}>(), { messageId: undefined, type: 'error' })
</script>

<template>
  <el-alert
    :title="message"
    :type="type"
    show-icon
    :closable="false"
    class="actionable-alert"
    :class="{ 'actionable-alert--compact': compact }"
  >
    <template #title>
      <slot name="context" />
      <RequestErrorMessage
        :id="messageId"
        :message="message"
        :omit-retry-hint="omitRetryHint"
      />
      <slot />
    </template>
    <template
      v-if="$slots.actions"
      #default
    >
      <slot name="actions" />
    </template>
  </el-alert>
</template>

<style scoped>
.actionable-alert {
  --el-alert-title-font-size: var(--expense-alert-title-font-size, var(--expense-font-size-body));
  --el-alert-title-with-description-font-size: var(--el-alert-title-font-size);
}
.actionable-alert:has(> .el-alert__content) {
  --el-alert-icon-large-size: var(--el-alert-icon-size);
  container: actionable-alert / inline-size;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) fit-content(50%);
  align-items: center;
  row-gap: 4px;
}
.actionable-alert :deep(.el-alert__content) { display: contents; }
.actionable-alert :deep(.el-alert__icon) {
  grid-area: 1 / 1;
  margin-inline: 0 8px;
}
.actionable-alert :deep(.el-alert__title) { grid-area: 1 / 2; min-width: 0; overflow-wrap: anywhere; }
.actionable-alert :deep(.el-alert__description) {
  grid-area: 1 / 3;
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 4px 8px;
  margin: 0;
}
.actionable-alert :deep(.el-alert__description:empty) { display: none; }
.actionable-alert :deep(.el-alert__description > .el-button + .el-button) { margin-inline-start: 0; }
.actionable-alert :deep(.request-reference) { margin-block-start: 0; }
@container actionable-alert (width >= 360px) {
  .actionable-alert :deep(.el-alert__description) { margin-inline-start: 12px; }
  .actionable-alert :deep(.request-reference > .el-button) { height: 28px; }
}
@container actionable-alert (width < 360px) {
  .actionable-alert :deep(.el-alert__title) { grid-column: 2 / -1; }
  .actionable-alert :deep(.el-alert__description) { grid-area: 2 / 2 / auto / -1; }
  .actionable-alert :deep(.el-alert__description .el-button) { min-height: 36px; }
}
.actionable-alert.actionable-alert--compact:has(> .el-alert__content) {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
}
.actionable-alert--compact :deep(.el-alert__icon) { flex: none; margin: 0; }
.actionable-alert--compact :deep(.el-alert__title) {
  max-inline-size: calc(100% - var(--el-alert-icon-size) - 8px);
}
.actionable-alert--compact :deep(.el-alert__description) {
  flex: none;
  max-inline-size: 100%;
  margin-inline-start: auto;
}
</style>
