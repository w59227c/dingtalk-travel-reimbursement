<script setup lang="ts">
import { computed } from 'vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ExpenseItem } from '@/types/expenses'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import type { ExpenseMaterialFocus } from '@/utils/expenseReview'
import {
  describeBatchFile, filesForBatchProgress, isDuplicateUpload, materialUploadNeedsOcr, needsLocalUploadAction,
  showsUploadFailure, type BatchFile,
} from './materialUploadBatch'

const props = defineProps<{
  entries: readonly BatchFile[]
  linkedItems: ReadonlyMap<string, readonly ExpenseItem[]>
  active: boolean
  disabled: boolean
  mobile: boolean
  retryingKey?: string
  retryingRecognition: (file: ReimbursementDraftFile | undefined) => boolean
  visibleFileError: (error?: string) => string
}>()
const emit = defineEmits<{
  review: [target: ExpenseMaterialFocus, editExpense: boolean]
  retry: [file: BatchFile, event: MouseEvent]
  remove: [file: BatchFile, event: MouseEvent]
}>()
const drafts = useReimbursementDraftStore()
const expense = useExpenseStore()
const filesById = computed(() => new Map(drafts.files.map(file => [file.id, file])))
const rows = computed(() => props.entries.map(file => {
  const id = file.uploaded?.id
  const current = id ? filesById.value.get(id) : undefined
  const linked = id ? props.linkedItems.get(id) ?? [] : []
  const recognizingAgain = props.retryingRecognition(current)
  const retrying = recognizingAgain || props.retryingKey === file.key
  return { ...describeBatchFile(file, current, linked, expense.dismissedOcrFileIds, retrying), recognizingAgain }
}))
const visibleRows = computed(() => rows.value.filter(({ file }) =>
  !isDuplicateUpload(file) && (file.status !== 'rejected' || needsLocalUploadAction(file))))
const batchCompletedCount = computed(() => rows.value.filter(row => row.completed).length)
const batchPendingCount = computed(() => rows.value.filter(row => row.pending).length)
const batchBusy = computed(() => props.active || rows.value.some(row => row.file.status === 'recognizing' || row.recognizingAgain))
const batchSkippedCount = computed(() => props.entries.filter((file) => file.status === 'skipped').length)
const duplicateUploadCount = computed(() => props.entries.filter(isDuplicateUpload).length)
const batchRejectedCount = computed(() => props.entries.filter(file => file.status === 'rejected' && !file.error).length)
const batchTitle = computed(() => batchBusy.value ? '正在处理材料'
  : batchPendingCount.value ? '本批处理结果' : '本批材料已处理')
const batchProgressFiles = computed(() => filesForBatchProgress(props.entries, props.retryingKey))
const batchStages = computed(() => {
  const files = batchProgressFiles.value
  if (!files.length) return []
  const upload = { key: 'upload', label: '已上传', count: files.filter(file => file.uploaded).length, total: files.length }
  const recognitionFiles = files.filter(file => (file.status !== 'failed' || file.uploaded)
    && (file.includeInRecognitionProgress ?? materialUploadNeedsOcr(file)))
  return recognitionFiles.length ? [upload, {
    key: 'recognition', label: '已识别',
    count: recognitionFiles.filter(file => file.recognized).length, total: recognitionFiles.length,
  }] : [upload]
})
</script>

