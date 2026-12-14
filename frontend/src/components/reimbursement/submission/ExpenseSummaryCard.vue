<script setup lang="ts">
import { shortNotice } from '@/utils/shortNotice'
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { useAuthStore } from '@/stores/auth'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'

const props = withDefaults(defineProps<{
  mobile?: boolean
  readonly?: boolean
  previewOnly?: boolean
  history?: boolean
  previewDisabledReason?: string
  previewDisabledDescriptionId?: string
  previewPending?: boolean
  previewActive?: boolean
  beforePreview?: () => Promise<void>
  openDocumentPreview?: (kind: 'excel' | 'bundle', trigger: HTMLElement | null) => void
}>(), {
  mobile: false,
  readonly: false,
  previewOnly: false,
  previewDisabledReason: '',
  previewDisabledDescriptionId: undefined,
  previewActive: true,
  beforePreview: undefined,
  openDocumentPreview: undefined,
})

const expense = useExpenseStore()
const drafts = useReimbursementDraftStore()
const auth = useAuthStore()
const preparingPreview = ref(false)
const previewFailure = ref('')
const calculationErrorId = useId()
const previewErrorId = useId()
const previewFailureId = useId()
let previewGeneration = 0
let disposed = false
let nativePreviewRequest: AbortController | undefined
watch([() => drafts.currentDraft?.id, () => auth.status, () => auth.session?.user.userId,
  () => auth.session?.selectedDepartment?.id, () => auth.session?.selectedDepartment?.name,
  () => auth.session?.csrfToken], () => {
  previewGeneration++
  nativePreviewRequest?.abort()
  preparingPreview.value = false
  previewFailure.value = ''
}, { flush: 'sync' })
onBeforeUnmount(() => {
  disposed = true
  previewGeneration++
  nativePreviewRequest?.abort()
})
const summaryCalculationError = computed(() => {
  if (props.readonly) return ''
  const error = expense.expenseLimitError || expense.itemReadinessError || expense.calculationError
  return error === expense.policyInputError ? '' : error
})

const previewBlock = computed(() => {
  if (!drafts.currentDraft) return { reason: '正在准备报销表单', pending: true }
  if (!props.readonly && expense.expenseLimitError) return { reason: expense.expenseLimitError }
  if (props.previewDisabledReason) return { reason: props.previewDisabledReason, pending: props.previewPending }
  if (!props.readonly && expense.subsidyCalculationReason) return { reason: expense.subsidyCalculationReason }
  if (drafts.pendingMutations > 0 && !props.beforePreview) return { reason: '请等待内容保存完成', pending: true }
  return { reason: '' }
})
const disabledReason = computed(() => previewBlock.value.reason)
const sharedPreviewDescription = computed(() => disabledReason.value === props.previewDisabledReason
  ? props.previewDisabledDescriptionId : undefined)
const previewError = computed(() => {
  const reason = disabledReason.value
  if (!reason || sharedPreviewDescription.value || (!props.previewOnly && reason === summaryCalculationError.value)) return ''
  return reason
})
const previewDescription = computed(() => disabledReason.value
  ? sharedPreviewDescription.value || (previewError.value ? previewErrorId : calculationErrorId)
  : (previewFailure.value ? previewFailureId : undefined))
