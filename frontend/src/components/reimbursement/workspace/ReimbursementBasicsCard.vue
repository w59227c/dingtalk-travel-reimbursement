<script setup lang="ts">
import { computed } from 'vue'
import AccessibleFormItem from '@/components/AccessibleFormItem.vue'
import { useAuthStore } from '@/stores/auth'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { EditingAvailability } from '../reimbursementOperationPolicy'

defineProps<{
  mobile: boolean
  general: boolean
  readonly: boolean
  editing: EditingAvailability
  showDepartmentChange: boolean
  departmentBlock: string
  companyError: string
  budgetError: string
}>()
const emit = defineEmits<{ changeDepartment: [] }>()
const company = defineModel<string>('company', { required: true })
const budget = defineModel<string>('budget', { required: true })
const auth = useAuthStore()
const drafts = useReimbursementDraftStore()
const departmentName = computed(() => drafts.currentDraft?.department.name ?? auth.session?.selectedDepartment?.name)
</script>

<template>
  <el-card
    shadow="never"
    class="content-card reimbursement-card"
    data-testid="reimbursement-basics-card"
  >
    <template
      v-if="!mobile || !general"
      #header
    >
      <div class="card-header">
        <strong>基本信息</strong>
      </div>
    </template>
    <el-descriptions
      :column="mobile ? 1 : 2"
      border
      class="identity-grid"
    >
      <el-descriptions-item label="姓名">
        {{ auth.session?.user.name }}
      </el-descriptions-item>
      <el-descriptions-item label="部门">
        <div
          v-if="showDepartmentChange"
          class="department-identity"
        >
          <span>{{ departmentName }}</span>
          <el-button
            link
            type="primary"
            :disabled="Boolean(departmentBlock)"
            :title="departmentBlock"
            @click="emit('changeDepartment')"
          >
            更换部门
          </el-button>
        </div>
        <template v-else>
          {{ departmentName }}
        </template>
      </el-descriptions-item>
    </el-descriptions>

    <el-form
      v-if="general"
      :disabled="readonly || drafts.processingFiles"
      label-position="top"
      class="general-accounting-form"
      @submit.prevent
    >
      <AccessibleFormItem
        label="报销主体"
        :error="companyError"
        required
      >
        <el-select
          v-model="company"
          aria-label="报销主体"
          filterable
          placeholder="请选择报销主体"
          class="full-width"
        >
          <el-option
            v-for="option in drafts.reimbursementOptions?.companyOptions"
            :key="option.value"
            :label="option.label"
            :value="option.value"
          />
        </el-select>
      </AccessibleFormItem>
      <AccessibleFormItem
        label="预算代码"
        :error="budgetError"
        required
      >
        <el-select
          v-model="budget"
          aria-label="预算代码"
          filterable
          placeholder="请选择预算代码"
          class="full-width"
        >
          <el-option
            v-for="option in drafts.reimbursementOptions?.budgetCodeOptions"
            :key="option.value"
            :label="option.label"
            :value="option.value"
          />
        </el-select>
      </AccessibleFormItem>
    </el-form>
    <slot />
    <el-alert
      v-if="editing.reason"
      :title="editing.reason"
      :type="editing.noticeType"
      :closable="false"
    />
  </el-card>
</template>

<style scoped>
.general-accounting-form { margin-top: 20px; }
.department-identity { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
.identity-grid { margin-bottom: 0; }
</style>
