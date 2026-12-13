<script setup lang="ts">
import { type ButtonInstance } from 'element-plus'
import { computed, nextTick, ref, useId, watch } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import AccessibleFormItem from '@/components/AccessibleFormItem.vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import UploadFailureRow from '../UploadFailureRow.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import MaterialPreviewContent from '../preview/MaterialPreviewContent.vue'
import ExpenseReceiptReviewLayout from '../ExpenseReceiptReviewLayout.vue'
import ExpenseFileSelect from '../ExpenseFileSelect.vue'
import ExpenseUploadBatch from '../ExpenseUploadBatch.vue'
import EditorUploadRejection from '../EditorUploadRejection.vue'
import ItineraryPickerActions from '../ItineraryPickerActions.vue'
import { batchStatusLabel, isDuplicateUpload, proofLimitMessage, showsUploadFailure } from './materialUploadBatch'
import MaterialAssociationDialog from '../MaterialAssociationDialog.vue'
import ProofMaterialList from '../ProofMaterialList.vue'
import type { ExpenseMaterials } from './useExpenseMaterials'
import { useExpenseStore } from '@/stores/expense'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { attachmentKindLabels } from '@/utils/receiptFiles'
import { MAX_EXPENSE_MATERIALS_PER_KIND } from '@/utils/expenseProofs'
import { recognizedItinerarySource } from '@/utils/itineraryMatching'
import { shortNotice } from '@/utils/shortNotice'
import { type EditorUploads } from './useMaterialUploads'
import { useExpenseEditorUploads } from './useExpenseEditorUploads'
import { editorProofKinds, useExpenseItemForm } from './useExpenseItemForm'

const props = defineProps<{
  mobile: boolean
  readonly: boolean
  submitted: boolean
  dialogContainer?: HTMLElement
  materials: ExpenseMaterials
  previewLoading: boolean
  previewOpen: boolean
  uploads: EditorUploads
}>()
const emit = defineEmits<{
  preview: [file: ReimbursementDraftFile]
  closed: [dialog: 'expense' | 'association']
}>()

const expense = useExpenseStore()
const {
  batchActive, durableActionDisabledReason, durableBusy, activeEditorRejection,
  itineraryBatchEditorRevision, retryFailedBatchUpload, removeFailedBatchFile,
  dismissEditorUploadRejection,
} = props.uploads
const form = useExpenseItemForm(props)
const {
  editor, editorVisible, editorRevision, itineraryPickerOnly, materialPicker,
  editorItinerarySearch, editorRevealedItinerary, itineraryConfirmationError,
  editorSource, sourcePreview, reviewingSource, editorSourceInvoice, editorReceiptOptions,
  editorCategory, editorCategoryValue, editorProofFields,
  expenseCategoryOptions, expenseCategoryLabel, editorFieldErrors, editorSaveError, saveItem,
  editorShowsItinerary, editorItineraryOptions, editorItineraryFiles, editorItineraryMatchFields, itineraryMatchDisabled,
  manualReceiptBatchEntries, hasFailedManualReceiptUploads,
} = form
const {
  durableItineraryInput, bindProofInput, manualReceiptInput,
  onItinerarySelection, onProofSelection, onManualReceiptSelection,
  chooseItineraryFiles, chooseManualReceiptFiles, chooseProofFiles,
  manualReceiptUploadReason, itineraryUploadReason, proofUploadDisabledReason,
  editorItineraryUploads, failedItineraryUploads, uploadingEditorItinerary,
  proofPickerBatchEntries, proofPickerDuplicateCount, proofPickerBatchRows, targets,
} = useExpenseEditorUploads(form, props.uploads)

const associationDialog = ref<InstanceType<typeof MaterialAssociationDialog>>()
const editorItineraryList = ref<InstanceType<typeof ProofMaterialList>>()
const { visible: proofPickerVisible, kind: proofPickerKind, selection: proofPickerSelection,
  error: proofPickerError, item: proofPickerItem, candidates: currentProofOptions,
  changed: proofPickerChanged } = materialPicker.proof
const { changed: itineraryPickerChanged,
  uploadError: itineraryPickerUploadError, item: itineraryPickerItem,
} = materialPicker.itinerary
const saveProofSelection = materialPicker.proof.confirm

