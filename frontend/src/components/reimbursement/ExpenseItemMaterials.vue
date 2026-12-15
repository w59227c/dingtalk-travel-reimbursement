<script setup lang="ts">
import { type ProofKind } from '@/utils/materialKinds'
import { computed } from 'vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import type { ExpenseItem } from '@/types/expenses'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { isCourierExpense, missingExpenseMaterials } from '@/utils/expenseProofs'
import type { ExpenseReviewHint } from '@/utils/expenseReview'
import type { ItinerarySuggestion } from '@/utils/itineraryMatching'
import { durableOcrSummary, readableMobileFileName, type MaterialRecognitionStatus, type MaterialRecovery } from '@/utils/receiptFiles'
import ExpenseItinerarySuggestion from './ExpenseItinerarySuggestion.vue'
import ExpenseMaterialFile from './ExpenseMaterialFile.vue'
import ExpenseMaterialGroup from './ExpenseMaterialGroup.vue'
import ExpenseMaterialLinks from './ExpenseMaterialLinks.vue'
import ExpenseReviewHints from './ExpenseReviewHints.vue'

const props = withDefaults(defineProps<{
  item: ExpenseItem
  files: ReimbursementDraftFile[]
  source?: { file: ReimbursementDraftFile; error: string; retryable: boolean }
  recovery?: MaterialRecovery
  itineraryHints: readonly ExpenseReviewHint[]
  suggestion?: ItinerarySuggestion
  cardLayout?: boolean
  submitted: boolean
  allowPurged: boolean
  disabled: boolean
  editDisabledReason: (file: ReimbursementDraftFile) => string
  sharedActionReason?: { id: string; text: string }
  proofRecognition: (file: ReimbursementDraftFile) => MaterialRecognitionStatus | undefined
  recognitionDisplayFile: (file: ReimbursementDraftFile) => ReimbursementDraftFile
  previewLoading: boolean
}>(), { source: undefined, recovery: undefined, suggestion: undefined, sharedActionReason: undefined })

defineEmits<{
  'preview-source': []
  'change-source-purpose': []
  'confirm-itinerary-suggestion': []
  'preview-itinerary-suggestion': []
  itinerary: []
  preview: [file: ReimbursementDraftFile]
  retry: [file: ReimbursementDraftFile, event: MouseEvent]
  reconcile: [event: MouseEvent]
  purpose: [file: ReimbursementDraftFile]
  manage: [kind: ProofKind]
}>()

const itineraries = computed(() => props.files.filter(file => props.item.itineraryFileIds?.includes(file.id)))
const canManageItineraries = computed(() => !props.submitted && props.item.category === 'local_transport'
  && (props.item.transportType ?? (props.item.requiresItinerary ? 'ride_hailing' : 'other')) === 'ride_hailing')
const hasMaterials = computed(() => {
  const item = props.item
  return Boolean(
    props.source || props.suggestion || itineraries.value.length
    || missingExpenseMaterials(item, props.files, { allowPurged: props.allowPurged }).length
    || item.hotelBillFileIds?.length || item.paymentProofFileIds?.length
    || item.waybillFileIds?.length || (!props.submitted && isCourierExpense(item)) || item.receiptAttachmentFileIds?.length,
  )
})
const sourceActionsAvailable = computed(() => !props.submitted && props.source?.file.status !== 'PURGED')

function fileName(file: ReimbursementDraftFile): string {
  return props.cardLayout ? readableMobileFileName(file) : file.name
}
</script>