async function openPreview(event: MouseEvent, kind: 'excel' | 'bundle' = 'excel'): Promise<void> {
  if (!props.previewActive || preparingPreview.value || drafts.downloadingPreview) return
  if (disabledReason.value) {
    shortNotice.warning(disabledReason.value)
    return
  }
  const trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  const generation = previewGeneration
  const acceptsPreview = () => !disposed && generation === previewGeneration
  preparingPreview.value = true
  let openingPreview = false
  let request: AbortController | undefined
  try {
    await props.beforePreview?.()
    if (!acceptsPreview() || !props.previewActive) return
    if (props.openDocumentPreview) {
      props.openDocumentPreview(kind, trigger)
      return
    }
    openingPreview = true
    if (props.mobile) {
      request = new AbortController()
      nativePreviewRequest = request
      await drafts.openExcelPreviewInDingTalk(props.history, request.signal)
    } else {
      if (props.history) await drafts.downloadExcelPreview(true)
      else await drafts.downloadExcelPreview()
    }
    if (acceptsPreview() && !request?.signal.aborted) {
      previewFailure.value = ''
      shortNotice.success(props.mobile ? '已在钉钉中打开 Excel 预览' : '已生成报销单 Excel 预览')
    }
  } catch (error) {
    if (!acceptsPreview() || request?.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
    if (!openingPreview) {
      previewFailure.value = ''
      return
    }
    previewFailure.value = drafts.mutationError
      || (error instanceof Error && error.message ? error.message : 'Excel 预览生成失败，请重试')
    if (drafts.mutationError === previewFailure.value && !drafts.revisionConflict) drafts.mutationError = ''
  } finally {
    if (request && nativePreviewRequest === request) nativePreviewRequest = undefined
    if (acceptsPreview()) preparingPreview.value = false
  }
}
</script>

<template>
  <el-card
    shadow="never"
    class="content-card summary-card"
    :class="{ 'summary-card--preview-only': props.previewOnly }"
  >
    <div
      v-if="!props.previewOnly"
      v-loading="expense.calculating"
      role="group"
      aria-label="费用汇总"
      :aria-busy="expense.calculating"
    >
      <div
        class="totals-grid"
        :class="{ 'totals-grid--general': expense.generalMode, 'totals-grid--mobile': props.mobile }"
      >
        <div><span>票据金额</span><strong>{{ expense.displayExpenseTotal === null ? '超出上限' : `¥${expense.displayExpenseTotal}` }}</strong></div>
        <div v-if="!expense.generalMode">
          <span>出差补助</span><strong>{{ expense.pendingTotalLabel || `¥${expense.displaySubsidyTotal}` }}</strong>
        </div>
        <div><span>票据张数</span><strong>{{ expense.displayReceiptCount }} 张</strong></div>
        <div class="grand-total">
          <span>合计</span><strong>{{ expense.displayTotalLabel }}</strong>
        </div>
      </div>
    </div>
    <ActionableAlert
      v-if="!props.previewOnly && summaryCalculationError"
      class="summary-calculation-error"
      :message="summaryCalculationError"
      :message-id="calculationErrorId"
      :omit-retry-hint="!expense.itemReadinessError"
    >
      <template
        v-if="!expense.itemReadinessError"
        #actions
      >
        <el-button
          type="primary"
          link
          :loading="expense.calculating"
          @click="expense.refreshCalculations()"
        >
          重新计算
        </el-button>
      </template>
    </ActionableAlert>
    <div
      v-if="!props.openDocumentPreview || previewError"
      class="excel-download-action"
    >
      <el-button
        v-if="!props.openDocumentPreview"
        :loading="preparingPreview || drafts.downloadingPreview"
        :disabled="Boolean(disabledReason)"
        :aria-describedby="previewDescription"
        :data-testid="props.mobile ? 'mobile-excel-preview-button' : undefined"
        @click="openPreview"
      >
        {{ previewFailure ? '重试预览' : (props.mobile ? '打开 Excel' : '预览 Excel') }}
      </el-button>
      <p
        v-if="previewError"
        :id="previewErrorId"
        :class="previewBlock.pending ? 'field-help excel-preview-help excel-preview-pending' : 'field-error'"
      >
        <RequestErrorMessage
          :message="previewError"
          inline
        />
      </p>
    </div>
    <ActionableAlert
      v-if="previewFailure && !props.openDocumentPreview"
      :message="previewFailure"
      :message-id="previewFailureId"
      omit-retry-hint
      class="summary-calculation-error excel-preview-failure"
    />
    <slot
      name="submission"
      :open-preview="openPreview"
      :preview-disabled="Boolean(disabledReason)"
      :preview-busy="preparingPreview || drafts.downloadingPreview"
      :preview-description="previewDescription"
    />
  </el-card>
</template>

<style scoped>
.summary-calculation-error { margin-top: 16px; border-radius: 10px; }
.totals-grid {
  --totals-columns: 4;
  --totals-gap: 12px;
  display: flex;
  flex-wrap: wrap;
  gap: var(--totals-gap);
}
.totals-grid > div {
  flex: 1 0 calc((100% - (var(--totals-columns) - 1) * var(--totals-gap)) / var(--totals-columns));
  min-inline-size: min-content;
  display: grid;
  gap: 8px;
  padding: 14px;
  border-radius: 10px;
  background: var(--expense-panel-background);
}
.totals-grid span { color: var(--expense-supporting-text-color); font-size: var(--expense-font-size-supporting); }
.totals-grid strong { font-size: 18px; white-space: nowrap; }
.totals-grid .grand-total { background: var(--el-color-primary-light-9); color: var(--expense-amount-color); }
.totals-grid--general { --totals-columns: 3; }
.totals-grid--mobile { --totals-columns: 2; }
.totals-grid--general.totals-grid--mobile .grand-total { flex-basis: 100%; }

@media (max-width: 600px) {
  .totals-grid:not(.totals-grid--general, .totals-grid--mobile) { --totals-columns: 1; }
  .totals-grid--general { --totals-columns: 2; }
  .totals-grid--general .grand-total { flex-basis: 100%; }
}
.summary-card--preview-only { margin: 0; border: 0; border-radius: 0; background: transparent; overflow: visible; }
.summary-card.summary-card--preview-only :deep(.el-card__body) { padding: 0; }
.summary-card--preview-only .excel-download-action { margin: 0; justify-items: start; }
.summary-card--preview-only .excel-download-action :deep(.el-button) { min-width: 132px; width: auto; }
.summary-card--preview-only .field-error { margin: 6px 0 0; }
.excel-preview-help {
  max-width: 520px;
  text-align: right;
}
.excel-preview-pending { color: var(--expense-info-text-color); }

@media (max-width: 600px) {
  .excel-preview-help {
    text-align: left;
  }
}
</style>
