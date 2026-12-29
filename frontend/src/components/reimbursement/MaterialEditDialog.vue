<script setup lang="ts">
import { attachmentKindLabels } from '@/utils/materialKinds'
import { computed, nextTick, ref, useId, watch } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import { vDescribeFieldInputs } from '@/components/describeFieldInputs'
import PendingActionButton from '@/components/PendingActionButton.vue'
import type { MaterialEdits } from '@/types/materialDetails'
import { isItineraryOcrResult } from '@/types/receipts'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { requiresSinglePageInvoice } from '@/utils/expenseProofs'
import { materialFieldError, materialForm, materialFormEdits, materialForms, materialPurpose, type MaterialField, type MaterialForm, type MaterialPurpose } from '@/utils/materialDetails'
import ExpenseReceiptReviewLayout from './ExpenseReceiptReviewLayout.vue'
import MaterialMetadataFields from './MaterialMetadataFields.vue'

const props = defineProps<{
  file: ReimbursementDraftFile | null
  mobile: boolean
  disabled: boolean
  saving: boolean
  linkedCount: number
  unlinkable: boolean
  error?: string
}>()
const emit = defineEmits<{
  save: [value: { purpose: MaterialPurpose; materialEdits?: MaterialEdits }]
  unlink: []
  dismissError: []
  closed: []
}>()
const visible = defineModel<boolean>({ required: true })
const purpose = ref<MaterialPurpose>('other')
const purposeHintId = useId()
const expensePurposeDisabled = computed(() => {
  const file = props.file
  if (!file) return false
  if (requiresSinglePageInvoice(file)) return true
  return file.mediaType === 'application/pdf' && ((file.materialClassification?.pageCount ?? 0) > 1
    || (isItineraryOcrResult(file.ocrResult) && file.ocrResult.pageCount > 1))
})
const saveDisabled = computed(() => props.disabled || (purpose.value === 'expense' && expensePurposeDisabled.value))
const form = ref<MaterialForm>({ fields: {}, rows: [] })
const attemptedSave = ref(false)
const activeWaybillRow = ref<number | null>(null)
const content = ref<HTMLElement>()
const layout = ref<InstanceType<typeof ExpenseReceiptReviewLayout>>()
const saveButton = ref<InstanceType<typeof PendingActionButton>>()
let baseline: MaterialForm = { fields: {}, rows: [] }
const schema = computed(() => purpose.value === 'other' ? undefined : materialForms[purpose.value])
const edits = computed(() => materialFormEdits(purpose.value, form.value, baseline))

function fieldErrors(fields: readonly MaterialField[], values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(fields.flatMap(field => {
    const error = materialFieldError(field, values[field.key])
    return error ? [[field.key, error]] : []
  }))
}

const fieldProblems = computed(() => {
  if (!attemptedSave.value) return {}
  const fields = form.value.fields
  const patch = edits.value
  const problems = fieldErrors(schema.value?.fields.filter(field => Object.hasOwn(patch ?? {}, field.key)) ?? [], fields)
  if (patch?.kind === 'hotel_bill' && ('checkIn' in patch || 'checkOut' in patch)
    && !problems.checkIn && !problems.checkOut && fields.checkIn && fields.checkOut
    && fields.checkOut.trim() < fields.checkIn.trim()) {
    problems.checkOut = '离店日期不能早于入住日期'
  }
  if (patch?.kind === 'itinerary' && ('startDate' in patch || 'endDate' in patch)
    && !problems.startDate && !problems.endDate && fields.startDate?.trim() && fields.endDate?.trim()
    && fields.endDate.trim() < fields.startDate.trim()) {
    problems.endDate = '结束日期不能早于开始日期'
  }
  return problems
})
const rowProblems = computed(() => {
  const list = schema.value?.list
  return attemptedSave.value && list && Object.hasOwn(edits.value ?? {}, list.key)
    ? form.value.rows.map(row => fieldErrors(list.fields, row)) : []
})

