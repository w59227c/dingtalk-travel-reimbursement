<script setup lang="ts">
import { computed } from 'vue'
import type { ReimbursementDraft, ReimbursementSubmission } from '@/types/reimbursements'
import ApprovalAccountingLine from '../approvals/ApprovalAccountingLine.vue'
import { formatRecordTime } from '../formatRecordTime'
import OaSubmissionSteps from './OaSubmissionSteps.vue'

const props = defineProps<{
  draft: ReimbursementDraft
  receipt: ReimbursementSubmission
  mobile: boolean
  general: boolean
  history: boolean
  pendingApproval: boolean
  attachmentNames: string[]
}>()

const receiptDetails = computed(() => props.draft.submittedDetails)
const generalApprovalIds = computed(() => props.draft.input.generalApprovalIds ?? [])
</script>

<template>
  <section
    class="submitted-receipt"
    :class="{ 'submitted-receipt--mobile': props.mobile }"
    aria-labelledby="submitted-receipt-title"
    data-testid="submission-status"
    data-attention-target="submission"
  >
    <OaSubmissionSteps
      v-if="!history"
      status="SUBMITTED"
      :mobile="props.mobile"
    />
    <header class="receipt-heading">
      <div class="receipt-heading-copy">
        <svg
          class="receipt-check"
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
        >
          <path
            d="m6 12 4 4 8-8"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <div>
          <h2 id="submitted-receipt-title">
            审批已成功发起
          </h2>
          <p>票据材料和后续审批进度可在钉钉查看。</p>
        </div>
      </div>
      <div class="receipt-amount">
        <span>报销合计</span>
        <strong>¥{{ draft.totals.totalAmount }}</strong>
      </div>
    </header>
    <dl
      class="receipt-metrics"
      :class="{ 'receipt-metrics--general': general }"
    >
      <div><dt>票据金额</dt><dd>¥{{ draft.totals.expenseTotal }}</dd></div>
      <div v-if="!general">
        <dt>出差补助</dt><dd>¥{{ draft.totals.subsidyTotal }}</dd>
      </div>
      <div><dt>票据张数</dt><dd>{{ draft.totals.receiptCount }} 张</dd></div>
    </dl>
    <div class="submitted-receipt-toolbar">
      <p
        v-if="!props.mobile"
        class="receipt-attachment-summary"
      >
        OA 附件：{{ attachmentNames.join('、') }}
      </p>
      <div class="submitted-receipt-actions">
        <el-button
          v-if="!props.mobile && receipt.approvalUrl?.trim()"
          tag="a"
          :href="receipt.approvalUrl"
          target="_blank"
          rel="noopener noreferrer"
          data-testid="approval-link"
        >
          打开钉钉 OA
        </el-button>
        <slot name="preview" />
      </div>
    </div>
    <p
      v-if="pendingApproval"
      class="receipt-next-note"
    >
      已选出差审批。打开报销表单后可继续处理该审批。
    </p>
    <dl class="receipt-info">
      <div v-if="receipt.businessId">
        <dt><span class="reference-number">审批编号</span></dt>
        <dd><span class="reference-number">{{ receipt.businessId }}</span></dd>
      </div>
      <div v-if="receipt.submittedAt">
        <dt>提交时间</dt><dd>{{ formatRecordTime(receipt.submittedAt) }}</dd>
      </div>
      <div><dt>报销部门</dt><dd>{{ draft.department.name }}</dd></div>
      <div v-if="receiptDetails?.employeeName">
        <dt>报销人</dt><dd>{{ receiptDetails.employeeName }}</dd>
      </div>
      <div v-if="receiptDetails?.companyLabel">
        <dt>{{ general ? '报销主体' : '所属公司' }}</dt><dd>{{ receiptDetails.companyLabel }}</dd>
      </div>
      <div v-if="receiptDetails?.budgetLabel">
        <dt>预算代码</dt><dd>{{ receiptDetails.budgetLabel }}</dd>
      </div>
      <div v-if="receiptDetails?.travelTypeLabel">
        <dt>出差类别</dt><dd>{{ receiptDetails.travelTypeLabel }}</dd>
      </div>
      <div v-if="general">
        <dt>关联审批单</dt><dd>{{ generalApprovalIds.length ? `已关联 ${generalApprovalIds.length} 张` : '未关联' }}</dd>
      </div>
    </dl>
    <div
      v-if="draft.relatedApprovals.length"
      class="receipt-approvals"
    >
      <h3>关联出差审批（{{ draft.relatedApprovals.length }} 张）</h3>
      <ul>
        <li
          v-for="approval in draft.relatedApprovals"
          :key="approval.processInstanceId"
        >
          <strong>{{ approval.title }}</strong>
          <p class="receipt-approval-meta">
            <span
              class="receipt-approval-dates"
              aria-label="出差日期"
            >{{ approval.startDate }} 至 {{ approval.endDate }}</span><span
              v-if="receiptDetails?.travelTypeLabel"
              aria-label="出差类别"
            > · {{ receiptDetails.travelTypeLabel }}</span>
          </p>
          <p
            v-if="approval.businessId"
            class="receipt-approval-number reference-number"
          >
            审批编号：{{ approval.businessId }}
          </p>
          <ApprovalAccountingLine
            :company="receiptDetails?.companyLabel"
            :budget="receiptDetails?.budgetLabel"
          />
        </li>
      </ul>
    </div>
    <p
      v-if="props.mobile"
      class="receipt-attachment-summary"
    >
      OA 附件：{{ attachmentNames.join('、') }}
    </p>
  </section>
