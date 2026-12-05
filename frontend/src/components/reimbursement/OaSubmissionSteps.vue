<script setup lang="ts">
import { computed } from 'vue'
import type { ReimbursementSubmissionStatus } from '@/types/reimbursements'

const props = defineProps<{ status: ReimbursementSubmissionStatus; mobile: boolean }>()
const steps = [
  { title: '校验资料', short: '校验' },
  { title: '生成报销单', short: '生成' },
  { title: '上传附件', short: '附件' },
  { title: '发起审批', short: '发起' },
  { title: '核对结果', short: '核对' },
]
const activeSteps: Partial<Record<ReimbursementSubmissionStatus, number>> = {
  QUEUED: 0, VALIDATING: 0, GENERATING_EXCEL: 1, UPLOADING: 2,
  OA_CREATING: 3, RECONCILING: 3, VERIFYING: 4, SUBMITTED: 5,
}
const active = computed(() => activeSteps[props.status] ?? -1)
</script>

<template>
  <el-steps
    v-if="active >= 0"
    class="oa-submission-steps"
    :class="{ 'oa-submission-steps--mobile': mobile }"
    :active="active"
    :align-center="mobile"
    finish-status="success"
    role="list"
    aria-label="OA 提交步骤"
  >
    <el-step
      v-for="(step, index) in steps"
      :key="step.title"
      :title="mobile ? step.short : step.title"
      role="listitem"
      :aria-label="step.title"
      :aria-current="active === index ? 'step' : undefined"
    />
  </el-steps>
</template>

<style scoped>
.oa-submission-steps { margin: 14px 0; width: 100%; }
.oa-submission-steps :deep(.el-step__title) { font-size: var(--expense-font-size-supporting); line-height: 1.5; }
.oa-submission-steps :deep(.el-step__title.is-wait) { color: var(--expense-supporting-text-color); }
.oa-submission-steps :deep(.el-step__title.is-process) { color: var(--expense-info-text-color); }
.oa-submission-steps :deep(.el-step__head.is-wait .el-step__icon-inner) { color: var(--expense-supporting-text-color); }
.oa-submission-steps :deep(.el-step__head.is-process .el-step__icon) {
  border-color: var(--expense-action-color);
  background: var(--el-color-primary-light-9);
  color: var(--expense-info-text-color);
}
.oa-submission-steps--mobile :deep(.el-step__title) { font-size: var(--expense-font-size-meta); }
.oa-submission-steps--mobile :deep(.el-step__icon) { width: 21px; height: 21px; font-size: var(--expense-font-size-meta); }
.oa-submission-steps--mobile :deep(.el-step__line) { top: 10px; }
</style>
