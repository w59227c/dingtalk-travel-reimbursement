<script setup lang="ts">
import { computed } from 'vue'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'

const props = defineProps<{
  steps: string[]
  current: number
  readonly: boolean
  canReplace: boolean
  replacing: boolean
  submitting: boolean
  submitReason: string
}>()
const emit = defineEmits<{ previous: []; primary: [] }>()
const expense = useExpenseStore()
const drafts = useReimbursementDraftStore()
const reviewing = computed(() => props.current === props.steps.length - 1)
const primaryLabel = computed(() => {
  if (reviewing.value && props.canReplace) return '按新表单重新填写'
  if (props.readonly) return '查看报销状态'
  return reviewing.value ? '提交 OA' : `下一步：${props.steps[props.current + 1]}`
})
const primaryDisabled = computed(() => reviewing.value && (props.canReplace
  ? drafts.busy : !props.readonly && Boolean(props.submitReason)))
</script>

<template>
  <footer class="mobile-step-footer">
    <div class="mobile-footer-total">
      <span>当前合计</span>
      <strong>{{ expense.displayTotalLabel }}</strong>
    </div>
    <div class="mobile-footer-actions">
      <el-button
        v-if="current > 0"
        @click="emit('previous')"
      >
        上一步
      </el-button>
      <el-button
        type="primary"
        :data-oa-submit-action="reviewing ? '' : undefined"
        :loading="reviewing && (canReplace ? replacing : submitting)"
        :disabled="primaryDisabled"
        :title="reviewing && !readonly ? submitReason : ''"
        @click="emit('primary')"
      >
        {{ primaryLabel }}
      </el-button>
    </div>
  </footer>
</template>

<style scoped>
.mobile-step-footer {
  padding: 10px 12px max(12px, env(safe-area-inset-bottom));
  border-top: 1px solid var(--el-border-color-lighter);
  background: rgba(var(--expense-surface-rgb), 0.96);
  box-shadow: 0 -8px 24px rgba(var(--expense-ink-rgb), 0.08);
  backdrop-filter: blur(12px);
}
.mobile-footer-total { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.mobile-footer-total span { color: var(--el-text-color-secondary); font-size: var(--expense-font-size-meta); }
.mobile-footer-total strong { font-size: 18px; line-height: 1.5; }
.mobile-footer-actions { display: grid; grid-template-columns: 92px minmax(0, 1fr); gap: 10px; }
.mobile-footer-actions .el-button { width: 100%; min-height: 46px; margin: 0; }
.mobile-footer-actions .el-button:only-child { grid-column: 1 / -1; }
</style>
