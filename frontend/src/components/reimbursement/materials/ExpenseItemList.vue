<script setup lang="ts">
import { type ProofKind } from '@/utils/materialKinds'
import { computed, nextTick, ref, watch } from 'vue'
import ExpenseItemActions from '../ExpenseItemActions.vue'
import ExpenseItemCategory from '../ExpenseItemCategory.vue'
import ExpenseItemMaterials from '../ExpenseItemMaterials.vue'
import ExpenseReviewHints from '../ExpenseReviewHints.vue'
import { expenseReviewHints, type ExpenseReviewField } from '@/utils/expenseReview'
import type { ExpenseMaterials } from './useExpenseMaterials'
import { useExpenseStore } from '@/stores/expense'
import type { ExpenseItem } from '@/types/expenses'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { type MaterialRecovery } from '@/utils/receiptFiles'
import { materialSubmissionBlockReason, missingExpenseMaterials } from '@/utils/expenseProofs'
import { itineraryConfirmationWarnings, suggestItineraries } from '@/utils/itineraryMatching'
import { moneyToCents } from '@/utils/money'
import { shortNotice } from '@/utils/shortNotice'
import { type MaterialRecognitionDisplay } from './useMaterialRecognition'
import { useExpenseCategories } from './useExpenseCategories'
import { expenseEditTarget } from './expenseMaterialFocus'

