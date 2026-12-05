<script setup lang="ts">
import { listReimbursementEmployees } from '@/api/auth'
import { apiErrorCode, apiErrorMessage, withApiErrorRequestId } from '@/api/errors'
import EmployeeSearchDialog from '@/components/EmployeeSearchDialog.vue'
import type { ReimbursementEmployee } from '@/types/auth'

const open = defineModel<boolean>({ required: true })
defineProps<{
  switching: boolean
  switchError: string
  mobile?: boolean
}>()
const emit = defineEmits<{ choose: [employee: ReimbursementEmployee]; 'search-start': [] }>()

function formatSearchError(cause: unknown): string {
  if (['REIMBURSEMENT_EMPLOYEE_SEARCH_UNAVAILABLE', 'DINGTALK_PERMISSION_MISSING'].includes(apiErrorCode(cause) ?? '')) {
    return withApiErrorRequestId('钉钉姓名搜索不可用，请输入准确的员工 userId 后重试', cause)
  }
  return apiErrorMessage(cause, '员工查询失败，请重试')
}
</script>

<template>
  <EmployeeSearchDialog
    v-model="open"
    title="为谁报销"
    :search="listReimbursementEmployees"
    :employee-id="employee => employee.userId"
    :busy="switching"
    :selection-error="switchError"
    :mobile="mobile"
    help="姓名搜索不可用时，可以用准确的员工 userId 搜索。"
    :format-search-error="formatSearchError"
    @choose="emit('choose', $event)"
    @search-start="emit('search-start')"
  />
</template>
