<script setup lang="ts">
import { computed } from 'vue'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { Department } from '@/types/auth'
import type { ReimbursementRelatedApprovalSelection } from '@/types/reimbursements'

const props = defineProps<{
  mobile: boolean
  approval: ReimbursementRelatedApprovalSelection | null
  departments: Department[]
  busy: boolean
}>()
const selected = defineModel<string>({ required: true })
const emit = defineEmits<{ confirm: []; cancel: [] }>()
const drafts = useReimbursementDraftStore()
const approvalTitle = computed(() => {
  const pending = props.approval
  if (!pending) return ''
  return drafts.travelApprovals.find(
    (approval) => approval.processInstanceId === pending.processInstanceId,
  )?.title ?? pending.processInstanceId
})
</script>

<template>
  <el-dialog
    :model-value="Boolean(approval)"
    title="确认本次报销部门"
    :width="props.mobile ? 'calc(100% - 24px)' : 'min(480px, calc(100% - 24px))'"
    :close-on-click-modal="false"
    :close-on-press-escape="false"
    :show-close="false"
    data-testid="department-choice-dialog"
  >
    <p class="department-choice-copy">
      “{{ approvalTitle }}”的发起部门已不在你当前可用的部门中，请选择本次报销归属的当前部门。
    </p>
    <el-select
      v-model="selected"
      placeholder="请选择当前部门"
      class="department-choice-select"
      data-testid="department-choice-select"
    >
      <el-option
        v-for="department in departments"
        :key="department.id"
        :label="department.name"
        :value="department.id"
      />
    </el-select>
    <template #footer>
      <div class="department-choice-actions">
        <el-button
          :disabled="busy"
          @click="emit('cancel')"
        >
          返回重新选择
        </el-button>
        <el-button
          type="primary"
          :loading="busy"
          :disabled="!selected"
          @click="emit('confirm')"
        >
          确认部门
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.department-choice-copy { margin: 0 0 16px; color: var(--el-text-color-regular); line-height: 1.7; }
.department-choice-select { width: 100%; }
.department-choice-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.department-choice-actions :deep(.el-button) { margin: 0; }
</style>
