<script setup lang="ts">
import { Refresh } from '@element-plus/icons-vue'
import { computed, nextTick, ref, useId, watch } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import MaterialStatusRow from './MaterialStatusRow.vue'
import MaterialStateRecoveryNotice from './MaterialStateRecoveryNotice.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import MaterialPreviewContent from './preview/MaterialPreviewContent.vue'
import { useExpenseAssociation } from './materials/useExpenseAssociation'
import MaterialBatchProgress from './materials/MaterialBatchProgress.vue'
import { needsLocalUploadAction } from './materials/materialUploadBatch'
import ExpenseAssociationDialog from './ExpenseAssociationDialog.vue'
import MaterialEditDialog from './MaterialEditDialog.vue'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { isActiveProof } from '@/utils/expenseProofs'
import { sameEditableDraft, useMaterialOperations } from './materials/useMaterialOperations'
import { useMaterialRecognition } from './materials/useMaterialRecognition'
import { useMaterialRemoval } from './materials/useMaterialRemoval'
import { useMaterialUploads } from './materials/useMaterialUploads'
import { useMaterialEditor } from './materials/useMaterialEditor'
import { useMaterialDialogFeedback } from './materials/useMaterialDialogFeedback'
import { useExpenseMaterials } from './materials/useExpenseMaterials'
import { useExpenseCategories } from './materials/useExpenseCategories'
import { focusMaterial } from './materials/expenseMaterialFocus'
import ExpenseItemList from './materials/ExpenseItemList.vue'
import UnlinkedMaterialList from './materials/UnlinkedMaterialList.vue'
import ExpenseItemEditor from './materials/ExpenseItemEditor.vue'
import MaterialPreviewDialog from './materials/MaterialPreviewDialog.vue'
import { useExpenseSourceActions } from './materials/useExpenseSourceActions'

const props = withDefaults(defineProps<{
  mobile?: boolean
  readonly?: boolean
  submitted?: boolean
  dialogContainer?: HTMLElement
  refreshingMaterialStatus?: boolean
  materialStatusError?: string
  refreshingDraft?: boolean
  draftRefreshError?: string
  saveError?: string
}>(), {
  mobile: false,
  readonly: false,
  submitted: false,
  dialogContainer: undefined,
  refreshingMaterialStatus: false,
  materialStatusError: '',
  refreshingDraft: false,
  draftRefreshError: '',
  saveError: '',
})
const emit = defineEmits<{ 'refresh-draft': [event: MouseEvent]; 'refresh-material-status': [event: MouseEvent]; 'material-revision-changed': [] }>()

const expense = useExpenseStore()
const drafts = useReimbursementDraftStore()
const durableExpenseInput = ref<HTMLInputElement | null>(null)
const durableAttachmentInput = ref<HTMLInputElement | null>(null)
const materialEditorVisible = ref(false)
const expenseItemsHeading = ref<HTMLElement | null>(null)

const operations = useMaterialOperations(props)
const {
  durableFiles, visibleFiles, showLockedFileMetadata, durableBusy, isDurableDraftEditable,
  durableMutationDisabledReason, clearFilesWaitingReason, expenseItemLimitReason,
  batchFiles, batchActive, retryingBatchFile,
} = operations
const {
  expenseCategoryOptions, categoryOptionsLoading, categoryOptionsError, expenseCategoryLabel, expenseCategoryName,
} = useExpenseCategories()
const materials = useExpenseMaterials(durableFiles, batchActive)
const { linkedItemsByFileId } = materials
const association = useExpenseAssociation({
  files: durableFiles,
  blocked: () => Boolean(durableActionDisabledReason.value),
  editable: isDurableDraftEditable,
  categoryName: expenseCategoryName,
  heading: expenseItemsHeading,
})
const {
  visible: expenseAssociationVisible, selectedFile: expenseAssociationFile,
  choices: expenseAssociationOptions, choose: chooseExpenseAssociation, restoreFocus: restoreExpenseAssociationFocus,
} = association
const associationTargetAvailable = computed(() => {
  const selected = expenseAssociationFile.value
  const kind = selected?.attachmentKind
  return Boolean(kind && durableFiles.value.some(file => file.id === selected.id && isActiveProof(file, kind)))
})
watch([() => drafts.currentDraft?.id, () => drafts.currentDraft?.status, () => props.readonly, associationTargetAvailable],
  ([id, , readonly, available], [previousId]) => {
    if (readonly || !available || !sameEditableDraft(id, previousId)) expenseAssociationVisible.value = false
  }, { flush: 'sync' })

