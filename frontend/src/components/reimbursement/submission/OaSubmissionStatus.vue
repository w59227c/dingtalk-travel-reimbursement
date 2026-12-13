<script setup lang="ts">
import { InfoFilled } from '@element-plus/icons-vue'
import { computed } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import CopyableReference from '@/components/CopyableReference.vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { REIMBURSEMENT_SUBMISSION_PROGRESS_LABELS, useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import OaSubmissionSteps from './OaSubmissionSteps.vue'

const props = defineProps<{
  mobile: boolean
  canStartNew: boolean
  pendingApproval: boolean
  refreshing: boolean
  expired: boolean
  canRecover: boolean
  recoveryDisabled: boolean
  recovering: boolean
}>()
const emit = defineEmits<{ recover: []; refresh: [] }>()
const drafts = useReimbursementDraftStore()
const submission = useReimbursementSubmissionStore()

const compactSubmissionNotice = computed(() => {
  if (!drafts.currentDraft || submission.activeDraftId !== drafts.currentDraft.id) return null

  const record = submission.submission
  if (record?.status === 'FAILED_FINAL') {
    return {
      kind: 'final', title: submission.progressLabel, detail: record.error?.message,
      requestId: record.error?.requestId, recoveryAvailability: record.recoveryAvailability,
    } as const
  }

  if (!record && submission.requestAction === 'discover' && submission.requestError) {
    return { kind: 'lookup', title: submission.requestError } as const
  }

  if (!record && submission.requestAction === 'retry' && submission.requestError) {
    return { kind: 'post', title: submission.requestError } as const
  }

  if (record?.status === 'FAILED_RETRYABLE') {
    const detail = record.error?.message.replace(/[，。]系统将自动重试[。]?$/u, '')
    return { kind: 'retryable', title: submission.progressLabel, detail, requestId: record.error?.requestId } as const
  }

  if (record?.status === 'MANUAL_REVIEW') {
    const detail = record.error?.message
    const repeatsGuidance = /^暂时无法确认钉钉审批是否已创建(?:，请联系管理员核对)?[。]?$/u.test(detail ?? '')
    return {
      kind: 'manual',
      title: REIMBURSEMENT_SUBMISSION_PROGRESS_LABELS.MANUAL_REVIEW,
      detail: repeatsGuidance ? undefined : detail,
      submissionId: record.submissionId,
      requestId: record.error?.requestId,
      hasInstance: Boolean(record.processInstanceId),
    } as const
  }

  return null
})

async function retrySameSubmission(): Promise<void> {
  const draft = drafts.currentDraft
  if (!draft) return
  try { await submission.submit(draft.id, draft.revision) } catch { /* Render the status error. */ }
}
async function retrySubmissionRecovery(): Promise<void> {
  const draft = drafts.currentDraft
  if (!draft) return
  try {
    await submission.restore(draft.id, {
      discoverByDraft: true,
      expectedRevision: draft.revision,
    })
  } catch { /* Render the recovery error in the submission card. */ }
}
</script>