<template>
  <section
    class="batch-progress"
    :class="{ 'batch-progress--mobile': mobile }"
    data-testid="batch-progress"
    tabindex="-1"
  >
    <header
      class="expense-section-heading batch-progress-heading"
      :class="batchBusy ? 'batch-progress-heading--active'
        : batchPendingCount ? 'expense-section-heading--warning' : 'expense-section-heading--neutral'"
    >
      <strong
        class="batch-progress-title"
        role="status"
        aria-live="polite"
      >
        <i
          v-if="batchBusy"
          class="batch-progress-spinner"
          aria-hidden="true"
        />
        {{ batchTitle }}
      </strong>
      <span class="batch-progress-summary">
        <span
          v-if="!batchBusy"
          class="batch-progress-outcome"
          data-testid="batch-outcome"
          role="status"
        >
          <span class="batch-progress-outcome--full">
            {{ batchCompletedCount }} 份已完成<span
              v-if="batchPendingCount"
              class="batch-progress-outcome-attention"
            > · {{ batchPendingCount }} 份待处理</span>
          </span>
          <span class="batch-progress-outcome--short">
            完成 {{ batchCompletedCount }}<span
              v-if="batchPendingCount"
              class="batch-progress-outcome-attention"
            > · 待处理 {{ batchPendingCount }}</span>
          </span>
        </span>
        <span v-else>共 {{ batchProgressFiles.length }} 份</span>
      </span>
    </header>
    <div
      v-if="batchStages.length"
      class="batch-progress-stages"
      data-testid="batch-lane-counts"
    >
      <div
        v-for="stage in batchStages"
        :key="stage.key"
        class="batch-progress-stage"
        :data-stage="stage.key"
      >
        <div class="batch-progress-stage-label">
          <span>{{ stage.label }}</span>
          <strong v-if="batchBusy">{{ stage.count }}/{{ stage.total }}</strong>
          <strong v-else>{{ stage.count }} 份</strong>
        </div>
        <el-progress
          v-if="batchBusy"
          :percentage="Math.round(stage.count * 100 / stage.total)"
          :stroke-width="4"
          :show-text="false"
          :aria-label="stage.label"
          :aria-valuetext="`${stage.count}/${stage.total} 份`"
        />
      </div>
    </div>
    <p
      v-if="batchSkippedCount || batchRejectedCount"
      class="batch-progress-skipped"
      role="status"
    >
      <span v-if="duplicateUploadCount">已跳过 {{ duplicateUploadCount }} 份重复文件</span>
      <span v-if="batchSkippedCount > duplicateUploadCount">超出关联上限 {{ batchSkippedCount - duplicateUploadCount }} 份</span>
      <span v-if="batchRejectedCount">未上传 {{ batchRejectedCount }} 份</span>
    </p>
    <div
      v-for="{ file, status, type, target, editExpense } in visibleRows"
      :key="file.key"
      class="batch-progress-row"
      :class="{ 'batch-file--upload-failed': showsUploadFailure(file) }"
      data-testid="batch-file"
      tabindex="-1"
      role="group"
      :aria-label="`${file.name} · ${status}`"
    >
      <div class="batch-progress-line">
        <span
          class="batch-progress-name"
          :title="file.name"
        >{{ file.name }}</span>
        <div class="batch-progress-status">
          <el-tag
            size="small"
            effect="light"
            :type="type"
          >
            {{ status }}
          </el-tag>
          <el-button
            v-if="!active && target"
            type="primary"
            link
            data-batch-review
            @click="emit('review', target, editExpense)"
          >
            {{ editExpense ? '去补填' : '去处理' }}
          </el-button>
        </div>
      </div>
      <div
        v-if="retryingKey === file.key || (!file.uploaded && ['failed', 'rejected'].includes(file.status))"
        class="batch-progress-recovery"
      >
        <p
          v-if="visibleFileError(file.error)"
          class="field-error"
        >
          <RequestErrorMessage
            :message="visibleFileError(file.error)"
            omit-retry-hint
          />
        </p>
        <p v-else-if="retryingKey === file.key && file.uploaded">
          已上传，正在识别
        </p>
        <div class="batch-progress-actions batch-progress-actions--upload">
          <PendingActionButton
            v-if="file.status !== 'rejected'"
            type="primary"
            plain
            size="small"
            data-batch-retry
            :busy="retryingKey === file.key"
            :disabled="disabled"
            @click="emit('retry', file, $event)"
          >
            重试上传
          </PendingActionButton>
          <el-button
            type="danger"
            plain
            size="small"
            :disabled="disabled"
            @click="emit('remove', file, $event)"
          >
            移除
          </el-button>
        </div>
      </div>
    </div>
    <span
      class="visually-hidden"
      data-testid="batch-end"
      tabindex="-1"
    >本批文件列表结束</span>
  </section>