const expenseEditor = ref<InstanceType<typeof ExpenseItemEditor>>()
const previewDialog = ref<InstanceType<typeof MaterialPreviewDialog>>()
const previewLoading = computed(() => Boolean(previewDialog.value?.loading))
const feedback = useMaterialDialogFeedback({
  association: () => Boolean(expenseEditor.value?.associationVisible),
  'expense-association': () => expenseAssociationVisible.value,
  expense: () => Boolean(expenseEditor.value?.expenseVisible),
  material: () => materialEditorVisible.value,
  preview: () => Boolean(previewDialog.value?.visible),
})
const { finishMaterialDialog } = feedback

const recognition = useMaterialRecognition(props, operations, feedback, expenseItemsHeading,
  () => emit('material-revision-changed'))
const {
  status, receiptOperationStatus, receiptOperationStatusId, previewActionReason, sharedMaterialActionReason,
  durableActionDisabledReason, receiptUploadDisabledReason, uploadOperationActive, visibleMutationError,
  fileRecovery, visibleFileError, retryDurableRecognition,
} = recognition
const { clearableDurableFiles, clearFilesDisabledReason, clearDurableFiles, removeDurableFile } =
  useMaterialRemoval(operations, recognition)
const { editorUploads, onDurableSelection, processDurableFiles, retryBatchFile, removeFailedBatchFile } =
  useMaterialUploads(props, operations, recognition, feedback, () => expenseEditor.value?.targets)
const {
  materialEditorFile, materialEditorError, materialEditorSaving, materialEditorLinkedCount,
  materialEditorLink, openMaterialEditor, restoreMaterialEditorFocus, saveMaterialKind, unlinkEditedMaterial,
  editingMaterialPreview,
} = useMaterialEditor(props, operations, recognition, feedback, materialEditorVisible)
const sourceActions = useExpenseSourceActions(props, operations, recognition)
const unresolvedReceipts = computed(() => visibleFiles.value.filter(file =>
  sourceActions.isUnresolvedDurableOcrFile(file) && !sourceActions.hasUnrecognizedReceiptFailure(file)))
const unlinkedDurableFiles = computed(() => visibleFiles.value.filter(file => !linkedItemsByFileId.value.has(file.id)))
const materialRecoveryFileId = computed(() =>
  unlinkedDurableFiles.value.find(file => file.id === fileRecovery.value?.fileId)?.id)
const materialRecoveryMessage = computed(() => props.draftRefreshError || visibleMutationError.value)
const linkedMaterialRecovery = computed(() => {
  const target = fileRecovery.value
  if (!target || !materialRecoveryMessage.value) return undefined
  const file = durableFiles.value.find(file => file.id === target.fileId)
  if (!file || (file.role !== 'EXPENSE_SOURCE' && !isActiveProof(file, file.attachmentKind ?? 'other'))) return undefined
  const items = linkedItemsByFileId.value.get(file.id) ?? []
  const item = items.find(item => item.id === target.itemId) ?? items[0]
  if (!item) return undefined
  return {
    itemId: item.id, fileId: file.id, message: materialRecoveryMessage.value,
    busy: durableBusy.value, loading: props.refreshingDraft,
  }
})

const unlinkedMaterialRecovery = computed(() => materialRecoveryFileId.value ? {
  fileId: materialRecoveryFileId.value, message: materialRecoveryMessage.value,
  busy: durableBusy.value, loading: props.refreshingDraft,
} : undefined)

const hasOpenMaterialEditor = computed(() => Boolean(expenseEditor.value?.expenseVisible
  || expenseEditor.value?.associationVisible || expenseAssociationVisible.value || materialEditorVisible.value))
const hasUnpersistedFailedUploads = computed(() => batchFiles.value.some(needsLocalUploadAction))
defineExpose({ focusMaterial, hasOpenMaterialEditor, hasUnpersistedFailedUploads })

