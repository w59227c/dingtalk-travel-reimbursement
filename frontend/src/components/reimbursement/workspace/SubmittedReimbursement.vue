<script setup lang="ts">
import { computed } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ReimbursementDraft, ReimbursementSubmission } from '@/types/reimbursements'
import ExpenseItemsCard from '../ExpenseItemsCard.vue'
import ExpenseSummaryCard from '../submission/ExpenseSummaryCard.vue'
import SubmittedReceipt from '../submission/SubmittedReceipt.vue'
import TripSubsidyCard from '../approvals/TripSubsidyCard.vue'

const props = defineProps<{
  draft: ReimbursementDraft
  receipt: ReimbursementSubmission | null
  error: string
  mobile: boolean
  history: boolean
  general: boolean
  pendingApproval: boolean
  attachmentNames: string[]
  previewDisabledReason: string
  previewPending?: boolean
  approvals: Array<{ processInstanceId: string; title: string; startDate: string; endDate: string }>
}>()
const emit = defineEmits<{ retry: []; reload: [] }>()
const expense = useExpenseStore()
const drafts = useReimbursementDraftStore()
const submittedSubsidyTripType = computed(() => {
  const draft = props.draft
  return draft.totals.subsidies?.[0]?.tripType ?? draft.totals.subsidy?.tripType
    ?? draft.input.trips?.[0]?.tripType ?? draft.input.trip?.tripType ?? null
})
</script>

<template>
  <SubmittedReceipt
    v-if="receipt"
    :draft="draft"
    :receipt="receipt"
    :mobile="props.mobile"
    :general="general"
    :history="history"
    :pending-approval="pendingApproval"
    :attachment-names="attachmentNames"
  >
    <template #preview>
      <ExpenseSummaryCard
        :mobile="props.mobile"
        :preview-disabled-reason="history ? '' : previewDisabledReason"
        :preview-pending="!history && previewPending"
        :history="history"
        readonly
        preview-only
      />
    </template>
  </SubmittedReceipt>
  <ActionableAlert
    v-else-if="error"
    :message="error"
    omit-retry-hint
    data-testid="submitted-receipt-loading"
  >
    <template #actions>
      <el-button
        type="primary"
        link
        :loading="drafts.loadingCurrentDraft"
        @click="emit('retry')"
      >
        重新读取回执
      </el-button>
    </template>
  </ActionableAlert>
  <el-alert
    v-else
    title="审批已成功发起"
    type="success"
    :closable="false"
    show-icon
    data-testid="submitted-receipt-loading"
  >
    <p class="save-recovery-detail">
      正在读取本次提交的报销回执。
    </p>
  </el-alert>
  <template v-if="receipt">
    <ExpenseItemsCard
      v-if="expense.items.length || drafts.files.length"
      :mobile="props.mobile"
      readonly
      submitted
      @refresh-draft="emit('reload')"
    />
    <TripSubsidyCard
      v-if="expense.includeSubsidy"
      :mobile="props.mobile"
      :approvals="approvals"
      :approval-trip-type="submittedSubsidyTripType"
      readonly
    />
  </template>
</template>

<style scoped>
.save-recovery-detail { margin: 4px 0; }
</style>