</template>

<style scoped>
.submitted-receipt {
  padding: 24px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 16px;
  background: var(--el-bg-color);
}
.receipt-heading { display: flex; justify-content: space-between; align-items: center; gap: 18px; }
.receipt-heading-copy { display: flex; align-items: flex-start; gap: 12px; }
.receipt-check {
  width: 36px;
  height: 36px;
  padding: 8px;
  flex: none;
  box-sizing: border-box;
  border-radius: 50%;
  background: var(--el-color-success-light-9);
  color: var(--expense-success-text-color);
}
.receipt-heading h2 { margin: 0; color: var(--el-text-color-primary); font-size: 21px; line-height: 1.4; }
.receipt-heading p { margin: 3px 0 0; color: var(--el-text-color-secondary); font-size: var(--expense-font-size-supporting); line-height: 1.5; }
.receipt-amount { display: grid; gap: 3px; min-width: 0; text-align: right; }
.receipt-amount span, .receipt-metrics dt, .receipt-info dt { color: var(--el-text-color-secondary); font-size: var(--expense-font-size-meta); }
.receipt-amount strong { color: var(--el-text-color-primary); font-size: 30px; overflow-wrap: anywhere; }
.receipt-amount strong, .receipt-metrics dd { font-variant-numeric: tabular-nums; }
.receipt-metrics {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  margin: 16px 0 0;
  padding: 10px 0;
  border-radius: 10px;
  background: var(--el-fill-color-light);
}
.receipt-metrics > div { padding: 0 12px; min-width: 0; }
.receipt-metrics--general { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.receipt-metrics > div + div { border-left: 1px solid var(--el-border-color-lighter); }
.receipt-metrics dd, .receipt-info dd { margin: 4px 0 0; color: var(--el-text-color-primary); overflow-wrap: anywhere; }
.receipt-metrics dd { font-weight: 650; }
.submitted-receipt-toolbar { display: flex; align-items: flex-start; flex-wrap: wrap; gap: 10px 20px; margin-top: 16px; }
.submitted-receipt-actions { display: flex; align-items: flex-start; justify-content: flex-end; flex-wrap: wrap; gap: 8px; margin-left: auto; }
.receipt-next-note, .receipt-attachment-summary { color: var(--el-text-color-secondary); font-size: var(--expense-font-size-supporting); line-height: 1.5; }
.receipt-info {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px 18px;
  padding-top: 16px;
  margin: 18px 0 0;
  border-top: 1px solid var(--el-border-color-lighter);
}
.receipt-info dd { font-size: var(--expense-font-size-body); line-height: 1.5; }
.receipt-approvals { margin-top: 16px; }
.receipt-approvals h3 { margin: 0 0 6px; color: var(--el-text-color-secondary); font-size: var(--expense-font-size-meta); font-weight: 400; }
.receipt-approvals ul { display: grid; gap: 12px; padding: 0; margin: 0; list-style: none; }
.receipt-approvals li { display: grid; gap: 6px; overflow-wrap: anywhere; }
.receipt-approvals li + li { padding-top: 12px; border-top: 1px solid var(--el-border-color-lighter); }
.receipt-approvals li strong { color: var(--el-text-color-primary); font-size: var(--expense-font-size-body); font-weight: 550; }
.receipt-approval-meta { margin: 0; color: var(--el-text-color-regular); font-size: var(--expense-font-size-supporting); line-height: 1.6; }
.receipt-approval-dates { white-space: nowrap; }
.receipt-approval-number { margin: 0; font-size: var(--expense-font-size-meta); line-height: 1.6; }
.receipt-attachment-summary { margin: 14px 0 0; }
.submitted-receipt-toolbar > .receipt-attachment-summary { margin: 6px 0 0; }
.submitted-receipt--mobile { padding: var(--workspace-card-padding); }
.submitted-receipt--mobile .receipt-heading { align-items: flex-start; flex-direction: column; gap: 12px; }
.submitted-receipt--mobile .receipt-heading h2 { font-size: 19px; }
.submitted-receipt--mobile .receipt-amount { text-align: left; }
.submitted-receipt--mobile .receipt-info { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.submitted-receipt--mobile .submitted-receipt-toolbar { display: block; }
.submitted-receipt--mobile .submitted-receipt-actions > :deep(*) { flex: 1 1 120px; }
.submitted-receipt--mobile .submitted-receipt-actions :deep(.el-button) { width: 100%; min-height: 44px; margin: 0; }
</style>