const chooseEditorItineraries = materialPicker.itinerary.choose
const receiptUploadHintId = useId()
const itineraryUploadHintId = useId()
const editorSaveButton = ref<ButtonInstance>()
const uploadFailureTooltip = '请先重试或移除失败文件'
const associationItinerary = computed(() => itineraryPickerOnly.value && editorVisible.value)
const associationVisible = computed({
  get: () => associationItinerary.value || proofPickerVisible.value,
  set: (value) => {
    if (value) return
    if (associationItinerary.value) editorVisible.value = false
    else proofPickerVisible.value = false
  },
})
let associationOpener: HTMLElement | null = null
watch(associationVisible, (visible) => {
  if (visible) {
    const opener = document.activeElement
    associationOpener = opener instanceof HTMLButtonElement ? opener : null
  }
}, { flush: 'sync' })
function restoreAssociationFocus(): void {
  if (associationVisible.value) return
  const opener = associationOpener
  associationOpener = null
  const focused = document.activeElement
  if (!opener?.isConnected || !opener.getClientRects().length
    || (focused !== document.body && !focused?.closest('.material-association-dialog'))) return
  const target = opener.matches(':disabled')
    ? opener.closest<HTMLElement>('[data-expense-material-id]')
      ?? opener.closest('.expense-mobile-card, tr')?.querySelector<HTMLElement>('[data-expense-focus-id]')
    : opener
  target?.focus({ preventScroll: true })
}
const associationKind = computed(() => associationItinerary.value ? 'itinerary' : proofPickerKind.value)
const associationSelection = computed({
  get: () => associationItinerary.value ? editor.itineraryFileIds : proofPickerSelection.value,
  set: (value) => {
    if (associationItinerary.value) {
      itineraryConfirmationError.value = ''
      chooseEditorItineraries(value)
    }
    else proofPickerSelection.value = value
  },
})
const associationConfirmDisabled = computed(() => Boolean(durableActionDisabledReason.value) || batchActive.value
  || (!associationSelection.value.length && !(associationItinerary.value ? itineraryPickerChanged.value : proofPickerChanged.value)))
const associationUploadReason = computed(() => {
  if (associationItinerary.value) return itineraryUploadReason.value
  return proofUploadDisabledReason.value || (associationSelection.value.length >= MAX_EXPENSE_MATERIALS_PER_KIND
    ? proofLimitMessage(associationKind.value) : '')
})

function saveItineraryPicker(): void {
  itineraryConfirmationError.value = materialPicker.itinerary.confirm() ?? ''
}

async function previewItineraryMatch(event: MouseEvent): Promise<void> {
  if (itineraryMatchDisabled.value) return
  const button = event.currentTarget as HTMLButtonElement
  const restoreFocus = document.activeElement === button
  const pickerOnly = itineraryPickerOnly.value
  const reason = recognizedItinerarySource(editorSource.value) ? '' : '本笔费用缺少可用于匹配的来源票据'
  const result = reason ? undefined
    : materialPicker.itinerary.previewMatch(pickerOnly ? undefined : editorItineraryMatchFields.value)
  if (reason || result === 'not_found') {
    const dialog = button.closest('.el-dialog')
    const header = dialog?.querySelector('.el-dialog__header')?.getBoundingClientRect()
    let offset = header?.height && header.top < 80 ? Math.ceil(header.bottom) + 4 : undefined
    if (offset !== undefined) {
      const controls = button.closest('.itinerary-picker-actions')?.getBoundingClientRect()
      if (controls?.height && controls.top < offset + 64 && controls.bottom > offset) {
        const search = dialog?.querySelector('.proof-search')?.getBoundingClientRect()
        offset = Math.ceil(Math.max(controls.bottom, search?.bottom ?? 0)) + 4
      }
    }
    shortNotice.info(reason || '未匹配到行程单', {
      duration: 2400,
      ...(offset === undefined ? {} : { offset }),
    })
  }
  if (result !== 'matched') return
  itineraryConfirmationError.value = ''
  const matchId = editor.itineraryFileIds[0]!
  if (pickerOnly) await associationDialog.value?.revealMatch(matchId)
  else await editorItineraryList.value?.revealMatch(matchId)
  if (restoreFocus && editorVisible.value && pickerOnly === itineraryPickerOnly.value
    && (document.activeElement === button || document.activeElement === document.body)) {
    if (pickerOnly) associationDialog.value?.focusConfirm()
    else editorSaveButton.value?.ref?.focus({ preventScroll: true })
  }
}