const props = defineProps<{
  readonly: boolean
  mobile: boolean
  submitted: boolean
  materials: ExpenseMaterials
  status: Omit<MaterialRecognitionDisplay, 'hasError'>
  recovery?: MaterialRecovery & { itemId: string }
  allowPurged: boolean
  sharedActionReason?: { id: string; text: string }
  disabledReason: string
  inlineCategoryDisabled: boolean
  batchActive: boolean
  previewLoading: boolean
}>()
const emit = defineEmits<{
  'refresh-draft': [event: MouseEvent]
  preview: [file: ReimbursementDraftFile]
  purpose: [file: ReimbursementDraftFile, itemId: string]
  retry: [file: ReimbursementDraftFile, event: MouseEvent, itemId: string]
  edit: [item: ExpenseItem]
  delete: [id: string]
  manage: [item: ExpenseItem, kind: ProofKind]
  itinerary: [item: ExpenseItem]
}>()
const expense = useExpenseStore()
const list = ref<HTMLElement>()
const narrow = ref(false)
// Use the card body's content width, just like the other material rows.
watch(() => props.mobile ? null : list.value?.parentElement, (container, _, onCleanup) => {
  if (!container || typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(([entry]) => {
    const width = entry?.contentRect.width
    if (!width) return
    const useCards = width < 765
    if (narrow.value === useCards) return
    const active = document.activeElement
    const row = list.value?.contains(active) ? active?.closest('tr, .expense-mobile-card') : null
    const id = row?.querySelector<HTMLElement>('[data-expense-focus-id]')?.dataset.expenseFocusId
    const category = Boolean(active?.closest('.expense-category-select'))
    narrow.value = useCards
    if (id) void nextTick(() => {
      if (document.activeElement === document.body) expenseEditTarget(id, container, category)?.focus({ preventScroll: true })
    })
  })
  observer.observe(container)
  onCleanup(() => observer.disconnect())
}, { flush: 'post' })

const { expenseCategoryOptions, expenseCategoryName, categoryOptionsLoading, expenseCategoryLabel } = useExpenseCategories()
const {
  materialEditDisabledReason, materialDeleteDisabledReason, isDurableRecognitionRunning,
  canRetryDurableRecognition, durableFileError, isRetryingDurableRecognition, recognitionDisplayFile,
} = props.status
const { files: durableFiles, source: durableFileByItemId } = props.materials
const reviewHintsById = computed(() => new Map(expense.items.map(item => [item.id, expenseReviewHints(item, durableFiles.value)])))
function reviewHintsFor(item: ExpenseItem, field: ExpenseReviewField) {
  return (reviewHintsById.value.get(item.id) ?? []).filter(hint => hint.field === field)
}

function changeItemCategory(itemId: string, value: unknown): void {
  if (props.inlineCategoryDisabled || typeof value !== 'string') return
  try {
    expense.changeItemCategory(itemId, value)
  } catch (error) {
    shortNotice.error(error instanceof Error ? error.message : `${expenseCategoryLabel.value}修改失败`)
  }
}

function itemDeleteDisabledReason(itemId: string): string {
  const file = durableFileByItemId(itemId)
  return file ? materialDeleteDisabledReason(file) : ''
}

function itemSourceMaterial(itemId: string) {
  const file = durableFileByItemId(itemId)
  return file && { file, error: durableFileError(file), retryable: canRetryDurableRecognition(file) }
}

function itemRecognitionState(itemId: string) {
  const file = durableFileByItemId(itemId)
  return {
    retryable: canRetryDurableRecognition(file),
    retrying: isRetryingDurableRecognition(file),
  }
}

function itemRecognitionStatus(item: ExpenseItem): string | null {
  const file = durableFileByItemId(item.id)
  if (!isDurableRecognitionRunning(file)) return null
  return isRetryingDurableRecognition(file) ? '重新识别中' : '识别中'
}

function linkedProofRecognition(file: ReimbursementDraftFile) {
  const retrying = isRetryingDurableRecognition(file)
  if (!retrying && !canRetryDurableRecognition(file)) return undefined
  return {
    retrying,
    error: durableFileError(file)
      || (file.ocrStatus === 'FAILED' ? '材料识别未完成，请重新识别' : ''),
  }
}

function durableSubmissionBlockReason(file: ReimbursementDraftFile): string {
  return materialSubmissionBlockReason(file, expense.items, expense.dismissedOcrFileIds, durableFiles.value)
}

function mobileItemAttentionLabel(item: ExpenseItem): string {
  const source = durableFileByItemId(item.id)
  const hints = reviewHintsById.value.get(item.id) ?? []
  if (!item.date || !item.displayDate.trim() || !item.description.trim()
    || (expense.generalMode && !item.subjectValue)
    || moneyToCents(item.amount) === null
    || hints.some(hint => ['MISSING_DATE', 'MISSING_AMOUNT', 'MISSING_DESCRIPTION'].includes(hint.code))
    || missingExpenseMaterials(item, durableFiles.value, { allowPurged: props.submitted }).length
    || (source && !props.submitted && durableSubmissionBlockReason(source))) return '待处理'
  return moneyToCents(item.amount) === 0 || hints.length || durableFileError(source) ? '请留意' : ''
}

function suggestionFor(item: ExpenseItem) {
  return props.materials.suggestion(item.sourceFileId)
}

function confirmItinerarySuggestion(item: ExpenseItem): void {
  if (props.disabledReason) return
  // Re-evaluate current evidence at click time, never apply a stale proposal.
  const suggestion = suggestItineraries(expense.items, durableFiles.value).find((entry) => entry.sourceFileId === item.sourceFileId)
  if (!suggestion || item.itineraryFileIds?.length || item.itineraryAutoMatchDisabled) return
  item.transportType = suggestion.transportType
  item.requiresItinerary = true
  item.itineraryFileIds = [suggestion.itineraryFileId]
  item.itineraryAutoMatchDisabled = true
  Object.assign(item, suggestion.fill)
  item.warnings = itineraryConfirmationWarnings(item, durableFiles.value)
  shortNotice.success('已关联行程单')
}

function previewSuggestedItinerary(item: ExpenseItem): void {
  const file = durableFiles.value.find((entry) => entry.id === suggestionFor(item)?.itineraryFileId)
  if (file) emit('preview', file)
}

function materialProps(item: ExpenseItem) {
  return {
    item, files: durableFiles.value, source: itemSourceMaterial(item.id),
    recovery: props.recovery?.itemId === item.id ? props.recovery : undefined,
    itineraryHints: reviewHintsFor(item, 'itinerary'), suggestion: suggestionFor(item),
    editDisabledReason: materialEditDisabledReason, sharedActionReason: props.sharedActionReason,
    proofRecognition: linkedProofRecognition, recognitionDisplayFile,
    submitted: props.submitted, allowPurged: props.allowPurged,
    disabled: Boolean(props.disabledReason), previewLoading: props.previewLoading,
  }
}

function materialActions(item: ExpenseItem) {
  return {
    'preview-source': () => {
      const file = durableFileByItemId(item.id)
      if (file) emit('preview', file)
    },
    'change-source-purpose': () => {
      const file = durableFileByItemId(item.id)
      if (file) emit('purpose', file, item.id)
    },
    'confirm-itinerary-suggestion': () => confirmItinerarySuggestion(item),
    'preview-itinerary-suggestion': () => previewSuggestedItinerary(item),
    preview: (file: ReimbursementDraftFile) => emit('preview', file),
    retry: (file: ReimbursementDraftFile, event: MouseEvent) => emit('retry', file, event, item.id),
    reconcile: (event: MouseEvent) => emit('refresh-draft', event),
    purpose: (file: ReimbursementDraftFile) => emit('purpose', file, item.id),
    manage: (kind: ProofKind) => emit('manage', item, kind),
    itinerary: () => emit('itinerary', item),
  }
}

function retryItemRecognition(id: string, event: MouseEvent): void {
  if (props.readonly) return
  const file = durableFileByItemId(id)
  if (file) emit('retry', file, event, id)
}
</script>

<template>
  <table
    v-if="!props.mobile && !narrow && expense.items.length > 0"
    ref="list"
    class="expense-table"
    aria-label="费用明细"
  >
    <colgroup>
      <col class="expense-category-column">
      <col class="expense-date-column">
      <col>
      <col class="expense-amount-column">
      <col
        v-if="!props.submitted"
        class="expense-actions-column"
      >
    </colgroup>
    <thead>
      <tr>
        <th scope="col">
          类型
        </th>
        <th scope="col">
          日期
        </th>
        <th scope="col">
          说明
        </th>
        <th
          scope="col"
          class="expense-amount-cell"
        >
          金额 / 张数
        </th>
        <th
          v-if="!props.submitted"
          scope="col"
          class="expense-actions-cell"
        >
          操作
        </th>
      </tr>
    </thead>
    <tbody>
      <tr
        v-for="item in expense.sortedItems"
        :key="item.id"
        class="expense-table-row"
      >
        <td>
          <ExpenseItemCategory
            :item="item"
            :label="expenseCategoryLabel"
            :name="expenseCategoryName(item)"
            :options="expenseCategoryOptions"
            :general-mode="expense.generalMode"
            :readonly="props.readonly"
            :disabled="inlineCategoryDisabled"
            :loading="categoryOptionsLoading"
            :recognition="itemRecognitionStatus(item)"
            :hints="reviewHintsFor(item, 'category')"
            @change="changeItemCategory(item.id, $event)"
          />
        </td>
        <td>
          <span class="expense-date">{{ item.displayDate || '待补充' }}</span>
          <ExpenseReviewHints
            :hints="reviewHintsFor(item, 'date')"
            field="date"
          />
        </td>
        <td>
          <div
            v-if="item.description.trim()"
            class="expense-item-card__description"
            :data-expense-focus-id="item.id"
            tabindex="-1"
          >
            {{ item.description.trim() }}
          </div>
          <div
            v-else
            class="expense-item-card__description expense-item-card__description--empty"
            :data-expense-focus-id="item.id"
            tabindex="-1"
          >
            暂无说明
          </div>
          <ExpenseReviewHints
            :hints="reviewHintsFor(item, 'description')"
            field="description"
          />
          <ExpenseItemMaterials
            v-bind="materialProps(item)"
            v-on="materialActions(item)"
          />
        </td>
        <td class="expense-amount-cell">
          <div class="expense-summary-cell">
            <strong>{{ item.amount ? `¥${item.amount}` : '金额待补充' }}</strong>
            <span>{{ item.receiptCount }} 张</span>
            <div
              v-if="moneyToCents(item.amount) === 0"
              class="ocr-warning"
              data-testid="zero-amount-warning"
            >
              金额为 0，请核实原票据
            </div>
            <ExpenseReviewHints
              :hints="reviewHintsFor(item, 'amount')"
              field="amount"
            />
          </div>
        </td>
        <td
          v-if="!props.submitted"
          class="expense-actions-cell"
        >
          <ExpenseItemActions
            :readonly="props.readonly"
            :batch-active="batchActive"
            :disabled-reason="disabledReason"
            :delete-disabled-reason="itemDeleteDisabledReason(item.id)"
            :recognition="itemRecognitionState(item.id)"
            @edit="emit('edit', item)"
            @delete="emit('delete', item.id)"
            @retry="retryItemRecognition(item.id, $event)"
          />
        </td>
      </tr>
    </tbody>
  </table>
  <div
    v-else-if="expense.items.length > 0"
    ref="list"
    class="expense-mobile-list expense-item-list"
    data-presentation="mobile"
  >
    <article
      v-for="item in expense.sortedItems"
      :key="item.id"
      class="expense-mobile-card expense-item-card"
    >
      <header class="mobile-expense-heading expense-item-card__header">
        <ExpenseItemCategory
          :item="item"
          :label="expenseCategoryLabel"
          :name="expenseCategoryName(item)"
          :options="expenseCategoryOptions"
          :general-mode="expense.generalMode"
          :readonly="props.readonly"
          :disabled="inlineCategoryDisabled"
          :loading="categoryOptionsLoading"
          :recognition="itemRecognitionStatus(item)"
          :hints="reviewHintsFor(item, 'category')"
          card-layout
          @change="changeItemCategory(item.id, $event)"
        >
          <template #attention>
            <el-tag
              v-if="mobileItemAttentionLabel(item)"
              size="small"
              type="warning"
            >
              {{ mobileItemAttentionLabel(item) }}
            </el-tag>
          </template>
        </ExpenseItemCategory>
        <div class="mobile-expense-amount-group">
          <span class="mobile-expense-amount">{{ item.amount ? `¥${item.amount}` : '金额待补充' }}</span>
          <ExpenseReviewHints
            :hints="reviewHintsFor(item, 'amount')"
            field="amount"
          />
        </div>
        <div class="mobile-expense-meta">
          <span class="expense-date">{{ item.displayDate || '日期待补充' }}</span> · {{ item.receiptCount }} 张
          <ExpenseReviewHints
            :hints="reviewHintsFor(item, 'date')"
            field="date"
          />
        </div>
      </header>
      <p
        v-if="item.description.trim()"
        class="expense-item-card__description"
        :data-expense-focus-id="item.id"
        tabindex="-1"
      >
        {{ item.description.trim() }}
      </p>
      <p
        v-else
        class="expense-item-card__description expense-item-card__description--empty"
        :data-expense-focus-id="item.id"
        tabindex="-1"
      >
        暂无说明
      </p>
      <p
        v-if="moneyToCents(item.amount) === 0"
        class="expense-item-card__notice"
        data-testid="zero-amount-warning"
      >
        金额为 0，请核实原票据
      </p>
      <ExpenseReviewHints
        :hints="reviewHintsFor(item, 'description')"
        field="description"
      />
      <ExpenseItemMaterials
        v-bind="materialProps(item)"
        card-layout
        v-on="materialActions(item)"
      />
      <ExpenseItemActions
        v-if="!props.submitted"
        card-layout
        :readonly="props.readonly"
        :batch-active="batchActive"
        :disabled-reason="disabledReason"
        :delete-disabled-reason="itemDeleteDisabledReason(item.id)"
        :recognition="itemRecognitionState(item.id)"
        @edit="emit('edit', item)"
        @delete="emit('delete', item.id)"
        @retry="retryItemRecognition(item.id, $event)"
      />
    </article>
  </div>
</template>

<style scoped>
.reimbursement-card--submitted .expense-table:first-child,
.reimbursement-card--submitted .expense-mobile-list:first-child { margin-top: 0; }
.expense-table {
  width: 100%;
  margin-top: 12px;
  table-layout: fixed;
  border-spacing: 0;
  color: var(--el-text-color-regular);
  font-size: var(--expense-font-size-body);
  line-height: 23px;
}
.expense-category-column { width: 144px; }
.expense-date-column, .expense-amount-column { width: 120px; }
.expense-actions-column { width: 145px; }
.expense-table :is(th, td) {
  padding: 8px 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  vertical-align: top;
  text-align: left;
  overflow-wrap: anywhere;
  background-color: var(--el-fill-color-blank);
}
.expense-table th { font-weight: 600; color: var(--el-text-color-secondary); }
.expense-table td { padding-block: 6px; }
.expense-table .expense-amount-cell { text-align: right; }
.expense-actions-cell { position: sticky; right: 0; }
.expense-table-row > td { transition: background-color .25s; }
.expense-table-row:hover > td {
  --expense-reference-color: var(--expense-reference-on-tint);
  background-color: var(--el-fill-color-light);
}
.expense-summary-cell {
  display: grid;
  justify-items: end;
  gap: 5px;
  white-space: normal;
}
.expense-summary-cell > strong {
  color: var(--expense-amount-color);
  font-size: var(--expense-font-size-emphasis);
}
.expense-summary-cell > span {
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
  white-space: nowrap;
}
.expense-summary-cell .receipt-meta { max-width: 150px; line-height: 1.45; }
.expense-summary-cell .field-error { display: block; margin-top: 3px; }
.expense-section-heading + :is(.expense-table, .expense-mobile-list),
.expense-section-heading + .expense-table + .expense-mobile-list { margin-top: 8px; }
.expense-section-heading + .expense-mobile-list,
.expense-section-heading + .expense-table + .expense-mobile-list {
  padding: 0;
  border: 0;
  background: transparent;
}
.expense-item-card__description {
  color: var(--el-text-color-primary);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.expense-item-card__description--empty {
  color: var(--expense-supporting-text-color);
}
.expense-item-card__materials--desktop {
  display: grid;
  gap: 4px;
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px solid var(--el-border-color-lighter);
}
.expense-item-card__materials--desktop :deep(.expense-material-group) { gap: 4px; }
.expense-item-card__materials--desktop :deep(.expense-material-group + .expense-material-group) { padding-top: 6px; }
.expense-item-card__materials--desktop :deep(.expense-source-materials) {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
}
.expense-item-card__materials--desktop :deep(.expense-source-materials .expense-material-file) { flex: 1 1 200px; }
.expense-item-card__materials--desktop :deep(.expense-material-file) {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px 8px;
}
.expense-item-card__materials--desktop :deep(.expense-material-file + .expense-material-file) { padding-top: 4px; }
.expense-item-card__materials--desktop :deep(.material-actions) { flex: none; gap: 4px 6px; margin-left: auto; justify-content: flex-end; }
.expense-item-card__materials :deep(.material-associate-button) { inline-size: 8em; }
.expense-item-card__materials--desktop :deep(.expense-material-group__actions) { margin-left: auto; justify-content: flex-end; }
.expense-item-card__materials--desktop :deep(.linked-proof-summary) { flex-basis: 100%; order: 1; }
.expense-item-card__materials--desktop :deep(.expense-materials) { gap: 6px; margin-top: 0; padding-top: 6px; }
.expense-item-card__materials--desktop > :deep(.expense-materials:first-child) { padding-top: 0; border-top: 0; }
.expense-mobile-list {
  display: grid;
  gap: 12px;
  margin-top: 12px;
  padding: 14px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 14px;
  background: var(--expense-list-background);
}
.expense-mobile-list .expense-mobile-card {
  padding: 14px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 12px;
  background: var(--el-color-white);
  box-shadow: 0 2px 8px rgba(var(--expense-ink-rgb), 0.04);
}
.expense-mobile-list .mobile-expense-heading {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 4px 12px;
}
.expense-mobile-list .mobile-expense-amount-group { min-width: 0; text-align: right; }
.expense-mobile-list .mobile-expense-amount-group :deep(.expense-review-hints) { max-width: 150px; }
.expense-mobile-list .mobile-expense-amount {
  color: var(--expense-amount-color);
  font-size: 18px;
  font-weight: 700;
  white-space: nowrap;
}
.expense-mobile-list .expense-mobile-card p {
  margin: 8px 0 0;
  color: var(--expense-supporting-text-color);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.expense-mobile-list .mobile-expense-meta {
  grid-column: 1 / -1;
  margin-top: 2px;
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
}
.expense-mobile-list .expense-item-card__description {
  margin-top: 12px;
  color: var(--el-text-color-regular);
}
.expense-mobile-list .expense-item-card__notice {
  padding: 9px 11px;
  border-radius: 8px;
  background: var(--el-color-warning-light-9);
  color: var(--expense-warning-text-color);
  font-size: var(--expense-font-size-supporting);
}
.expense-mobile-list .expense-item-card__materials {
  --expense-reference-color: var(--expense-reference-on-tint);
  display: grid;
  gap: 9px;
  margin-top: 13px;
  padding: 11px 12px;
  border-radius: 10px;
  background: var(--expense-panel-background);
}
.expense-mobile-list .expense-item-card__materials :deep(.expense-material-group__title strong) {
  color: var(--expense-emphasis-text-color);
  font-size: var(--expense-font-size-supporting);
}
.expense-mobile-list .expense-item-card__materials :deep(.el-button) {
  margin-left: 0;
  min-height: 34px;
  padding-inline: 10px;
}
.reimbursement-card--mobile .expense-item-card__materials :deep(:is(.material-associate-button, .material-actions .el-button)) {
  min-height: 40px;
  padding-inline: 12px;
  font-size: var(--expense-font-size-body);
}
.reimbursement-card--mobile .expense-item-card__materials :deep(.material-associate-button) { inline-size: 112px; }
.expense-date { white-space: nowrap; }
</style>
