<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { useAuthStore } from '@/stores/auth'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'

defineProps<{
  unavailable: boolean
  needsAdmin: boolean
  accountingChanged: boolean
  needsReconfirmation: boolean
  saving: boolean
  verifying: boolean
}>()
const emit = defineEmits<{ settings: []; refresh: []; recover: []; reconfirm: [] }>()
const auth = useAuthStore()
const drafts = useReimbursementDraftStore()
</script>

<template>
  <ActionableAlert
    v-if="unavailable"
    data-attention-target="options"
    :message="needsAdmin ? (auth.isAdmin ? '请前往系统设置确认 OA 表单' : '请联系管理员确认 OA 表单') : '暂时无法读取报销表单'"
    :type="needsAdmin ? 'warning' : 'error'"
    class="workspace-alert"
  >
    <RequestErrorMessage
      class="save-error-detail"
      :message="drafts.reimbursementOptionsError"
      omit-retry-hint
    />
    <template #actions>
      <el-button
        v-if="needsAdmin && auth.isAdmin"
        type="primary"
        @click="emit('settings')"
      >
        前往系统设置确认表单
      </el-button>
      <PendingActionButton
        :type="needsAdmin && auth.isAdmin ? 'default' : 'primary'"
        :busy="drafts.loadingReimbursementOptions"
        @click="emit('refresh')"
      >
        {{ needsAdmin ? '重新检查表单' : '刷新表单与审批' }}
      </PendingActionButton>
    </template>
  </ActionableAlert>
  <ActionableAlert
    v-if="accountingChanged || needsReconfirmation"
    :message="accountingChanged ? '所属公司或预算选项已变化，请刷新并重新关联出差审批。' : '此报销需重新核验关联审批的所属公司和预算代码。'"
    type="warning"
    omit-retry-hint
    class="workspace-alert"
    data-testid="accounting-options-recovery"
  >
    <template #actions>
      <el-button
        v-if="accountingChanged"
        type="primary"
        link
        :disabled="drafts.busy || saving"
        @click="emit('recover')"
      >
        刷新表单与审批
      </el-button>
      <el-button
        v-else
        type="primary"
        link
        :loading="verifying"
        :disabled="drafts.busy || saving"
        @click="emit('reconfirm')"
      >
        重新确认出差审批
      </el-button>
    </template>
  </ActionableAlert>
</template>

<style scoped>
.save-error-detail { display: block; margin-top: 4px; font-size: var(--el-alert-description-font-size, var(--expense-font-size-body)); }
.el-alert--warning .save-error-detail { color: var(--expense-warning-text-color); }
</style>