function focusConfirm(): boolean {
  if (associationConfirmDisabled.value) return false
  associationDialog.value?.focusConfirm()
  return true
}

defineExpose({
  openNewItem: form.openNewItem,
  openExpenseReview: form.openExpenseReview,
  openItineraryPicker: form.openItineraryPicker,
  openProofPicker: materialPicker.proof.open,
  associationVisible,
  expenseVisible: computed(() => editorVisible.value && !itineraryPickerOnly.value),
  targets: { ...targets, focusConfirm },
})
</script>

<template>
  <input
    ref="durableItineraryInput"
    data-testid="durable-itinerary-input"
    hidden
    type="file"
    :accept="props.mobile ? undefined : '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf'"
    multiple
    :disabled="Boolean(durableActionDisabledReason)"
    @change="onItinerarySelection"
  >
  <input
    v-for="kind in editorProofKinds"
    :key="kind"
    :ref="element => bindProofInput(kind, element)"
    :data-testid="`durable-${kind.replace('_', '-')}-input`"
    hidden
    type="file"
    :accept="props.mobile ? undefined : '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf'"
    multiple
    :disabled="Boolean(durableActionDisabledReason)"
    @change="onProofSelection($event, kind)"
  >

  <MaterialAssociationDialog
    ref="associationDialog"
    v-model="associationVisible"
    v-model:selected="associationSelection"
    :label="attachmentKindLabels[associationKind]"
    :item="associationItinerary ? itineraryPickerItem : proofPickerItem"
    :append-to="props.dialogContainer"
    :files="associationItinerary ? editorItineraryFiles : currentProofOptions"
    :mobile="props.mobile"
    :disabled="Boolean(durableActionDisabledReason)"
    :confirm-disabled="associationConfirmDisabled"
    :preview-loading="previewLoading"
    :upload-reason="associationUploadReason"
    :uploading="associationItinerary ? uploadingEditorItinerary : batchActive && proofPickerBatchEntries.length > 0"
    upload-test-id="proof-picker-upload"
    :itinerary-options="associationItinerary ? editorItineraryOptions : undefined"
    :itinerary-match-disabled="itineraryMatchDisabled"
    :error="associationItinerary ? itineraryConfirmationError || itineraryPickerUploadError : proofPickerError"
    @upload="associationItinerary ? chooseItineraryFiles() : chooseProofFiles()"
    @match-itinerary="previewItineraryMatch"
    @confirm="associationItinerary ? saveItineraryPicker() : saveProofSelection()"
    @preview="emit('preview', $event)"
    @close-auto-focus="nextTick(restoreAssociationFocus)"
    @closed="emit('closed', 'association')"
  >
    <template #status>
      <EditorUploadRejection
        v-if="activeEditorRejection"
        :label="activeEditorRejection.label"
        :files="activeEditorRejection.files"
        @dismiss="dismissEditorUploadRejection"
      />
      <ExpenseUploadBatch
        v-if="associationItinerary && editorItineraryUploads.length"
        label="本批行程单上传结果"
        :entries="editorItineraryUploads"
        :disabled="durableBusy"
        @retry="retryFailedBatchUpload"
        @remove="removeFailedBatchFile"
      />
      <div
        v-else-if="proofPickerBatchEntries.length"
        class="association-upload-status"
        role="status"
      >
        <p
          v-if="proofPickerDuplicateCount"
          class="field-help"
        >
          已跳过 {{ proofPickerDuplicateCount }} 份重复文件
        </p>
        <template
          v-for="entry in proofPickerBatchRows"
          :key="entry.key"
        >
          <UploadFailureRow
            v-if="showsUploadFailure(entry)"
            :name="entry.name"
            :message="entry.error"
            :disabled="durableBusy"
            :retrying="entry.status === 'uploading'"
            @retry="retryFailedBatchUpload(entry, $event)"
            @remove="removeFailedBatchFile(entry, $event)"
          />
          <p
            v-else
            class="field-help"
          >
            {{ entry.name }} · {{ batchStatusLabel(entry) }}
            <span
              v-if="entry.error"
              class="field-error"
            ><RequestErrorMessage :message="entry.error" /></span>
            <span v-if="entry.status === 'failed' && entry.uploaded">请关闭弹窗后在费用材料中处理。</span>
          </p>
        </template>
      </div>
    </template>
  </MaterialAssociationDialog>

  <el-dialog
    :model-value="editorVisible && !itineraryPickerOnly"
    class="expense-item-editor"
    :title="editor.id ? '编辑费用明细' : '新增费用明细'"
    :width="reviewingSource ? 'min(1080px, calc(100% - 24px))' : 'min(520px, calc(100% - 24px))'"
    :fullscreen="props.mobile"
    :align-center="!props.mobile && reviewingSource"
    :class="{
      'expense-editor-dialog--mobile': props.mobile,
      'expense-editor-dialog--receipt-review': !props.mobile && reviewingSource,
    }"
    :header-class="props.mobile ? 'expense-editor-dialog__header--mobile' : ''"
    :body-class="props.mobile ? 'expense-editor-dialog__body--mobile' : ''"
    :footer-class="props.mobile ? 'expense-editor-dialog__footer--mobile' : ''"
    @update:model-value="editorVisible = $event"
    @closed="emit('closed', 'expense')"
  >
    <ExpenseReceiptReviewLayout
      :enabled="reviewingSource"
      :mobile="props.mobile"
    >
      <template #receipt>
        <MaterialPreviewContent
          v-if="sourcePreview.state.visible"
          :controller="sourcePreview"
        />
        <p
          v-else
          class="field-help"
        >
          当前来源票据不可预览。
        </p>
      </template>
      <el-form
        class="expense-editor-form field-errors-in-flow"
        :class="{ 'expense-editor-form--mobile': props.mobile }"
        label-position="top"
        :disabled="props.readonly || batchActive"
      >
        <template v-if="!itineraryPickerOnly">
          <div class="expense-editor-basics">
            <AccessibleFormItem
              :label="expenseCategoryLabel"
              :error="editorFieldErrors?.category"
            >
              <el-select
                v-model="editorCategoryValue"
                :aria-label="expenseCategoryLabel"
                :filterable="expense.generalMode"
                class="full-width"
                :placeholder="`请选择${expenseCategoryLabel}`"
              >
                <el-option
                  v-for="option in expenseCategoryOptions"
                  :key="option.value"
                  :label="option.label"
                  :value="option.value"
                />
              </el-select>
            </AccessibleFormItem>
            <AccessibleFormItem
              label="发生日期"
              :error="editorFieldErrors?.date"
            >
              <el-date-picker
                v-model="editor.date"
                type="date"
                value-format="YYYY-MM-DD"
              />
            </AccessibleFormItem>
          </div>
          <el-form-item
            v-if="editorCategory === 'local_transport'"
            :label="expense.generalMode ? '交通类型' : '市内交通类型'"
          >
            <el-select
              v-model="editor.transportType"
              aria-label="打车类型"
              class="full-width"
            >
              <el-option
                value="other"
                label="其他市内交通"
              />
              <el-option
                value="taxi"
                label="出租车"
              />
              <el-option
                value="ride_hailing"
                label="网约车"
              />
              <el-option
                v-if="expense.generalMode"
                value="rail"
                label="铁路"
              />
            </el-select>
          </el-form-item>
          <AccessibleFormItem
            v-if="!expense.generalMode && editorCategory === 'employee_welfare'"
            label="福利费细分"
            :error="editorFieldErrors?.welfare"
          >
            <el-radio-group
              v-model="editor.welfareType"
              class="expense-welfare-options"
              aria-label="福利费细分"
            >
              <el-radio-button value="express">
                快递
              </el-radio-button>
              <el-radio-button value="other">
                其他
              </el-radio-button>
            </el-radio-group>
          </AccessibleFormItem>
          <AccessibleFormItem
            v-slot="{ inputAttrs }"
            label="说明"
            :error="editorFieldErrors?.description"
          >
            <el-input
              v-model="editor.description"
              v-bind="inputAttrs"
              type="textarea"
              :rows="3"
              maxlength="500"
              show-word-limit
            />
          </AccessibleFormItem>
          <div class="trip-grid">
            <AccessibleFormItem
              v-slot="{ inputAttrs }"
              label="金额（元）"
              :error="editorFieldErrors?.amount"
            >
              <el-input
                v-model="editor.amount"
                v-bind="inputAttrs"
                inputmode="decimal"
                placeholder="0.00"
                maxlength="15"
              />
            </AccessibleFormItem>
            <AccessibleFormItem
              v-if="!editorSourceInvoice"
              label="票据张数"
              :error="editorFieldErrors?.receiptCount"
            >
              <el-input-number
                :key="editorRevision"
                v-model="editor.receiptCount"
                :min="1"
                :max="10000"
                :step="1"
                step-strictly
                class="full-width"
              />
              <p class="field-help">
                按实际票据张数填写，证明材料不计入。
              </p>
            </AccessibleFormItem>
          </div>
          <AccessibleFormItem
            v-if="!editorSourceInvoice"
            v-slot="{ inputAttrs }"
            label="票据照片/文件"
            :error="editorFieldErrors?.receipts"
            class="expense-material-field"
            tabindex="-1"
          >
            <input
              ref="manualReceiptInput"
              data-testid="manual-receipt-input"
              hidden
              type="file"
              :accept="props.mobile ? undefined : '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf'"
              multiple
              :disabled="Boolean(durableActionDisabledReason)"
              @change="onManualReceiptSelection"
            >
            <ExpenseFileSelect
              v-model="editor.receiptAttachmentFileIds"
              v-bind="inputAttrs"
              role="group"
              aria-label="票据材料"
              label="票据材料"
              :options="editorReceiptOptions"
              :disabled="props.readonly || batchActive"
              :preview-loading="previewLoading"
              :preview-open="previewOpen"
              :mobile="props.mobile"
              :multiple-limit="MAX_EXPENSE_MATERIALS_PER_KIND"
              placeholder="选择已上传的票据"
              search-placeholder="按文件名查找票据"
              @preview="emit('preview', $event)"
            />
            <el-tooltip
              :disabled="props.mobile || !hasFailedManualReceiptUploads"
              :content="uploadFailureTooltip"
              :trigger="['hover', 'focus']"
              :show-after="250"
              placement="top"
            >
              <span
                class="receipt-field-upload field-upload-trigger"
                :tabindex="!props.mobile && hasFailedManualReceiptUploads ? 0 : undefined"
              >
                <el-button
                  :type="hasFailedManualReceiptUploads ? 'default' : 'primary'"
                  plain
                  :disabled="Boolean(manualReceiptUploadReason)"
                  :aria-describedby="manualReceiptUploadReason ? receiptUploadHintId : undefined"
                  data-testid="manual-receipt-upload"
                  @click="chooseManualReceiptFiles"
                >
                  上传票据
                </el-button>
              </span>
            </el-tooltip>
            <p
              v-if="manualReceiptUploadReason"
              :id="receiptUploadHintId"
              class="field-help"
            >
              {{ manualReceiptUploadReason }}
            </p>
            <EditorUploadRejection
              v-if="activeEditorRejection?.target.manualReceiptTarget"
              :label="activeEditorRejection.label"
              :files="activeEditorRejection.files"
              @dismiss="dismissEditorUploadRejection"
            />
            <ExpenseUploadBatch
              label="本批票据上传结果"
              :entries="manualReceiptBatchEntries"
              :disabled="durableBusy"
              failure-test-id="editor-receipt-upload-failure"
              @retry="retryFailedBatchUpload"
              @remove="removeFailedBatchFile"
            />
            <p class="field-help">
              请分别上传票据原件，金额需手填。
            </p>
          </AccessibleFormItem>
        </template>
        <template v-if="editorShowsItinerary">
          <AccessibleFormItem
            v-slot="{ inputAttrs }"
            label="对应行程单（必填）"
            :error="editorFieldErrors?.itinerary"
            class="expense-material-field"
            tabindex="-1"
          >
            <ItineraryPickerActions
              v-bind="inputAttrs"
              role="group"
              aria-label="对应行程单"
              class="itinerary-field-actions"
              editor
              :mobile="props.mobile"
              :match-disabled="itineraryMatchDisabled"
              :upload-disabled="Boolean(itineraryUploadReason)"
              :uploading="uploadingEditorItinerary"
              :upload-hint-id="itineraryUploadReason ? itineraryUploadHintId : undefined"
              :upload-failure-tooltip="failedItineraryUploads.length ? uploadFailureTooltip : undefined"
              @match="previewItineraryMatch"
              @upload="chooseItineraryFiles"
            />
            <div
              v-if="editorVisible && (editorItineraryOptions.length || editor.itineraryFileIds.length)"
              class="itinerary-field-selection"
            >
              <ProofMaterialList
                ref="editorItineraryList"
                v-model:search="editorItinerarySearch"
                v-model:revealed-match="editorRevealedItinerary"
                :model-value="editor.itineraryFileIds"
                :files="editorItineraryFiles"
                :itinerary-options="editorItineraryOptions"
                :disabled="props.readonly || batchActive"
                :mobile="props.mobile"
                :preview-loading="previewLoading"
                label="行程单"
                clear-selection
                keep-search-height
                @update:model-value="chooseEditorItineraries"
                @preview="emit('preview', $event)"
              />
            </div>
            <p
              v-if="itineraryUploadReason"
              :id="itineraryUploadHintId"
              class="field-help"
            >
              {{ itineraryUploadReason }}
            </p>
            <p
              v-else-if="!editorItineraryOptions.length"
              class="field-help"
            >
              还没有可关联的行程单，请先上传。
            </p>
            <EditorUploadRejection
              v-if="activeEditorRejection && activeEditorRejection.target.itineraryEditorRevision !== undefined"
              :label="activeEditorRejection.label"
              :files="activeEditorRejection.files"
              @dismiss="dismissEditorUploadRejection"
            />
            <ExpenseUploadBatch
              v-if="itineraryBatchEditorRevision === editorRevision || editorItineraryUploads.some(isDuplicateUpload)"
              label="本批行程单上传结果"
              :entries="editorItineraryUploads"
              :disabled="durableBusy"
              @retry="retryFailedBatchUpload"
              @remove="removeFailedBatchFile"
            />
            <template v-else>
              <ActionableAlert
                v-for="entry in failedItineraryUploads"
                :key="entry.key"
                :message="`行程单上传失败，${entry.error ?? '请重试上传'}`"
                omit-retry-hint
                class="itinerary-upload-error batch-file--upload-failed"
                tabindex="-1"
              >
                <template #context>
                  <span class="itinerary-upload-error__filename">{{ entry.name }}</span>
                </template>
                <template #actions>
                  <PendingActionButton
                    class="upload-failure-action"
                    type="primary"
                    plain
                    size="small"
                    :busy="entry.status === 'uploading'"
                    :disabled="durableBusy"
                    @click="retryFailedBatchUpload(entry, $event)"
                  >
                    重试上传
                  </PendingActionButton>
                  <el-button
                    class="upload-failure-action"
                    type="danger"
                    plain
                    size="small"
                    :disabled="durableBusy"
                    @click="removeFailedBatchFile(entry, $event)"
                  >
                    移除
                  </el-button>
                </template>
              </ActionableAlert>
            </template>
          </AccessibleFormItem>
        </template>
        <el-form-item
          v-for="proof in editorProofFields"
          :key="proof.kind"
          :label="proof.label"
        >
          <el-select
            v-model="editor[proof.field]"
            multiple
            :multiple-limit="MAX_EXPENSE_MATERIALS_PER_KIND"
            :clearable="proof.kind !== 'payment_proof'"
            class="full-width"
            :placeholder="`选择已上传的${attachmentKindLabels[proof.kind]}`"
          >
            <el-option
              v-for="file in proof.options"
              :key="file.id"
              :label="file.name"
              :value="file.id"
            />
          </el-select>
          <p
            v-if="proof.hint"
            class="field-help"
          >
            {{ proof.hint }}
          </p>
        </el-form-item>
        <ActionableAlert
          v-if="editorSaveError"
          :message="editorSaveError"
          omit-retry-hint
        />
      </el-form>
    </ExpenseReceiptReviewLayout>
    <template #footer>
      <el-button @click="editorVisible = false">
        取消
      </el-button>
      <el-button
        ref="editorSaveButton"
        type="primary"
        :disabled="props.readonly || batchActive"
        @click="saveItem"
      >
        保存
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.expense-editor-form { container: expense-editor / inline-size; }
.expense-editor-basics { display: grid; grid-template-columns: minmax(0, 1fr); }
.expense-editor-basics :deep(.el-date-editor) { width: 100%; }
@container expense-editor (min-width: 360px) {
  .expense-editor-form:not(.expense-editor-form--mobile) .expense-editor-basics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    column-gap: 16px;
  }
}
.expense-editor-form--mobile .trip-grid { grid-template-columns: minmax(0, 1fr); gap: 0; }
.expense-editor-form--mobile :deep(.el-input-number) { width: 100%; }
.expense-material-field:has(:is(.receipt-field-upload, .itinerary-field-actions)) {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px 12px;
  align-items: center;
}
.expense-material-field:has(:is(.receipt-field-upload, .itinerary-field-actions)) > :deep(.el-form-item__label) {
  grid-area: 1 / 1;
  margin: 0;
  padding: 0;
  height: auto;
  line-height: 1.4;
}
.expense-material-field:has(:is(.receipt-field-upload, .itinerary-field-actions)) > :deep(.el-form-item__content) {
  display: contents;
}
.expense-material-field:has(:is(.receipt-field-upload, .itinerary-field-actions))
  > :deep(.el-form-item__content > :not(.receipt-field-upload, .itinerary-field-actions)) {
  grid-column: 1 / -1;
  min-width: 0;
}
.expense-material-field .receipt-field-upload,
.expense-material-field .itinerary-field-actions {
  grid-area: 1 / 2;
  width: auto;
  margin: 0;
  justify-self: end;
}
.expense-material-field .field-help { margin: 0; }
.itinerary-field-selection {
  --proof-list-max-height: min(320px, 48dvh);
  --proof-list-overscroll-y: auto;
}
.field-upload-trigger { display: inline-flex; }
.field-upload-trigger[tabindex='0'] :deep(.el-button:disabled) { pointer-events: none; }
.field-upload-trigger:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
  border-radius: var(--el-border-radius-base);
}
.expense-editor-form--mobile .field-upload-trigger :deep(.el-button) { min-height: 44px; }
@container expense-editor (width < 372px) {
  .expense-material-field .itinerary-field-actions {
    grid-area: 2 / 1 / auto / -1;
  }
}
@container expense-editor (width < 228px) {
  .expense-material-field:has(:is(.receipt-field-upload, .itinerary-field-actions)) {
    grid-template-columns: minmax(0, 1fr);
  }
  .expense-material-field :is(.receipt-field-upload, .itinerary-field-actions) {
    grid-area: 2 / 1;
  }
}
.itinerary-upload-error { margin: 4px 0 8px; }
.itinerary-upload-error__filename {
  display: block;
  margin-bottom: 2px;
  color: var(--el-text-color-regular);
  font-size: var(--expense-font-size-supporting);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.expense-welfare-options :deep(.el-radio-button__inner) {
  border-block: var(--el-border);
  border-inline-end: var(--el-border);
  outline: none;
}
.expense-welfare-options :deep(.el-radio-button:first-child .el-radio-button__inner) {
  border-inline-start: var(--el-border);
}
.expense-welfare-options :deep(.el-radio-button + .el-radio-button .el-radio-button__inner) {
  border-inline-start: 0;
}
.expense-welfare-options :deep(.el-radio-button__original-radio:focus-visible + .el-radio-button__inner) {
  outline: 2px solid var(--expense-info-text-color);
  outline-offset: -2px;
}
</style>