const headerActionHelpId = useId()
const uploadConstraintId = useId()
const inlineCategoryDisabled = computed(() => !isDurableDraftEditable()
  || durableBusy.value || batchActive.value || hasOpenMaterialEditor.value
  || categoryOptionsLoading.value || Boolean(categoryOptionsError.value)
  || !expenseCategoryOptions.value.length)

const canAddExpenseItem = computed(
  () =>
    !props.readonly
    && !batchActive.value
    && !drafts.processingFiles
    && expense.items.length < expense.maxExpenseItems
    && expenseCategoryOptions.value.length > 0
    && !categoryOptionsError.value,
)
const fileDragDepth = ref(0)
const supportsFileDrop = computed(() => !props.mobile && !props.submitted)
const showFileDrop = computed(() => supportsFileDrop.value && !receiptUploadDisabledReason.value)
const fileDragActive = computed(() => showFileDrop.value && fileDragDepth.value > 0)
watch(showFileDrop, visible => { if (!visible) fileDragDepth.value = 0 })

function isReceiptFileDrag(event: DragEvent): boolean {
  return supportsFileDrop.value && Boolean(event.dataTransfer?.types.includes('Files'))
}
function onReceiptDragEnter(event: DragEvent): void {
  if (!isReceiptFileDrag(event)) return
  event.preventDefault()
  if (showFileDrop.value) fileDragDepth.value += 1
}
function onReceiptDragOver(event: DragEvent): void {
  if (!isReceiptFileDrag(event) || !event.dataTransfer) return
  event.preventDefault()
  event.dataTransfer.dropEffect = showFileDrop.value ? 'copy' : 'none'
}
function onReceiptDragLeave(): void {
  fileDragDepth.value = Math.max(0, fileDragDepth.value - 1)
}
async function onReceiptDrop(event: DragEvent): Promise<void> {
  fileDragDepth.value = 0
  if (!isReceiptFileDrag(event) || !event.dataTransfer) return
  event.preventDefault()
  if (!showFileDrop.value) return
  await processDurableFiles([...event.dataTransfer.files], 'ATTACHMENT_ONLY', 'other', true)
}
const newItemDisabledReason = computed(() => {
  if (durableMutationDisabledReason.value) return durableMutationDisabledReason.value
  if (props.readonly) return '当前操作进行中，费用明细暂不可修改'
  if (batchActive.value) return '请等待本批文件处理完成'
  if (expenseItemLimitReason.value) return expenseItemLimitReason.value
  if (categoryOptionsLoading.value) return `${expenseCategoryLabel.value}正在加载`
  if (categoryOptionsError.value) return categoryOptionsError.value
  if (!expenseCategoryOptions.value.length) return `暂无可手工选择的${expenseCategoryLabel.value}`
  return ''
})
const headerActionHelp = computed(() => {
  const current = drafts.currentDraft
  if (current?.status === 'LOCKED') return '当前报销已进入提交处理，不能再修改附件'
  if (current?.status === 'EXPIRED') return '当前报销已过期，不能再修改附件'
  if (clearFilesWaitingReason.value) return clearFilesWaitingReason.value
  if (durableFiles.value.length >= expense.receiptUploadLimits.maxFiles) {
    return `本次报销已达到 ${expense.receiptUploadLimits.maxFiles} 个附件上限`
  }
  return expenseItemLimitReason.value
})

const uploadDescriptionId = computed(() => {
  const reason = receiptUploadDisabledReason.value
  if (!reason) return undefined
  if (reason === headerActionHelp.value) return headerActionHelpId
  if (reason === receiptOperationStatus.value) return receiptOperationStatusId
  return uploadConstraintId
})

function chooseReceiptFiles(): void {
  if (props.readonly) return
  durableExpenseInput.value?.click()
}

function openMaterialPreview(file: ReimbursementDraftFile) {
  return previewDialog.value?.open(file)
}

async function removeItem(id: string): Promise<void> {
  if (props.readonly || batchActive.value) return
  const item = expense.items.find((entry) => entry.id === id)
  const file = materials.source(id)
  if (item?.sourceFileId && file) {
    await removeDurableFile(file)
  } else {
    expense.removeItem(id)
    void expense.refreshCalculations()
  }
}
</script>

