<script setup lang="ts">
import { computed, useId } from 'vue'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ExpenseMaterialFocus } from '@/utils/expenseReview'
import type { reimbursementOutputAvailability } from '../reimbursementOperationPolicy'
import { attachmentLabels, type ReviewAttachmentKind, type ReviewMaterials } from './useReimbursementReviewMaterials'
import ExpenseSummaryCard from '../submission/ExpenseSummaryCard.vue'
import ReimbursementReviewOverview from '../submission/ReimbursementReviewOverview.vue'
import ReviewMaterialChecklist from './ReviewMaterialChecklist.vue'

const props = defineProps<{
  mobile: boolean
  active: boolean
  readonly: boolean
  sessionScope: () => string
  overview: {
    general: boolean
    company: string
    budget: string
    periods: Array<{ startDate: string; endDate: string }>
    approvalCount: number
  }
  materials: ReviewMaterials
  failedUpload: boolean
  availability: ReturnType<typeof reimbursementOutputAvailability>
  submitting: boolean
  preparePreview: () => Promise<void>
}>()
const emit = defineEmits<{
  approvals: []
  locate: [target: ExpenseMaterialFocus]
  preview: [kind: ReviewAttachmentKind, trigger: HTMLElement | null]
  submit: []
}>()
const drafts = useReimbursementDraftStore()
const expense = useExpenseStore()
const materialPreviewNoticeId = useId()
const materialPreviewNotice = computed(() => props.readonly ? undefined : props.availability.materialPreviewNotice)
const usedSubjects = computed(() => {
  const selected = new Set(expense.items.map(item => item.subjectValue))
  return expense.generalSubjects.filter(option => selected.has(option.value)).map(option => option.label)
})
const pendingSubjects = computed(() => props.overview.general
  ? expense.sortedItems.filter(item => !item.subjectValue || expense.generalSubjectUnavailable(item))
  : [])
function locateSubject() {
  const first = pendingSubjects.value[0]
  if (first && !props.readonly) emit('locate', { itemId: first.id, field: 'subject' })
}
const attachmentPendingHint = computed(() => {
  if (props.materials.awaitingUpload) {
    return !props.readonly && drafts.pendingUploads.length ? '' : '材料上传完成后会显示附件清单。'
  }
  return expense.items.length ? '请先上传报销材料。' : ''
})
const showPreview = computed(() => props.materials.hasClaimContent || props.materials.attachments.length > 0)
const showAttachments = computed(() => showPreview.value || Boolean(attachmentPendingHint.value))
</script>

<template>
  <ReimbursementReviewOverview
    v-bind="overview"
    :mobile="mobile"
    :department="drafts.currentDraft?.department.name ?? ''"
    :subjects="usedSubjects"
    :pending-subjects="pendingSubjects.length"
    :readonly="readonly"
    @select-subject="locateSubject"
    @approvals="emit('approvals')"
  />
  <ExpenseSummaryCard
    :mobile="mobile"
    :readonly="readonly"
    :preview-disabled-reason="availability.previewReason"
    :preview-disabled-description-id="materialPreviewNotice ? materialPreviewNoticeId : undefined"
    :preview-pending="availability.previewPending"
    :preview-active="active && showPreview"
    :before-preview="mobile || readonly ? undefined : preparePreview"
    :open-document-preview="(kind, trigger) => emit('preview', kind, trigger)"
  >
    <template #submission="{ openPreview, previewDisabled, previewBusy, previewDescription }">
      <ReviewMaterialChecklist
        :readonly="readonly"
        :mobile="mobile"
        :active="active"
        :session-scope="sessionScope"
        :materials="materials"
        :failed-upload="failedUpload"
        :notice="materialPreviewNotice"
        :notice-id="materialPreviewNoticeId"
        @locate="emit('locate', $event)"
      />
      <div class="review-submission-controls">
        <div
          v-if="showAttachments || !mobile"
          class="submission-actions"
        >
          <div
            v-if="showAttachments"
            class="submission-attachments"
            data-testid="submission-attachments"
          >
            <strong>{{ drafts.currentDraft?.status === 'LOCKED' ? 'OA 附件' : '预计 OA 附件' }}</strong>
            <ul v-if="materials.attachments.length">
              <li
                v-for="kind in materials.attachments"
                :key="kind"
              >
                <span v-if="kind === 'bundle' && !materials.hasActiveMaterials">{{ attachmentLabels[kind] }}</span>
                <el-button
                  v-else
                  type="primary"
                  link
                  :disabled="previewDisabled"
                  :aria-disabled="previewDisabled || previewBusy"
                  :aria-busy="previewBusy && kind === 'excel'"
                  :aria-describedby="previewDescription"
                  :data-testid="kind === 'excel' ? (props.mobile ? 'mobile-excel-preview-button' : 'excel-preview-button') : 'bundle-preview-button'"
                  @click="openPreview($event, kind)"
                >
                  {{ attachmentLabels[kind] }}
                </el-button>
              </li>
            </ul>
            <p v-else-if="attachmentPendingHint">
              {{ attachmentPendingHint }}
            </p>
            <el-button
              v-if="showPreview && !materials.attachments.includes('excel')"
              type="primary"
              link
              :disabled="previewDisabled"
              :aria-disabled="previewDisabled || previewBusy"
              :aria-busy="previewBusy"
              :aria-describedby="previewDescription"
              :data-testid="props.mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'"
              @click="openPreview($event)"
            >
              预览报销单
            </el-button>
          </div>
          <el-button
            v-if="!props.mobile"
            class="review-submit-button"
            type="primary"
            size="large"
            data-oa-submit-action
            :loading="submitting"
            :disabled="Boolean(availability.submitReason)"
            :title="availability.submitReason"
            @click="emit('submit')"
          >
            提交 OA
          </el-button>
        </div>
        <slot />
      </div>
    </template>
  </ExpenseSummaryCard>
</template>

<style scoped>
.summary-card { margin-block: 0; }
.review-submission-controls { display: flex; flex-direction: column; }
.submission-actions {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--el-border-color-lighter);
}
.review-submit-button { margin-inline-start: auto; }
.submission-attachments { color: var(--el-text-color-regular); font-size: var(--expense-font-size-supporting); line-height: 1.6; }
.submission-attachments strong { color: var(--el-text-color-primary); }
.submission-attachments ul { margin: 4px 0 0; padding-left: 18px; }
.submission-attachments p { margin: 4px 0 0; color: var(--el-text-color-secondary); }
</style>
