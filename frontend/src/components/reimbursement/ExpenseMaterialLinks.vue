<script setup lang="ts">
import { type ProofKind } from '@/utils/materialKinds'
import { computed } from 'vue'
import ExpenseMaterialGroup from './ExpenseMaterialGroup.vue'
import ExpenseMaterialFile from './ExpenseMaterialFile.vue'
import type { ExpenseItem } from '@/types/expenses'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { PAYMENT_PROOF_THRESHOLD_YUAN, hasCourierInvoice, isCourierExpense, linkedExpenseProofs, missingExpenseMaterials } from '@/utils/expenseProofs'
import { effectiveMaterialDetails } from '@/utils/materialDetails'
import { durableOcrSummary, proofAmountText, type MaterialRecognitionStatus, type MaterialRecovery } from '@/utils/receiptFiles'

const props = withDefaults(defineProps<{
  item: ExpenseItem
  files: ReimbursementDraftFile[]
  disabled: boolean
  editDisabledReason: (file: ReimbursementDraftFile) => string
  sharedActionReason?: { id: string; text: string }
  proofRecognition: (file: ReimbursementDraftFile) => MaterialRecognitionStatus | undefined
  recognitionDisplayFile: (file: ReimbursementDraftFile) => ReimbursementDraftFile
  recovery?: MaterialRecovery
  previewLoading: boolean
  hasItinerarySuggestion?: boolean
  allowPurged?: boolean
  allowPreview?: boolean
}>(), { allowPreview: true, sharedActionReason: undefined, recovery: undefined })
const emit = defineEmits<{
  preview: [file: ReimbursementDraftFile]
  retry: [file: ReimbursementDraftFile, event: MouseEvent]
  reconcile: [event: MouseEvent]
  purpose: [file: ReimbursementDraftFile]
  manage: [kind: ProofKind]
  itinerary: []
}>()
const missing = computed(() => missingExpenseMaterials(props.item, props.files, { allowPurged: props.allowPurged }))
const paymentFiles = computed(() => linkedExpenseProofs(props.item, props.files, 'payment_proof', { allowPurged: props.allowPurged }))
const hotelFiles = computed(() => linkedExpenseProofs(props.item, props.files, 'hotel_bill', { allowPurged: props.allowPurged }))
const receiptFiles = computed(() => linkedExpenseProofs(props.item, props.files, 'other', { allowPurged: props.allowPurged }))
const waybills = computed(() => linkedExpenseProofs(props.item, props.files, 'waybill', { allowPurged: props.allowPurged }))
const canLinkWaybill = computed(() => props.allowPreview && (isCourierExpense(props.item) || waybills.value.length > 0))

function hotelSummary(file: ReimbursementDraftFile): string {
  const details = effectiveMaterialDetails(file)
  const summary = details?.kind === 'hotel_bill' ? [
    details.guest, details.checkIn && `${details.checkIn} 入住`, details.checkOut && `${details.checkOut} 离店`,
    details.nights && `${details.nights} 晚`, details.nightlyRate && `每晚房价 ${proofAmountText(details.nightlyRate)}`,
    details.total && `合计 ${proofAmountText(details.total)}`,
  ].filter(Boolean).join(' · ') : ''
  return summary || (props.allowPreview ? '请预览核对住宿信息。' : '')
}
</script>