<template>
  <ActionableAlert
    v-if="compactSubmissionNotice"
    :message="compactSubmissionNotice.title"
    :omit-retry-hint="compactSubmissionNotice.kind === 'lookup' || compactSubmissionNotice.kind === 'post'"
    :type="['lookup', 'post', 'final'].includes(compactSubmissionNotice.kind) ? 'error' : 'warning'"
    class="submission-status oa-submission-notice"
    data-testid="submission-status"
    data-attention-target="submission"
  >
    <template v-if="compactSubmissionNotice.kind === 'manual'">
      <span
        v-if="compactSubmissionNotice.detail"
        class="oa-submission-notice-detail"
      >{{ compactSubmissionNotice.detail }}</span>
      <span
        v-if="!compactSubmissionNotice.hasInstance"
        class="oa-submission-notice-detail"
      >
        可到钉钉 OA 的「我发起的」查看。同一笔费用请等原提交核对完成后再处理。
      </span>
      <span
        v-if="canStartNew"
        class="oa-submission-notice-detail"
      >
        报销其他费用可点右上角「新开一笔」。
      </span>
      <span class="oa-submission-references">
        <CopyableReference
          label="提交编号"
          :value="compactSubmissionNotice.submissionId"
        />
        <RequestErrorMessage
          v-if="compactSubmissionNotice.requestId"
          :request-id="compactSubmissionNotice.requestId"
        />
      </span>
    </template>
    <template v-else>
      <template v-if="compactSubmissionNotice.kind === 'retryable' || compactSubmissionNotice.kind === 'final'">
        <RequestErrorMessage
          v-if="compactSubmissionNotice.kind === 'final' && (compactSubmissionNotice.detail || compactSubmissionNotice.requestId)"
          class="oa-submission-notice-detail"
          :message="compactSubmissionNotice.detail"
          :request-id="compactSubmissionNotice.requestId"
        />
        <span
          v-else-if="compactSubmissionNotice.detail"
          class="oa-submission-notice-detail"
        >
          {{ compactSubmissionNotice.detail }}
        </span>
        <span
          v-if="compactSubmissionNotice.kind === 'final' && compactSubmissionNotice.recoveryAvailability === 'expired' && !expired"
          class="oa-submission-notice-detail"
        >保留的材料已过期，请从右上角新开一笔并重新上传。</span>
        <span
          v-if="submission.submission?.businessId"
          class="oa-submission-notice-detail"
        >
          <span class="reference-number">审批编号：{{ submission.submission.businessId }}</span>
        </span>
        <span
          v-if="pendingApproval"
          class="oa-submission-notice-detail"
        >
          已选出差审批。打开报销表单后可继续处理该审批。
        </span>
      </template>
    </template>
    <RequestErrorMessage
      v-if="compactSubmissionNotice.kind === 'retryable' && compactSubmissionNotice.requestId"
      :request-id="compactSubmissionNotice.requestId"
    />
    <RequestErrorMessage
      v-if="!['lookup', 'post'].includes(compactSubmissionNotice.kind) && submission.requestError"
      class="oa-submission-notice-detail"
      :message="submission.requestError"
    />
    <template #actions>
      <el-button
        v-if="compactSubmissionNotice.kind === 'manual' && compactSubmissionNotice.hasInstance"
        type="primary"
        link
        :loading="submission.submitting"
        :disabled="refreshing"
        @click="submission.recheck()"
      >
        重新核对（不会重复提交）
      </el-button>
      <el-button
        v-if="compactSubmissionNotice.kind === 'lookup'"
        type="primary"
        link
        :loading="submission.polling"
        @click="retrySubmissionRecovery"
      >
        重新查找提交记录
      </el-button>
      <el-button
        v-else-if="compactSubmissionNotice.kind === 'post'"
        type="primary"
        link
        :loading="submission.submitting || submission.polling"
        :disabled="submission.oaSubmissionEnabled !== true"
        @click="retrySameSubmission"
      >
        重试本次提交
      </el-button>
      <el-button
        v-else-if="compactSubmissionNotice.kind === 'retryable'"
        type="primary"
        link
        :loading="refreshing"
        :disabled="submission.submitting"
        @click="emit('refresh')"
      >
        刷新提交进度
      </el-button>
      <el-button
        v-else-if="compactSubmissionNotice.kind === 'final' && compactSubmissionNotice.recoveryAvailability === 'available'
          && canRecover"
        type="primary"
        link
        :disabled="recoveryDisabled"
        :loading="recovering"
        @click="emit('recover')"
      >
        保留内容重新处理
      </el-button>
    </template>
  </ActionableAlert>
  <section
    v-else-if="submission.activeDraftId === drafts.currentDraft?.id && (submission.progressLabel || submission.errorMessage)"
    class="submission-status submission-feedback-panel"
    :class="{ 'submission-feedback-panel--mobile': props.mobile }"
    aria-labelledby="submission-feedback-title"
    aria-live="polite"
    data-testid="submission-status"
    data-attention-target="submission"
  >
    <OaSubmissionSteps
      v-if="submission.status"
      :status="submission.status"
      :mobile="props.mobile"
    />
    <header class="submission-feedback-heading">
      <el-icon
        class="submission-feedback-icon"
        aria-hidden="true"
      >
        <InfoFilled />
      </el-icon>
      <div>
        <h2 id="submission-feedback-title">
          {{ submission.progressLabel || '提交需要处理' }}
        </h2>
        <RequestErrorMessage
          v-if="submission.errorMessage && !submission.requestError"
          :message="submission.errorMessage"
        />
      </div>
    </header>

    <ActionableAlert
      v-if="submission.requestError && submission.submission"
      :message="submission.requestError"
      omit-retry-hint
    >
      <template #actions>
        <el-button
          type="primary"
          link
          :loading="refreshing"
          @click="emit('refresh')"
        >
          刷新提交进度
        </el-button>
      </template>
    </ActionableAlert>
    <p v-if="submission.submission?.businessId">
      <span class="reference-number">审批编号：{{ submission.submission.businessId }}</span>
    </p>
    <p v-if="pendingApproval">
      已选出差审批。打开报销表单后可继续处理该审批。
    </p>
    <div class="submission-status-actions submission-feedback-actions">
      <el-button
        v-if="submission.submission && !submission.terminal && !submission.requestError"
        type="primary"
        :loading="refreshing"
        :disabled="submission.submitting"
        @click="emit('refresh')"
      >
        刷新提交进度
      </el-button>
      <el-button
        v-if="submission.requestError && !submission.submission && submission.requestAction"
        type="primary"
        :loading="submission.submitting || submission.polling"
        :disabled="submission.requestAction === 'retry' && submission.oaSubmissionEnabled !== true"
        @click="submission.requestAction === 'retry' ? retrySameSubmission() : retrySubmissionRecovery()"
      >
        {{ submission.requestAction === 'retry' ? '重试本次提交' : '重新查找提交记录' }}
      </el-button>
    </div>
  </section>
  <ActionableAlert
    v-else-if="drafts.currentDraft?.status === 'LOCKED'"
    :message="submission.polling ? '正在查找提交记录' : '这笔报销已锁定，暂未读取到提交记录'"
    :type="submission.polling ? 'primary' : 'warning'"
    omit-retry-hint
    class="workspace-alert"
  >
    <template #actions>
      <el-button
        type="primary"
        link
        :loading="submission.polling"
        @click="retrySubmissionRecovery"
      >
        重新查找提交记录
      </el-button>
    </template>
  </ActionableAlert>