function loadForm(): void {
  const file = props.file
  if (!file) return
  activeWaybillRow.value = null
  baseline = materialForm(purpose.value, file)
  form.value = materialForm(purpose.value, file)
}

watch(() => [visible.value, props.file?.id] as const, ([open]) => {
  if (!open || !props.file) return
  attemptedSave.value = false
  purpose.value = materialPurpose(props.file)
  loadForm()
})
watch(purpose, loadForm, { flush: 'sync' })

function addRow(): void {
  const list = schema.value?.list
  if (!list || form.value.rows.length >= list.limit) return
  form.value.rows.push(Object.fromEntries(list.fields.map(field => [field.key, ''])))
  if (purpose.value === 'waybill') activeWaybillRow.value = form.value.rows.length - 1
}

function removeRow(index: number): void {
  form.value.rows.splice(index, 1)
  activeWaybillRow.value = null
}

function waybillRowSummary(row: Record<string, string>): string {
  return [row.date, [row.senderCity, row.recipientCity].filter(Boolean).join(' → '), row.amount]
    .filter(Boolean).join(' · ')
}

function save(): void {
  if (!props.file || saveDisabled.value) return
  attemptedSave.value = true
  const badRow = rowProblems.value.findIndex(row => Object.keys(row).length)
  if (Object.keys(fieldProblems.value).length || badRow !== -1) {
    if (purpose.value === 'waybill' && badRow !== -1) activeWaybillRow.value = badRow
    layout.value?.showForm()
    void nextTick(() => {
      const input = content.value?.querySelector<HTMLElement>('.el-form-item.is-error input')
      input?.focus()
    })
    return
  }
  emit('save', { purpose: purpose.value, materialEdits: edits.value })
}

function dismissError(event: MouseEvent): void {
  if (document.activeElement === event.currentTarget) saveButton.value?.focus()
  emit('dismissError')
}
</script>