<template>
  <div
    class="expense-materials"
    :data-expense-material-id="item.id"
    tabindex="-1"
  >
    <ExpenseMaterialGroup
      v-if="waybills.length || canLinkWaybill"
      label="运单明细"
      :count="waybills.length || undefined"
    >
      <template
        v-if="canLinkWaybill"
        #actions
      >
        <el-button
          class="material-associate-button"
          type="primary"
          plain
          size="small"
          :disabled="disabled"
          @click="emit('manage', 'waybill')"
        >
          关联运单明细
        </el-button>
      </template>
      <p
        v-if="canLinkWaybill && waybills.length && !hasCourierInvoice(item, files)"
        class="field-help"
      >
        请在本笔快递费用添加对应发票，或解除运单关联后重新选择费用。
      </p>
      <p
        v-else-if="canLinkWaybill && !waybills.length"
        class="field-help"
      >
        运单明细可选。
      </p>
      <ExpenseMaterialFile
        v-for="file in waybills"
        :key="file.id"
        :name="file.name"
        :summary="durableOcrSummary(recognitionDisplayFile(file))"
        :inline-actions="allowPreview"
        :preview-available="allowPreview && file.status !== 'PURGED'"
        :preview-loading="previewLoading"
        :shared-action-reason="sharedActionReason"
        :action-reason="canLinkWaybill ? editDisabledReason(file) : ''"
        :recognition="canLinkWaybill ? proofRecognition(file) : undefined"
        :recovery="recovery?.fileId === file.id ? recovery : undefined"
        @preview="emit('preview', file)"
        @retry="emit('retry', file, $event)"
        @reconcile="emit('reconcile', $event)"
      >
        <template
          v-if="canLinkWaybill"
          #actions="{ describedBy }"
        >
          <el-button
            type="primary"
            plain
            size="small"
            :disabled="Boolean(editDisabledReason(file))"
            :aria-describedby="describedBy"
            :title="editDisabledReason(file) || undefined"
            data-testid="edit-reimbursement-material"
            @click="emit('purpose', file)"
          >
            编辑
          </el-button>
        </template>
      </ExpenseMaterialFile>
    </ExpenseMaterialGroup>
    <ExpenseMaterialGroup
      v-if="receiptFiles.length"
      label="票据材料"
      :count="receiptFiles.length"
    >
      <ExpenseMaterialFile
        v-for="file in receiptFiles"
        :key="file.id"
        :name="file.name"
        :preview-available="allowPreview && file.status !== 'PURGED'"
        :preview-loading="previewLoading"
        data-testid="manual-receipt-attached"
        :inline-actions="allowPreview"
        :shared-action-reason="sharedActionReason"
        :action-reason="allowPreview ? editDisabledReason(file) : ''"
        :recovery="recovery?.fileId === file.id ? recovery : undefined"
        @preview="emit('preview', file)"
        @reconcile="emit('reconcile', $event)"
      >
        <template
          v-if="allowPreview"
          #actions="{ describedBy }"
        >
          <el-button
            type="primary"
            plain
            size="small"
            :disabled="Boolean(editDisabledReason(file))"
            :aria-describedby="describedBy"
            :title="editDisabledReason(file) || undefined"
            data-testid="edit-reimbursement-material"
            @click="emit('purpose', file)"
          >
            编辑
          </el-button>
        </template>
      </ExpenseMaterialFile>
    </ExpenseMaterialGroup>
    <ExpenseMaterialGroup
      v-if="item.category === 'lodging' || hotelFiles.length"
      label="住宿明细"
      :count="hotelFiles.length || undefined"
      data-testid="hotel-bill-group"
    >
      <template
        v-if="allowPreview"
        #actions
      >
        <el-button
          class="material-associate-button"
          type="primary"
          plain
          size="small"
          :disabled="disabled"
          @click="emit('manage', 'hotel_bill')"
        >
          关联住宿明细
        </el-button>
      </template>
      <p
        v-if="missing.includes('hotel_bill')"
        class="material-needed"
        data-testid="hotel-bill-needed"
      >
        待补住宿明细 · 每笔住宿必需
      </p>
      <ExpenseMaterialFile
        v-for="file in hotelFiles"
        :key="file.id"
        :name="file.name"
        :preview-available="allowPreview && file.status !== 'PURGED'"
        :preview-loading="previewLoading"
        :summary="hotelSummary(recognitionDisplayFile(file))"
        class="attached-material"
        :inline-actions="allowPreview"
        data-testid="hotel-bill-attached"
        :shared-action-reason="sharedActionReason"
        :action-reason="allowPreview ? editDisabledReason(file) : ''"
        :recognition="allowPreview ? proofRecognition(file) : undefined"
        :recovery="recovery?.fileId === file.id ? recovery : undefined"
        @preview="emit('preview', file)"
        @retry="emit('retry', file, $event)"
        @reconcile="emit('reconcile', $event)"
      >
        <template
          v-if="allowPreview"
          #actions="{ describedBy }"
        >
          <el-button
            type="primary"
            plain
            size="small"
            :disabled="Boolean(editDisabledReason(file))"
            :aria-describedby="describedBy"
            :title="editDisabledReason(file) || undefined"
            data-testid="edit-reimbursement-material"
            @click="emit('purpose', file)"
          >
            编辑
          </el-button>
        </template>
      </ExpenseMaterialFile>
    </ExpenseMaterialGroup>
    <ExpenseMaterialGroup
      v-if="missing.includes('itinerary') && !hasItinerarySuggestion"
      label="行程单"
    >
      <template
        v-if="allowPreview"
        #actions
      >
        <el-button
          class="material-associate-button"
          type="primary"
          plain
          size="small"
          :disabled="disabled"
          @click="emit('itinerary')"
        >
          关联行程单
        </el-button>
      </template>
      <p class="material-needed">
        待补行程单 · 网约车费用
      </p>
    </ExpenseMaterialGroup>
    <ExpenseMaterialGroup
      v-if="missing.includes('payment_proof') || paymentFiles.length"
      label="付款凭证"
      :count="paymentFiles.length || undefined"
      data-testid="payment-proof-group"
    >
      <template
        v-if="allowPreview"
        #actions
      >
        <el-button
          class="material-associate-button"
          type="primary"
          plain
          size="small"
          :disabled="disabled"
          @click="emit('manage', 'payment_proof')"
        >
          关联付款凭证
        </el-button>
      </template>
      <p
        v-if="missing.includes('payment_proof')"
        class="material-needed"
        data-testid="payment-proof-needed"
      >
        待补付款凭证 · 本笔超过 {{ PAYMENT_PROOF_THRESHOLD_YUAN }} 元
      </p>
      <ExpenseMaterialFile
        v-for="file in paymentFiles"
        :key="file.id"
        :name="file.name"
        :summary="durableOcrSummary(recognitionDisplayFile(file))"
        :preview-available="allowPreview && file.status !== 'PURGED'"
        :preview-loading="previewLoading"
        class="attached-material"
        :inline-actions="allowPreview"
        data-testid="payment-proof-attached"
        :shared-action-reason="sharedActionReason"
        :action-reason="allowPreview ? editDisabledReason(file) : ''"
        :recovery="recovery?.fileId === file.id ? recovery : undefined"
        @preview="emit('preview', file)"
        @reconcile="emit('reconcile', $event)"
      >
        <template
          v-if="allowPreview"
          #actions="{ describedBy }"
        >
          <el-button
            type="primary"
            plain
            size="small"
            :disabled="Boolean(editDisabledReason(file))"
            :aria-describedby="describedBy"
            :title="editDisabledReason(file) || undefined"
            data-testid="edit-reimbursement-material"
            @click="emit('purpose', file)"
          >
            编辑
          </el-button>
        </template>
      </ExpenseMaterialFile>
    </ExpenseMaterialGroup>
  </div>
</template>

<style scoped>
.expense-materials { display: grid; gap: 12px; margin-top: 4px; padding-top: 12px; border-top: 1px solid var(--el-border-color-light); outline-offset: 4px; }
.expense-materials:empty { display: none; }
.material-needed { margin: 0; padding: 8px 10px; border-radius: 8px; background: var(--el-color-warning-light-9); color: var(--expense-warning-text-color); font-size: var(--expense-font-size-meta); line-height: 1.6; }
</style>
