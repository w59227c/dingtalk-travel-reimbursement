<script setup lang="ts" generic="Entry extends { key: string; name: string; status: string; uploaded?: unknown; error?: string; skippedForLimit?: boolean }">
import { computed } from 'vue'
import UploadFailureRow from './UploadFailureRow.vue'

const props = defineProps<{
  label: string
  entries: readonly Entry[]
  disabled?: boolean
  failureTestId?: string
}>()
defineEmits<{ retry: [entry: Entry, event: MouseEvent]; remove: [entry: Entry, event: MouseEvent] }>()

const uploaded = computed(() => props.entries.filter(entry => entry.uploaded).length)
const uploading = computed(() => props.entries.filter(entry => entry.status === 'queued' || entry.status === 'uploading').length)
const duplicates = computed(() => props.entries.filter(entry => entry.status === 'skipped' && !entry.skippedForLimit).length)
const overLimit = computed(() => props.entries.filter(entry => entry.skippedForLimit).length)
const failures = computed(() => props.entries.filter(entry => !entry.uploaded
  && (entry.status === 'failed' || (entry.status === 'uploading' && entry.error))))
</script>

<template>
  <section
    v-if="uploaded || uploading || failures.length || duplicates || overLimit"
    class="expense-upload-batch"
    :aria-label="label"
  >
    <p
      class="expense-upload-batch__summary"
      role="status"
    >
      已上传 {{ uploaded }} 份<template v-if="failures.length">
        ，{{ failures.length }} 份待处理
      </template><template v-if="uploading">
        ，{{ uploading }} 份上传中
      </template><template v-if="duplicates">
        ，已跳过 {{ duplicates }} 份重复文件
      </template><template v-if="overLimit">
        ，超出关联上限 {{ overLimit }} 份
      </template>
    </p>
    <UploadFailureRow
      v-for="entry in failures"
      :key="entry.key"
      class="expense-upload-batch__file"
      :data-testid="failureTestId"
      :name="entry.name"
      :message="entry.error"
      :disabled="disabled"
      :retrying="entry.status === 'uploading'"
      :show-status="false"
      @retry="$emit('retry', entry, $event)"
      @remove="$emit('remove', entry, $event)"
    />
  </section>
</template>

<style scoped>
.expense-upload-batch {
  width: 100%;
  min-width: 0;
  margin: 6px 0 8px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  background: var(--el-bg-color);
}
.expense-upload-batch__summary { margin: 0; padding: 8px 12px; color: var(--el-text-color-regular); font-size: var(--expense-font-size-supporting); font-weight: 600; line-height: 1.5; }
.expense-upload-batch__file { padding: 8px 12px; border-top: 1px solid var(--el-border-color-lighter); }
.expense-upload-batch__file :deep(.batch-file-name) { display: block; color: var(--el-text-color-primary); font-weight: 600; line-height: 1.5; }
</style>