<template>
  <el-dialog
    v-model="visible"
    title="编辑"
    width="min(960px, calc(100% - 24px))"
    align-center
    class="material-review-dialog"
    body-class="material-review-dialog__body"
    data-testid="material-edit-dialog"
    @closed="emit('closed')"
  >
    <div
      v-if="visible && file"
      ref="content"
      class="material-edit-content"
    >
      <p
        class="material-edit-filename"
        data-testid="material-edit-filename"
      >
        {{ file.name }}
      </p>
      <ExpenseReceiptReviewLayout
        ref="layout"
        enabled
        :mobile="mobile"
        receipt-label="原件"
        form-label="材料信息"
      >
        <template #receipt>
          <slot name="original" />
        </template>
        <el-form
          label-position="top"
          class="material-edit-form"
          :disabled="disabled"
          @submit.prevent="save"
        >
          <p
            v-if="linkedCount"
            class="field-help"
          >
            已关联 {{ linkedCount }} 笔费用
          </p>
          <el-form-item
            v-describe-field-inputs.hint="expensePurposeDisabled ? purposeHintId : undefined"
            label="材料用途"
          >
            <el-select
              v-model="purpose"
              aria-label="材料用途"
              class="full-width"
            >
              <el-option
                value="expense"
                label="票据（生成费用明细）"
                :disabled="expensePurposeDisabled"
              />
              <el-option
                v-for="(label, kind) in attachmentKindLabels"
                :key="kind"
                :value="kind"
                :label="label"
              />
            </el-select>
            <p
              v-if="expensePurposeDisabled"
              :id="purposeHintId"
              class="field-help"
            >
              如需用作票据，请拆分为单页 PDF 后上传。
            </p>
          </el-form-item>
          <p
            v-if="linkedCount && purpose !== materialPurpose(file)"
            class="field-help"
          >
            {{ file.role === 'EXPENSE_SOURCE'
              ? '更改用途会移除对应的费用明细，但会保留原文件。'
              : '更改用途会解除此文件与费用的关联，原文件会保留。' }}
          </p>
          <template v-if="schema">
            <MaterialMetadataFields
              v-model="form.fields"
              :fields="schema.fields"
              :errors="fieldProblems"
            />
            <p
              v-if="purpose === 'itinerary'"
              class="field-help"
            >
              自动匹配和核对提示依据原识别结果。
            </p>
            <template v-if="schema.list">
              <div class="material-edit-list-heading">
                <strong>{{ schema.list.label }}</strong>
                <el-button
                  size="small"
                  type="primary"
                  plain
                  :disabled="form.rows.length >= schema.list.limit"
                  @click="addRow"
                >
                  添加{{ schema.list.rowLabel }}
                </el-button>
              </div>
              <div
                v-for="(row, index) in form.rows"
                :key="index"
              >
                <button
                  v-if="purpose === 'waybill' && form.rows.length > 1"
                  type="button"
                  class="material-edit-row-toggle"
                  :aria-expanded="activeWaybillRow === index"
                  @click="activeWaybillRow = activeWaybillRow === index ? null : index"
                >
                  <strong>{{ row.number || `运单 ${index + 1}` }}</strong>
                  <span v-if="waybillRowSummary(row)">{{ waybillRowSummary(row) }}</span>
                  <span class="material-edit-row-toggle__action el-button el-button--primary el-button--small is-plain">
                    {{ activeWaybillRow === index ? '收起' : '编辑' }}
                  </span>
                </button>
                <fieldset
                  v-if="purpose !== 'waybill' || form.rows.length === 1 || activeWaybillRow === index"
                  class="material-edit-row"
                >
                  <legend>{{ schema.list.rowLabel }} {{ index + 1 }}</legend>
                  <MaterialMetadataFields
                    v-model="form.rows[index]"
                    :fields="schema.list.fields"
                    :errors="rowProblems[index]"
                  />
                  <el-button
                    type="danger"
                    link
                    @click="removeRow(index)"
                  >
                    {{ purpose === 'waybill' ? '移除运单' : '移除这段行程' }}
                  </el-button>
                </fieldset>
              </div>
            </template>
          </template>
        </el-form>
      </ExpenseReceiptReviewLayout>
    </div>
    <template #footer>
      <ActionableAlert
        v-if="error"
        class="material-edit-error"
        :message="error"
        omit-retry-hint
      >
        <template #actions>
          <el-button
            link
            type="primary"
            @click="dismissError"
          >
            收起提示
          </el-button>
        </template>
      </ActionableAlert>
      <div class="material-edit-footer">
        <el-button
          v-if="unlinkable"
          :disabled="disabled"
          plain
          @click="emit('unlink')"
        >
          解除本笔关联
        </el-button>
        <div>
          <el-button @click="visible = false">
            取消
          </el-button>
          <PendingActionButton
            ref="saveButton"
            type="primary"
            :disabled="saveDisabled"
            :busy="saving"
            @click="save"
          >
            保存
          </PendingActionButton>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.material-edit-content { flex: none; }
.material-edit-filename { margin: 0 0 12px; color: var(--el-text-color-primary); font-weight: 600; overflow-wrap: anywhere; }
.material-edit-form { container: material-edit / inline-size; }
.material-edit-form > p { margin-top: 0; }
.material-edit-list-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.material-edit-row { min-width: 0; border: 1px solid var(--el-border-color); border-radius: 8px; margin: 10px 0; padding: 8px 10px; }
.material-edit-row legend { padding-inline: 4px; }
.material-edit-row-toggle {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  width: 100%;
  padding: 8px 0;
  border: 0;
  border-bottom: 1px solid var(--el-border-color-lighter);
  background: transparent;
  color: var(--el-text-color-regular);
  text-align: start;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.material-edit-row-toggle__action { margin-inline-start: auto; }
.material-edit-error {
  margin-block-end: 8px;
  max-block-size: min(160px, 28dvh);
  overflow: auto;
  text-align: start;
}
.material-edit-footer { display: flex; flex-wrap: wrap; gap: 8px; }
.material-edit-footer > div { margin-inline-start: auto; }
</style>