<template>
  <el-card
    shadow="never"
    class="content-card reimbursement-card"
    :class="{ 'reimbursement-card--mobile': props.mobile, 'reimbursement-card--submitted': props.submitted, 'receipt-drop-active': fileDragActive }"
    @dragenter="onReceiptDragEnter"
    @dragover="onReceiptDragOver"
    @dragleave="onReceiptDragLeave"
    @drop="onReceiptDrop"
  >
    <template #header>
      <div
        class="card-header"
        :class="{ 'card-header--mobile': props.mobile && !props.submitted }"
      >
        <div
          class="receipt-card-heading"
          tabindex="-1"
        >
          <strong>费用明细</strong>
          <span
            v-if="!props.submitted && expense.generalMode"
            class="section-note"
          >
            核对识别结果，逐项选择费用科目
          </span>
        </div>
        <div
          v-if="!props.submitted"
          class="receipt-header-actions"
          :class="{ 'receipt-header-actions--mobile': props.mobile }"
        >
          <el-button
            class="clear-files-button"
            type="danger"
            :plain="!props.mobile"
            :link="props.mobile"
            :disabled="Boolean(clearFilesDisabledReason) || !clearableDurableFiles.length"
            :title="clearFilesDisabledReason || '清空当前报销已上传的文件，保留手工费用和基本信息'"
            :aria-describedby="clearFilesWaitingReason && headerActionHelp === clearFilesWaitingReason ? headerActionHelpId : undefined"
            @click="clearDurableFiles"
          >
            清空文件
          </el-button>
          <el-button
            class="manual-item-button"
            :loading="categoryOptionsLoading"
            :disabled="!canAddExpenseItem"
            :title="newItemDisabledReason"
            :aria-describedby="newItemDisabledReason && newItemDisabledReason === headerActionHelp ? headerActionHelpId : undefined"
            @click="expenseEditor?.openNewItem()"
          >
            手动添加
          </el-button>
          <el-button
            :class="props.mobile ? 'mobile-upload-button' : 'receipt-upload-button'"
            type="primary"
            :loading="uploadOperationActive"
            :disabled="Boolean(receiptUploadDisabledReason)"
            :title="receiptUploadDisabledReason"
            :aria-describedby="uploadDescriptionId"
            :data-testid="props.mobile ? 'mobile-file-upload-button' : undefined"
            @click="chooseReceiptFiles()"
          >
            上传报销材料
          </el-button>
        </div>
        <input
          ref="durableExpenseInput"
          data-testid="durable-expense-input"
          hidden
          type="file"
          :accept="props.mobile ? undefined : '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf'"
          multiple
          :disabled="Boolean(durableActionDisabledReason)"
          @change="onDurableSelection($event, 'ATTACHMENT_ONLY', 'other', true)"
        >
        <input
          ref="durableAttachmentInput"
          data-testid="durable-attachment-input"
          hidden
          type="file"
          :accept="props.mobile ? undefined : '.jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf'"
          multiple
          :disabled="Boolean(durableActionDisabledReason)"
          @change="onDurableSelection($event, 'ATTACHMENT_ONLY')"
        >
        <p
          v-if="headerActionHelp && !props.submitted"
          :id="headerActionHelpId"
          class="field-help action-help"
          role="status"
        >
          {{ headerActionHelp }}
        </p>
        <span
          v-if="uploadDescriptionId === uploadConstraintId && !props.submitted"
          :id="uploadConstraintId"
          class="visually-hidden"
        >{{ receiptUploadDisabledReason }}</span>
        <span
          :id="receiptOperationStatusId"
          class="visually-hidden receipt-operation-status"
          role="status"
          aria-live="polite"
        >{{ receiptOperationStatus }}</span>
      </div>
    </template>
    <MaterialStatusRow
      v-if="drafts.pendingUploads.length"
      data-pending-uploads
      aria-label="材料上传进度"
      :aria-busy="props.refreshingMaterialStatus"
      tabindex="-1"
      class="pending-uploads-notice"
    >
      <div class="pending-uploads-details">
        <div class="pending-uploads-heading">
          <strong>还有 {{ drafts.pendingUploads.length }} 份材料尚未完成上传</strong>
        </div>
        <ul>
          <li
            v-for="file in drafts.pendingUploads"
            :key="file.id"
          >
            {{ file.name }} · {{ file.status === 'WRITING' ? '正在上传' : '等待上传' }}
          </li>
        </ul>
        <p>上传完成后可预览 Excel 或提交 OA。</p>
      </div>
      <template #actions>
        <PendingActionButton
          class="pending-uploads-refresh"
          type="primary"
          plain
          :icon="Refresh"
          :busy="props.refreshingMaterialStatus"
          :disabled="durableBusy"
          @click="emit('refresh-material-status', $event)"
        >
          刷新材料状态
        </PendingActionButton>
      </template>
    </MaterialStatusRow>
    <ActionableAlert
      v-if="props.materialStatusError"
      :message="props.materialStatusError"
      class="receipt-alert"
    >
      <template
        v-if="!drafts.pendingUploads.length"
        #actions
      >
        <PendingActionButton
          link
          type="primary"
          :busy="props.refreshingMaterialStatus"
          :disabled="durableBusy"
          @click="emit('refresh-material-status', $event)"
        >
          刷新材料状态
        </PendingActionButton>
      </template>
    </ActionableAlert>
    <el-alert
      v-if="!props.submitted"
      description="每份材料单独成文件，可一次选择多份。住宿需附明细。除火车票外，单张票据超过 500 元需附付款凭证。"
      :type="fileDragActive ? 'primary' : 'info'"
      :closable="false"
      show-icon
      class="upload-guidance"
      :class="{ 'upload-guidance--mobile': props.mobile }"
    >
      <template #title>
        <span class="upload-guidance-heading">
          <span>批量上传，自动识别材料</span>
          <span
            v-if="previewActionReason"
            :id="previewActionReason.id"
            class="receipt-drop-tip"
          >{{ previewActionReason.text }}</span>
          <span
            v-else-if="showFileDrop"
            class="receipt-drop-tip"
          >
            <span aria-hidden="true">↓</span>
            {{ fileDragActive ? '松开即可添加报销材料' : '可将文件拖到此卡片' }}
          </span>
        </span>
      </template>
    </el-alert>
    <el-alert
      v-if="expense.ocrUnavailable && !props.submitted"
      title="自动识别当前不可用"
      description="请手工补充费用信息，并核对材料用途。"
      type="warning"
      :closable="false"
      show-icon
      class="receipt-alert"
    />
    <MaterialStateRecoveryNotice
      v-if="materialRecoveryMessage && !materialRecoveryFileId && !linkedMaterialRecovery"
      :message="materialRecoveryMessage"
      :busy="durableBusy"
      :loading="refreshingDraft"
      class="receipt-alert"
      @reload="emit('refresh-draft', $event)"
    />
    <el-alert
      v-if="unresolvedReceipts.length"
      :title="`${unresolvedReceipts.length} 张票据的自动识别结果待确认`"
      description="请逐张选择“添加到费用明细”或“仅作为材料保留”，处理完成后即可提交。"
      type="warning"
      :closable="false"
      show-icon
      class="receipt-alert"
    />
    <MaterialBatchProgress
      v-if="batchFiles.length"
      :entries="batchFiles"
      :linked-items="linkedItemsByFileId"
      :active="batchActive"
      :disabled="durableBusy"
      :mobile="props.mobile"
      :retrying-key="retryingBatchFile"
      :retrying-recognition="status.isRetryingDurableRecognition"
      :visible-file-error="visibleFileError"
      @review="focusMaterial"
      @retry="retryBatchFile"
      @remove="removeFailedBatchFile"
    />
    <UnlinkedMaterialList
      :mobile="props.mobile"
      :submitted="props.submitted"
      :files="durableFiles"
      :unlinked="unlinkedDurableFiles"
      :status="status"
      :association="association"
      :source-actions="sourceActions"
      :recovery="unlinkedMaterialRecovery"
      :preview-loading="previewLoading"
      :durable-action-disabled-reason="durableActionDisabledReason"
      :expense-item-limit-reason="expenseItemLimitReason"
      @preview="openMaterialPreview"
      @edit="openMaterialEditor"
      @retry="retryDurableRecognition"
      @delete="removeDurableFile"
      @refresh-draft="emit('refresh-draft', $event)"
    />
    <ActionableAlert
      v-if="!expense.generalMode && expense.categoryLoadError && !props.submitted"
      :message="expense.categoryLoadError"
      class="category-load-error"
    >
      <template #actions>
        <el-button
          type="primary"
          link
          :loading="expense.categoriesLoading"
          :disabled="props.readonly"
          @click="expense.loadCategories(true)"
        >
          重新加载费用类别
        </el-button>
      </template>
    </ActionableAlert>
    <el-empty
      v-if="expense.items.length === 0 && !visibleFiles.length"
      description="还没有费用明细"
      :image-size="80"
    />
    <header
      v-if="expense.items.length > 0 && !props.submitted"
      ref="expenseItemsHeading"
      class="expense-section-heading expense-section-heading--neutral"
      data-testid="expense-items-group"
      tabindex="-1"
    >
      <strong>已计入费用明细</strong>
      <span>{{ expense.items.length }} 笔</span>
    </header>
    <ExpenseItemList
      :mobile="props.mobile"
      :readonly="props.readonly"
      :submitted="props.submitted"
      :materials="materials"
      :status="status"
      :recovery="linkedMaterialRecovery"
      :allow-purged="showLockedFileMetadata"
      :shared-action-reason="sharedMaterialActionReason"
      :disabled-reason="durableActionDisabledReason"
      :inline-category-disabled="inlineCategoryDisabled"
      :batch-active="batchActive"
      :preview-loading="previewLoading"
      @preview="openMaterialPreview"
      @purpose="openMaterialEditor"
      @retry="retryDurableRecognition"
      @edit="expenseEditor?.openExpenseReview($event)"
      @delete="removeItem"
      @manage="(item, kind) => expenseEditor?.openProofPicker(item, kind)"
      @itinerary="expenseEditor?.openItineraryPicker($event)"
      @refresh-draft="emit('refresh-draft', $event)"
    />
  </el-card>

  <ExpenseAssociationDialog
    v-if="props.mobile"
    v-model="expenseAssociationVisible"
    :file-name="expenseAssociationFile?.name ?? ''"
    :options="expenseAssociationOptions"
    :disabled="Boolean(durableActionDisabledReason)"
    :append-to="props.dialogContainer"
    @select="chooseExpenseAssociation"
    @close-auto-focus="nextTick(restoreExpenseAssociationFocus)"
    @closed="finishMaterialDialog('expense-association')"
  />
  <MaterialPreviewDialog
    ref="previewDialog"
    :submitted="props.submitted"
    @closed="finishMaterialDialog('preview')"
  />
  <ExpenseItemEditor
    ref="expenseEditor"
    :mobile="props.mobile"
    :readonly="props.readonly"
    :submitted="props.submitted"
    :dialog-container="props.dialogContainer"
    :materials="materials"
    :uploads="editorUploads"
    :preview-loading="previewLoading"
    :preview-open="Boolean(previewDialog?.visible)"
    @preview="openMaterialPreview"
    @closed="finishMaterialDialog"
  />
  <MaterialEditDialog
    v-model="materialEditorVisible"
    :file="materialEditorFile"
    :mobile="props.mobile"
    :disabled="Boolean(durableActionDisabledReason)"
    :saving="materialEditorSaving"
    :linked-count="materialEditorLinkedCount"
    :unlinkable="Boolean(materialEditorLink)"
    :error="materialEditorError"
    @dismiss-error="materialEditorError = ''"
    @save="saveMaterialKind"
    @unlink="unlinkEditedMaterial"
    @closed="nextTick(restoreMaterialEditorFocus)"
  >
    <template #original>
      <MaterialPreviewContent :controller="editingMaterialPreview" />
    </template>
  </MaterialEditDialog>