</template>

<style scoped>
.oa-submission-notice {
  --expense-alert-title-font-size: var(--expense-font-size-emphasis);
}
.oa-submission-notice-detail {
  display: block;
  margin-top: 4px;
  color: var(--el-text-color-regular);
  font-size: var(--expense-font-size-supporting);
  line-height: 1.5;
}
.oa-submission-references {
  display: grid;
  gap: 2px;
  margin-top: 6px;
}
.oa-submission-references :deep(.request-reference) { margin-top: 0; }
.oa-submission-references :deep(.request-reference > .el-button) { height: 24px; }
.submission-feedback-panel {
  padding: clamp(16px, 3vw, 24px);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 12px;
  background: var(--el-bg-color);
}
.submission-feedback-heading { display: flex; align-items: flex-start; gap: 12px; }
.submission-feedback-heading > div { min-width: 0; }
.submission-feedback-icon {
  flex: none;
  width: 36px;
  height: 36px;
  border-radius: 9px;
  color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
  font-size: 20px;
}
.submission-feedback-heading h2 { margin: 0; font-size: 18px; line-height: 1.4; }
.submission-feedback-heading p { margin: 6px 0 0; color: var(--el-text-color-regular); font-size: var(--expense-font-size-body); line-height: 1.65; overflow-wrap: anywhere; text-wrap: pretty; }
.submission-feedback-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 18px;
  padding-top: 16px;
  border-top: 1px solid var(--el-border-color-lighter);
}
.submission-feedback-actions .el-button { min-height: 36px; margin: 0; }
.submission-feedback-panel--mobile { padding: var(--workspace-card-padding); }
.submission-feedback-panel--mobile .submission-feedback-heading h2 { font-size: 17px; }
.submission-feedback-panel--mobile .submission-feedback-actions { gap: 8px; margin-top: 16px; padding-top: 14px; }
.submission-feedback-panel--mobile .submission-feedback-actions .el-button { flex: 1; min-width: 0; min-height: 44px; padding: 10px 12px; white-space: normal; height: auto; }
.submission-feedback-panel--mobile .submission-feedback-actions .el-button--primary { flex: 1.9; }
</style>
