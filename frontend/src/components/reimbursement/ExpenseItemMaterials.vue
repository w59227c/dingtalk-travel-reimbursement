<script setup lang="ts">
import { computed } from 'vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import type { ExpenseItem } from '@/types/expenses'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { isCourierExpense, requiresPaymentProof } from '@/utils/expenseProofs'
import type { ExpenseReviewHint } from '@/utils/expenseReview'
import type { ItinerarySuggestion } from '@/utils/itineraryMatching'
import { durableOcrSummary, readableMobileFileName } from '@/utils/receiptFiles'
import ExpenseItinerarySuggestion from './ExpenseItinerarySuggestion.vue'
import ExpenseMaterialFile from './ExpenseMaterialFile.vue'
import ExpenseMaterialGroup from './ExpenseMaterialGroup.vue'
import ExpenseMaterialLinks from './ExpenseMaterialLinks.vue'
import ExpenseReviewHints from './ExpenseReviewHints.vue'

const props = withDefaults(defineProps<{
  item: ExpenseItem
  files: ReimbursementDraftFile[]
  source?: { file: ReimbursementDraftFile; error: string; retryable: boolean }
  itineraryHints: readonly ExpenseReviewHint[]
  suggestion?: ItinerarySuggestion
  cardLayout?: boolean
  mobile: boolean
  submitted: boolean
  allowPurged: boolean
  canAddOptionalPaymentProof: boolean
  disabled: boolean
  previewLoading: boolean
}>(), { source: undefined, suggestion: undefined })

defineEmits<{
  'preview-source': []
  'change-source-purpose': []
  'confirm-itinerary-suggestion': []
  'preview-itinerary-suggestion': []
  itinerary: []
  preview: [file: ReimbursementDraftFile]
  purpose: [file: ReimbursementDraftFile]
  manage: [kind: 'payment_proof' | 'hotel_bill' | 'waybill']
  'unlink-itinerary': [fileId: string]
  'unlink-payment-proof': [fileId: string]
}>()

const itineraries = computed(() => props.files.filter(file => props.item.itineraryFileIds?.includes(file.id)))
const canManageItineraries = computed(() => !props.submitted && props.item.category === 'local_transport'
  && (props.item.transportType ?? (props.item.requiresItinerary ? 'ride_hailing' : 'other')) === 'ride_hailing')
const hasMaterials = computed(() => {
  const item = props.item
  return Boolean(
    props.source || itineraries.value.length || item.category === 'lodging' || item.transportType === 'ride_hailing'
    || requiresPaymentProof(item) || item.hotelBillFileIds?.length || item.paymentProofFileIds?.length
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
    v-if="!cardLayout || hasMaterials"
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
        :mobile="mobile"
        @preview="$emit('preview-source')"
      >
        <template
          v-if="sourceActionsAvailable"
          #actions
        >
          <el-button
            type="primary"
            plain
            size="small"
            :disabled="disabled"
            @click="$emit('change-source-purpose')"
          >
            修改用途
          </el-button>
        </template>
      </ExpenseMaterialFile>
      <div
        v-if="source.error"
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
        :summary="durableOcrSummary(file)"
        :unlinkable="canManageItineraries"
        :unlink-disabled="disabled"
        :mobile="mobile"
        @preview="$emit('preview', file)"
        @unlink="$emit('unlink-itinerary', file.id)"
      >
        <template
          v-if="!submitted && !canManageItineraries"
          #actions
        >
          <el-button
            type="primary"
            plain
            size="small"
            :disabled="disabled"
            @click="$emit('purpose', file)"
          >
            修改用途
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
      :item="item"
      :mobile="mobile"
      :files="files"
      :allow-purged="allowPurged"
      :allow-preview="!submitted"
      :can-add-optional-payment-proof="canAddOptionalPaymentProof"
      :has-itinerary-suggestion="Boolean(suggestion)"
      :disabled="disabled"
      :preview-loading="previewLoading"
      @preview="$emit('preview', $event)"
      @purpose="$emit('purpose', $event)"
      @manage="$emit('manage', $event)"
      @unlink-payment-proof="$emit('unlink-payment-proof', $event)"
      @itinerary="$emit('itinerary')"
    />
  </component>
</template>

<style scoped>
.expense-source-error { flex-basis: 100%; min-width: 0; font-size: 12px; line-height: 1.5; }
.expense-item-card__section-title {
  color: #475467;
  font-size: 13px;
}
</style>