<template>
  <component
    :is="cardLayout ? 'section' : 'div'"
    v-if="hasMaterials"
    class="expense-item-card__materials"
    :class="{ 'expense-item-card__materials--desktop': !cardLayout }"
  >
    <strong
      v-if="cardLayout"
      class="expense-item-card__section-title"
    >报销材料</strong>
    <ExpenseMaterialGroup
      v-if="source"
      :class="{ 'expense-source-materials': !cardLayout }"
      label="来源票据"
    >
      <ExpenseMaterialFile
        :name="fileName(source.file)"
        :preview-available="sourceActionsAvailable"
        :preview-loading="previewLoading"
        :preview-label="`预览票据 ${source.file.name}`"
        :inline-actions="cardLayout && sourceActionsAvailable"
        :shared-action-reason="sharedActionReason"
        :action-reason="sourceActionsAvailable ? editDisabledReason(source.file) : ''"
        :recovery="recovery?.fileId === source.file.id ? recovery : undefined"
        @preview="$emit('preview-source')"
        @reconcile="$emit('reconcile', $event)"
      >
        <template
          v-if="sourceActionsAvailable"
          #actions="{ describedBy }"
        >
          <el-button
            type="primary"
            plain
            size="small"
            :disabled="Boolean(editDisabledReason(source.file))"
            :aria-describedby="describedBy"
            :title="editDisabledReason(source.file) || undefined"
            data-testid="edit-reimbursement-material"
            @click="$emit('change-source-purpose')"
          >
            编辑
          </el-button>
        </template>
      </ExpenseMaterialFile>
      <div
        v-if="source.error && recovery?.fileId !== source.file.id"
        class="field-error expense-source-error"
      >
        <RequestErrorMessage
          :message="source.error"
          :omit-retry-hint="!submitted && source.retryable"
        />
      </div>
    </ExpenseMaterialGroup>
    <ExpenseMaterialGroup
      v-if="itineraries.length"
      label="行程单"
      :count="itineraries.length"
    >
      <template
        v-if="canManageItineraries"
        #actions
      >
        <el-button
          class="material-associate-button"
          type="primary"
          plain
          size="small"
          :disabled="disabled"
          @click="$emit('itinerary')"
        >
          关联行程单
        </el-button>
      </template>
      <ExpenseReviewHints
        :hints="itineraryHints"
        field="itinerary"
      />
      <ExpenseMaterialFile
        v-for="file in itineraries"
        :key="file.id"
        :name="fileName(file)"
        :preview-available="!submitted && file.status !== 'PURGED'"
        :preview-loading="previewLoading"
        :summary="durableOcrSummary(recognitionDisplayFile(file))"
        :inline-actions="!submitted"
        :shared-action-reason="sharedActionReason"
        :action-reason="submitted ? '' : editDisabledReason(file)"
        :recognition="submitted ? undefined : proofRecognition(file)"
        :recovery="recovery?.fileId === file.id ? recovery : undefined"
        @preview="$emit('preview', file)"
        @retry="$emit('retry', file, $event)"
        @reconcile="$emit('reconcile', $event)"
      >
        <template
          v-if="!submitted"
          #actions="{ describedBy }"
        >
          <el-button
            type="primary"
            plain
            size="small"
            :disabled="Boolean(editDisabledReason(file))"
            :aria-describedby="describedBy"
            :title="editDisabledReason(file) || undefined"
            :data-itinerary-edit-id="file.id"
            data-testid="edit-reimbursement-material"
            @click="$emit('purpose', file)"
          >
            编辑
          </el-button>
        </template>
      </ExpenseMaterialFile>
    </ExpenseMaterialGroup>
    <ExpenseItinerarySuggestion
      v-if="suggestion"
      :suggestion="suggestion"
      :file-name="files.find(file => file.id === suggestion?.itineraryFileId)?.name || '行程单'"
      :disabled="disabled"
      :preview-loading="previewLoading"
      @confirm="$emit('confirm-itinerary-suggestion')"
      @choose="$emit('itinerary')"
      @preview="$emit('preview-itinerary-suggestion')"
    />
    <ExpenseMaterialLinks
      :edit-disabled-reason="editDisabledReason"
      :shared-action-reason="sharedActionReason"
      :proof-recognition="proofRecognition"
      :recognition-display-file="recognitionDisplayFile"
      :recovery="recovery"
      :item="item"
      :files="files"
      :allow-purged="allowPurged"
      :allow-preview="!submitted"
      :has-itinerary-suggestion="Boolean(suggestion)"
      :disabled="disabled"
      :preview-loading="previewLoading"
      @preview="$emit('preview', $event)"
      @retry="(file, event) => $emit('retry', file, event)"
      @reconcile="$emit('reconcile', $event)"
      @purpose="$emit('purpose', $event)"
      @manage="$emit('manage', $event)"
      @itinerary="$emit('itinerary')"
    />
  </component>
</template>

<style scoped>
.expense-source-error { flex-basis: 100%; min-width: 0; font-size: var(--expense-font-size-meta); line-height: 1.5; }
.expense-item-card__section-title {
  color: var(--expense-emphasis-text-color);
  font-size: var(--expense-font-size-supporting);
}
</style>