</template>

<style scoped>
.batch-progress { margin-top: 16px; }
.batch-progress .batch-progress-heading { margin: 0; column-gap: 6px; }
.batch-progress .batch-progress-heading--active { background: var(--el-color-primary-light-9); }
.batch-progress-heading--active .batch-progress-title { color: var(--expense-info-text-color); }
.batch-progress-title, .batch-progress-summary {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
}
.batch-progress-title { white-space: nowrap; }
.batch-progress-summary { font-variant-numeric: tabular-nums; }
.batch-progress-spinner {
  display: inline-block;
  flex: 0 0 12px;
  height: 12px;
  border: 1.5px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: batch-progress-spin 900ms linear infinite;
}
@keyframes batch-progress-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .batch-progress-spinner { animation: none; } }
.batch-progress-stages {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: center;
  column-gap: 14px;
  min-block-size: 44px;
  padding: 6px 12px 8px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  font-size: var(--expense-font-size-supporting);
  color: var(--expense-supporting-text-color);
}
.batch-progress-stage-label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
  line-height: 18px;
  margin-bottom: 4px;
}
.batch-progress-stage-label strong {
  color: var(--expense-emphasis-text-color);
  font-variant-numeric: tabular-nums;
}
.batch-progress-outcome { color: var(--expense-supporting-text-color); }
.batch-progress-outcome-attention { color: var(--expense-warning-text-color); }
.batch-progress-outcome--short { display: none; }
@container expense-card (width < 330px) {
  .batch-progress-outcome--full { display: none; }
  .batch-progress-outcome--short { display: inline; }
}
.batch-progress--mobile .batch-progress-stages { padding-inline-end: 15px; }
.batch-progress-skipped {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px 12px;
  margin: 0;
  padding: 6px 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
  text-align: end;
}
.batch-progress-row {
  min-width: 0;
  padding: 10px 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.batch-progress-row:focus-visible,
.batch-progress:focus-visible {
  outline: 2px solid var(--expense-action-color);
  outline-offset: -2px;
}
.batch-progress-line {
  display: grid;
  align-items: start;
  grid-template-columns: minmax(0, 1fr) minmax(64px, max-content);
  gap: 10px;
  font-size: var(--expense-font-size-body);
  line-height: 1.5;
}
.batch-progress-name { overflow-wrap: anywhere; }
.batch-progress-status {
  display: flex;
  flex-direction: row-reverse;
  align-items: center;
  gap: 4px 8px;
}
.batch-progress-status :deep(.el-tag__content) {
  min-inline-size: 4em;
  text-align: center;
}
.batch-progress-status :deep(.el-button) { margin: 0; }
.batch-progress--mobile .batch-progress-status :deep(.el-button) { min-height: 36px; }
@container expense-card (width < 330px) {
  .batch-progress-status { flex-direction: column; align-items: flex-end; }
}
.batch-progress-recovery {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 6px;
}
.batch-progress-recovery > p {
  flex: 1 1 200px;
  margin: 0;
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
  overflow-wrap: anywhere;
}
.batch-progress-actions { display: flex; gap: 8px; }
.batch-progress-actions :deep(.el-button) { margin: 0; }
.batch-progress-actions--upload :deep(.el-button) { inline-size: 72px; }
.batch-progress--mobile .batch-progress-title { font-size: var(--expense-font-size-body); }
.batch-progress--mobile .batch-progress-summary { gap: 6px; }
/* Align with the material card's 14px padding and 1px border. */
.batch-progress--mobile :is(.batch-progress-row, .batch-progress-skipped) { padding-inline-end: 15px; }
.batch-progress--mobile .batch-progress-actions :deep(.el-button) { min-height: 36px; }
</style>
