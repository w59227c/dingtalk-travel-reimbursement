<script setup lang="ts">
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'

withDefaults(defineProps<{
  name: string
  message?: string
  disabled?: boolean
  retrying?: boolean
  showStatus?: boolean
}>(), { message: '', disabled: false, showStatus: true })
defineEmits<{ retry: [event: MouseEvent]; remove: [event: MouseEvent] }>()
</script>

<template>
  <div
    class="batch-file--upload-failed"
    tabindex="-1"
    role="group"
    :aria-label="name"
  >
    <div class="batch-file-info">
      <span
        class="batch-file-name"
        :title="name"
      >{{ name }}</span>
      <el-tag
        v-if="showStatus"
        size="small"
        :type="retrying ? 'primary' : 'danger'"
      >
        {{ retrying ? '重试中' : '上传失败' }}
      </el-tag>
    </div>
    <p
      v-if="message"
      class="field-error"
    >
      <RequestErrorMessage
        :message="message"
        omit-retry-hint
      />
    </p>
    <div class="batch-file-actions">
      <PendingActionButton
        class="upload-failure-action"
        type="primary"
        size="small"
        plain
        :busy="Boolean(retrying)"
        :disabled="disabled"
        @click="$emit('retry', $event)"
      >
        重试上传
      </PendingActionButton>
      <el-button
        class="upload-failure-action"
        type="danger"
        size="small"
        plain
        :disabled="disabled"
        @click="$emit('remove', $event)"
      >
        移除
      </el-button>
    </div>
  </div>
</template>

<style scoped>
.batch-file--upload-failed {
  container: upload-failure / inline-size;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 2px 12px;
  width: 100%;
  min-width: 0;
}
.batch-file-info {
  grid-area: 1 / 1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
}
.batch-file-name {
  display: -webkit-box;
  min-width: 0;
  overflow: hidden;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.field-error {
  grid-area: 2 / 1;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.field-error :deep(.request-reference) { margin-block-start: 0; }
.batch-file-actions {
  grid-area: 1 / 2;
  justify-self: end;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}
.field-error + .batch-file-actions { grid-row-end: span 2; }
.batch-file-actions :deep(.el-button) { margin: 0; min-height: 32px; }
@container upload-failure (width < 360px) {
  :is(.batch-file-info, .field-error, .batch-file-actions) { grid-column: 1 / -1; }
  .batch-file-actions,
  .field-error + .batch-file-actions { grid-row: 3; }
  .field-error + .batch-file-actions { margin-block-start: 2px; }
  .batch-file-actions :deep(.el-button) { min-height: 36px; }
}
</style>