</template>

<style scoped>
.reimbursement-card {
  --expense-desktop-action-width: 56.5px;
  --expense-desktop-action-gap: 8px;
}
.reimbursement-card--mobile {
  --expense-mobile-card-action-width: 64px;
  --expense-mobile-card-action-height: 44px;
}
.reimbursement-card--submitted :deep(.expense-materials .material-actions),
.reimbursement-card--submitted :deep(.expense-materials .material-needed) { display: none; }
.reimbursement-card--submitted :deep(.expense-section-heading:first-child) { margin-top: 0; }
.receipt-upload-button { min-width: 148px; }
:deep(.expense-section-heading) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 34px;
  margin-top: 20px;
  padding: 4px 12px;
  border-radius: 8px;
  background: var(--expense-list-background);
}
:deep(.expense-section-heading--neutral) { background: var(--expense-section-heading-background); }
:deep(.expense-section-heading--warning) { background: var(--el-color-warning-light-9); }
:deep(.expense-section-heading > strong) { font-size: var(--expense-font-size-emphasis); }
:deep(.expense-section-heading > span) {
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
  white-space: nowrap;
}
:deep(.expense-section-heading--warning > span) { color: var(--expense-warning-text-color); }
.reimbursement-card > :deep(.el-card__body) { container: expense-card / inline-size; }
.card-header--mobile {
  display: grid;
  grid-template-areas:
    "heading heading clear"
    "manual upload upload";
  grid-template-columns: minmax(0, 1fr) minmax(0, .55fr) minmax(0, .8fr);
  align-items: center;
  gap: 12px 8px;
}
.reimbursement-card:not(.reimbursement-card--mobile) .receipt-header-actions { margin-inline-start: auto; justify-content: flex-end; }
.card-header--mobile .receipt-card-heading { grid-area: heading; }
.card-header--mobile .action-help { grid-column: 1 / -1; text-align: left; }
.receipt-header-actions--mobile { display: contents; }
.receipt-header-actions--mobile .manual-item-button,
.receipt-header-actions--mobile .mobile-upload-button { width: 100%; min-height: 44px; padding-inline: 8px; }
.receipt-header-actions--mobile .mobile-upload-button { grid-area: upload; }
.receipt-header-actions--mobile .manual-item-button { grid-area: manual; }
.receipt-header-actions--mobile .clear-files-button { grid-area: clear; justify-self: end; width: auto; min-height: 32px; }
.pending-uploads-notice {
  margin-bottom: 14px;
  padding: 12px 14px;
  border: 1px solid var(--el-color-warning-light-7);
  border-radius: 10px;
  background: var(--el-color-warning-light-9);
  font-size: var(--expense-font-size-supporting);
  line-height: 1.6;
}
.pending-uploads-details { flex: 1 1 220px; min-width: 0; }
.pending-uploads-heading { display: flex; align-items: center; gap: 8px; color: var(--expense-warning-text-color); font-size: var(--expense-font-size-body); }
.pending-uploads-details ul { margin: 4px 0 0; padding-left: 20px; overflow-wrap: anywhere; }
.pending-uploads-details p { margin: 4px 0 0; color: var(--expense-supporting-text-color); }
.pending-uploads-refresh {
  margin-left: auto;
  min-height: 36px;
  font-weight: 600;
}
.reimbursement-card--mobile .pending-uploads-refresh { min-height: 44px; }
.reimbursement-card--mobile :deep(.el-card__header) { padding: 16px; }
.reimbursement-card--mobile :deep(.el-card__body) { padding: 16px; }
.reimbursement-card--mobile .section-note {
  display: block;
  margin: 4px 0 0;
  font-size: var(--expense-font-size-meta);
  line-height: 1.45;
}
.upload-guidance:not(.upload-guidance--mobile) :deep(.el-alert__content) { flex: 1; min-width: 0; }
.upload-guidance + .category-load-error { margin-top: 12px; }
.upload-guidance-heading { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 16px; }
.receipt-drop-tip { color: var(--expense-info-text-color); font-size: var(--expense-font-size-supporting); font-weight: 600; }
.receipt-drop-tip span { border-bottom: 1px solid currentColor; }
.receipt-drop-active { border-color: var(--el-color-primary-light-3); box-shadow: 0 0 0 2px var(--el-color-primary-light-7); }
.upload-guidance--mobile :deep(.el-alert__content) { min-width: 0; }
.upload-guidance--mobile :deep(.el-alert__title) { font-size: var(--expense-font-size-body); }
.upload-guidance--mobile :deep(.el-alert__description) { margin-top: 2px; line-height: 1.5; }
@media (max-width: 640px) {
  .receipt-header-actions > .el-button + .el-button { margin-left: 0; }
}
</style>
