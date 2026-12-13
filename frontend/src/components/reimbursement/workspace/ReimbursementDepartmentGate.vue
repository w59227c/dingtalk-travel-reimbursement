<script setup lang="ts">
import { computed } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import type { Department } from '@/types/auth'

const props = defineProps<{
  general: boolean
  changing: boolean
  departments: Department[]
  busy: boolean
  confirmDisabled: boolean
  cancelDisabled: boolean
  canReturn: boolean
  error: string
  retry: 'read' | 'approval' | 'initialize' | undefined
  initializing: boolean
}>()
const selected = defineModel<string>({ required: true })
const emit = defineEmits<{ confirm: []; cancel: []; return: []; read: []; approval: []; initialize: [] }>()

const retryDisabled = computed(() => {
  if (props.retry === 'read') return props.busy || props.initializing
  return props.retry === 'approval' ? props.busy : props.initializing
})
function retryLoading(): void {
  if (props.retry === 'read') emit('read')
  else if (props.retry === 'approval') emit('approval')
  else if (props.retry === 'initialize') emit('initialize')
}
</script>

<template>
  <el-card
    data-testid="reimbursement-department-gate"
    tabindex="-1"
    shadow="never"
    class="content-card"
  >
    <template
      v-if="general || changing"
      #header
    >
      <div class="department-gate-heading">
        <strong>{{ changing ? '更换报销部门' : '选择本次报销部门' }}</strong>
        <el-button
          v-if="changing"
          link
          type="primary"
          :disabled="busy || cancelDisabled"
          @click="emit('cancel')"
        >
          取消
        </el-button>
        <el-button
          v-else-if="canReturn"
          link
          type="primary"
          :disabled="busy || cancelDisabled"
          @click="emit('return')"
        >
          返回当前报销
        </el-button>
      </div>
    </template>
    <p
      v-if="changing"
      class="field-help department-switch-help"
    >
      {{ general ? '确认后更正本笔报销的办理部门，已填明细和已上传材料会保留。'
        : '所选出差审批无法对应当前有效部门，请选择本笔报销的办理部门。已选审批、费用明细和材料会保留。' }}
    </p>
    <el-form
      v-if="general || changing"
      label-position="top"
      @submit.prevent="emit('confirm')"
    >
      <el-form-item label="所属部门">
        <el-select
          v-model="selected"
          aria-label="所属部门"
          placeholder="请选择部门"
          :disabled="busy"
          class="full-width"
        >
          <el-option
            v-for="department in departments"
            :key="department.id"
            :value="department.id"
            :label="department.name"
          />
        </el-select>
      </el-form-item>
      <el-button
        type="primary"
        :loading="busy"
        :disabled="confirmDisabled"
        @click="emit('confirm')"
      >
        {{ changing ? '确认更换' : '确认部门' }}
      </el-button>
    </el-form>
    <slot v-else />
    <ActionableAlert
      v-if="error"
      :message="error"
      class="workspace-alert"
    >
      <template #actions>
        <el-button
          v-if="retry"
          link
          type="primary"
          :disabled="retryDisabled"
          @click="retryLoading"
        >
          重新加载报销
        </el-button>
      </template>
    </ActionableAlert>
  </el-card>
</template>

<style scoped>
.department-gate-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.department-switch-help { margin: 0 0 12px; }
</style>
