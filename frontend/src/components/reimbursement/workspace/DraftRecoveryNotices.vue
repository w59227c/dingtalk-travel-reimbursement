<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import type { ReimbursementOperationState } from '../reimbursementOperationPolicy'

defineProps<{
  draft: ReimbursementOperationState['draft']
  verification: ReimbursementOperationState['verification']
  activity: Pick<ReimbursementOperationState['activity'], 'recovering' | 'busy' | 'saving' | 'confirmingReload' | 'replacingTemplate'>
  history: boolean
  recoveryPending: boolean
  canRestart: boolean
  canReplace: boolean
  readonly: boolean
  saveFailed: boolean
  saveError: string
}>()
const emit = defineEmits<{
  current: []
  recover: []
  restart: []
  replace: []
  reload: []
  save: []
}>()
</script>

<template>
  <el-alert
    v-if="draft?.unavailable"
    title="当前报销记录已不可用"
    description="本页内容仅供核对，请从右上角新开一笔，重新填写并上传材料。"
    type="warning"
    :closable="false"
    class="workspace-alert"
    data-attention-target="workspace"
  />
  <ActionableAlert
    v-if="draft?.retired && !history"
    message="已新开另一笔报销"
    type="warning"
    omit-retry-hint
    class="workspace-alert"
    data-attention-target="workspace"
  >
    <template #actions>
      <el-button
        type="primary"
        link
        :disabled="activity.busy || activity.saving || activity.confirmingReload"
        @click="emit('current')"
      >
        打开当前报销
      </el-button>
    </template>
  </ActionableAlert>
  <ActionableAlert
    v-if="recoveryPending"
    message="报销内容已保留，材料尚在恢复"
    :type="activity.recovering ? 'primary' : 'warning'"
    omit-retry-hint
    class="workspace-alert"
  >
    <span class="save-recovery-detail">材料恢复后即可编辑。</span>
    <template #actions>
      <el-button
        type="primary"
        link
        :loading="activity.recovering"
        :disabled="verification.workspaceUncertain || activity.busy"
        @click="emit('recover')"
      >
        继续恢复材料
      </el-button>
    </template>
  </ActionableAlert>
  <el-alert
    v-if="draft?.expired && !draft?.trackedSubmission"
    title="本次填写内容已过期"
    description="可以开始新的报销，请重新填写并上传材料。"
    type="warning"
    :closable="false"
    class="workspace-alert"
  >
    <el-button
      type="primary"
      :disabled="!canRestart || activity.busy"
      @click="emit('restart')"
    >
      重新填写
    </el-button>
  </el-alert>
  <ActionableAlert
    v-if="canReplace"
    message=""
    type="warning"
    class="template-recovery-panel"
    data-testid="template-recovery-panel"
  >
    <strong>OA 表单已更新</strong>
    <span class="template-recovery-detail">此单已无法保存或提交。改用新表单后，需重新关联审批并上传材料。</span>
    <template #actions>
      <el-button
        type="primary"
        :loading="activity.replacingTemplate"
        :disabled="activity.busy"
        @click="emit('replace')"
      >
        按新表单重新填写
      </el-button>
    </template>
  </ActionableAlert>
  <ActionableAlert
    v-if="verification.delegationRevoked || ((saveFailed || verification.reloadRequired) && !draft?.retired)"
    :message="verification.delegationRevoked ? '代报权限已失效，请返回本人报销'
      : verification.reloadRequired ? '报销内容已更新，请核对最新报销内容' : '保存失败，内容仍保留在本页'"
    :type="!verification.delegationRevoked && verification.reloadRequired ? 'warning' : 'error'"
    class="workspace-alert"
    data-testid="autosave-error"
    data-attention-target="save"
  >
    <RequestErrorMessage
      v-if="saveError"
      class="save-error-detail"
      :message="saveError"
      :omit-retry-hint="!readonly && !verification.delegationRevoked && !verification.reloadRequired"
    />
    <template #actions>
      <el-button
        v-if="!verification.delegationRevoked && (verification.reloadRequired || (saveFailed && readonly && !draft?.trackedSubmission))"
        link
        type="primary"
        :disabled="activity.busy || activity.saving"
        data-testid="review-new-draft-action"
        @click="emit('reload')"
      >
        核对最新报销内容
      </el-button>
      <el-button
        v-else-if="!readonly"
        link
        type="primary"
        :disabled="activity.busy || activity.saving"
        @click="emit('save')"
      >
        重试保存
      </el-button>
    </template>
  </ActionableAlert>
</template>

<style scoped>
.save-recovery-detail { margin: 4px 0; }
.save-error-detail { display: block; margin-top: 4px; font-size: var(--el-alert-description-font-size, var(--expense-font-size-body)); }
.el-alert--warning .save-error-detail { color: var(--expense-warning-text-color); }
.template-recovery-detail { display: block; margin-top: 4px; color: var(--el-text-color-regular); font-size: var(--expense-font-size-supporting); line-height: 1.6; }
</style>
