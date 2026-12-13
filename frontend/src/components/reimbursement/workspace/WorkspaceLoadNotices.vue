<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ReimbursementOperationState } from '../reimbursementOperationPolicy'

defineProps<{
  initializationError: string
  departmentError: string
  departmentInvalid: boolean
  manualDepartment: boolean
  canChooseApproval: boolean
  activity: Pick<ReimbursementOperationState['activity'], 'initializing' | 'bindingDepartment' | 'replacingTemplate'>
  actionError: string
  retry: 'confirm' | 'new' | 'replace' | undefined
  newDisabled: boolean
  canReplace: boolean
}>()
const emit = defineEmits<{
  approvals: []
  correct: []
  reload: []
  confirm: []
  start: []
  replace: []
}>()
const drafts = useReimbursementDraftStore()
</script>

<template>
  <ActionableAlert
    v-if="initializationError || departmentError || departmentInvalid"
    :message="initializationError || departmentError || (manualDepartment ? '原办理部门已变更，可通过更换部门更新本笔报销，当前内容和材料会保留' : '原办理部门已变更，可按出差审批更新部门，当前内容和材料会保留')"
    :type="initializationError || departmentError ? 'error' : 'warning'"
    class="workspace-alert"
  >
    <template #actions>
      <el-button
        v-if="canChooseApproval"
        link
        type="primary"
        @click="emit('approvals')"
      >
        选择出差审批
      </el-button>
      <el-button
        v-if="departmentInvalid && !manualDepartment && drafts.currentDraft?.relatedApprovals.length"
        link
        type="primary"
        :loading="activity.bindingDepartment"
        @click="emit('correct')"
      >
        按出差审批重新确认部门
      </el-button>
      <el-button
        v-if="initializationError"
        link
        type="primary"
        @click="emit('reload')"
      >
        重新加载
      </el-button>
    </template>
  </ActionableAlert>
  <ActionableAlert
    v-if="actionError"
    data-attention-target="workspace"
    :message="actionError"
    class="workspace-alert"
  >
    <template
      v-if="retry"
      #actions
    >
      <PendingActionButton
        v-if="retry === 'confirm'"
        link
        type="primary"
        :busy="activity.initializing"
        @click="emit('confirm')"
      >
        核对当前报销
      </PendingActionButton>
      <PendingActionButton
        v-else-if="retry === 'new'"
        link
        type="primary"
        :busy="activity.initializing"
        :disabled="newDisabled"
        @click="emit('start')"
      >
        重试新开
      </PendingActionButton>
      <PendingActionButton
        v-else-if="retry === 'replace'"
        link
        type="primary"
        :busy="activity.replacingTemplate"
        :disabled="!canReplace || activity.replacingTemplate || drafts.busy"
        @click="emit('replace')"
      >
        按新表单重新填写
      </PendingActionButton>
    </template>
  </ActionableAlert>
  <ActionableAlert
    v-if="!drafts.currentDraft && !initializationError"
    message="当前报销记录已不可用"
    type="warning"
    omit-retry-hint
    class="workspace-alert"
  >
    <template #actions>
      <el-button
        type="primary"
        link
        @click="emit('reload')"
      >
        重新加载报销
      </el-button>
    </template>
  </ActionableAlert>
</template>
