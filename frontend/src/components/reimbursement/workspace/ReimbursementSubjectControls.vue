<script setup lang="ts">
import { User } from '@element-plus/icons-vue'
import { computed } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ReimbursementOperationState, reimbursementWorkspaceAvailability } from '../reimbursementOperationPolicy'
import ReimbursementSwitchError from './ReimbursementSwitchError.vue'

const props = defineProps<{
  activity: Pick<ReimbursementOperationState['activity'], 'initializing' | 'switchingEmployee' | 'saving'>
  availability: ReturnType<typeof reimbursementWorkspaceAvailability>
  revoked: boolean
  failedUploadReason: string
  awaitingUpload: boolean
  error: string
}>()
const emit = defineEmits<{ choose: []; personal: []; dismiss: [] }>()
const auth = useAuthStore()
const drafts = useReimbursementDraftStore()
const switchReason = computed(() => props.availability.switchBlockReason || props.availability.switchRecheckReason)
const delegationMaterialStatus = computed(() => drafts.processingFiles ? '材料处理中'
  : props.failedUploadReason ? '材料待处理'
    : props.awaitingUpload || drafts.runningOcrFiles.length ? '材料处理中' : '')
const showReason = computed(() => {
  const { activity, availability, revoked } = props
  return !activity.initializing && !activity.switchingEmployee && !activity.saving && !delegationMaterialStatus.value
    && (availability.switchBlockReason || (!revoked && availability.switchRecheckReason))
})
const waiting = computed(() => showReason.value && props.availability.waitingForOperation)
</script>

<template>
  <div
    v-if="auth.session?.canDelegateReimbursements || auth.session?.operator"
    class="reimbursement-subject"
    aria-label="为谁报销"
    :data-waiting="waiting || undefined"
  >
    <div class="reimbursement-subject__panel">
      <div class="reimbursement-subject__identity">
        <el-icon
          class="reimbursement-subject__icon"
          aria-hidden="true"
        >
          <User />
        </el-icon>
        <strong data-testid="reimbursement-subject-name">{{ auth.session?.operator
          ? `正在为${auth.session.user.name}报销` : '为本人报销' }}</strong>
      </div>
      <div
        class="reimbursement-subject__actions"
        :title="waiting ? switchReason : undefined"
      >
        <el-button
          v-if="auth.session?.canDelegateReimbursements"
          type="primary"
          link
          :disabled="Boolean(switchReason) || revoked"
          :aria-busy="delegationMaterialStatus === '材料处理中'"
          :title="failedUploadReason || undefined"
          data-testid="select-reimbursement-employee"
          @click="emit('choose')"
        >
          {{ delegationMaterialStatus || (auth.session.operator ? '更换报销人' : '帮同事报销') }}
        </el-button>
        <el-button
          v-if="auth.session?.operator"
          link
          :disabled="Boolean(availability.switchBlockReason)"
          :aria-busy="activity.switchingEmployee"
          data-testid="return-to-personal-reimbursement"
          @click="emit('personal')"
        >
          返回本人报销
        </el-button>
      </div>
    </div>
    <small
      v-if="showReason"
      class="reimbursement-switch-note"
      role="status"
    >{{ switchReason }}</small>
    <ReimbursementSwitchError
      v-if="error"
      :mobile="false"
      :message="error"
      @dismiss="emit('dismiss')"
    />
  </div>
</template>

<style scoped>
.reimbursement-subject { position: relative; display: grid; flex: 1 1 auto; min-width: 0; justify-items: start; gap: 6px; }
.reimbursement-subject__panel {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
  max-width: 100%;
  padding: 6px 8px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 10px;
  background: var(--el-bg-color);
}
.reimbursement-subject__identity { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: var(--expense-font-size-body); }
.reimbursement-subject__identity strong { overflow-wrap: anywhere; }
.reimbursement-subject__icon {
  flex: none;
  width: 28px;
  height: 28px;
  border-radius: 7px;
  color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
}
.reimbursement-subject__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
.reimbursement-subject__actions > .el-button { margin: 0; }
.reimbursement-subject__actions > .el-button--primary.is-link { min-height: 32px; padding-inline: 15px; }
.reimbursement-subject[data-waiting] .reimbursement-subject__actions > .el-button:first-child { position: relative; }
.reimbursement-subject[data-waiting] .reimbursement-subject__actions > .el-button:first-child :deep(span) { opacity: 0; }
.reimbursement-subject[data-waiting] .reimbursement-subject__actions > .el-button:first-child::after {
  content: '请稍候';
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: var(--expense-supporting-text-color);
}
.reimbursement-switch-note { color: var(--el-text-color-secondary); margin: 0; }
.reimbursement-subject[data-waiting] .reimbursement-switch-note {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
</style>
