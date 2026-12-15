<script setup lang="ts">
import { attachmentKindLabels } from '@/utils/materialKinds'
import { computed } from 'vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import MaterialStateRecoveryNotice from '../MaterialStateRecoveryNotice.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import { useExpenseAssociation } from './useExpenseAssociation'
import { useExpenseStore } from '@/stores/expense'
import type { ReimbursementDraftFile, ReimbursementDraftFileRole } from '@/types/reimbursements'
import { durableOcrSummary, type MaterialRecovery } from '@/utils/receiptFiles'
import {
  MAX_EXPENSE_MATERIALS_PER_KIND,
  materialSubmissionBlockReason,
  needsMaterialConfirmation,
  requiresSinglePageInvoice,
  unlinkedProofLabel,
} from '@/utils/expenseProofs'
import { userFacingRecognitionMessage, type MaterialRecognitionDisplay } from './useMaterialRecognition'
import { useExpenseCategories } from './useExpenseCategories'
import { type ExpenseSourceActions } from './useExpenseSourceActions'

const props = defineProps<{
  mobile: boolean
  submitted: boolean
  files: ReimbursementDraftFile[]
  unlinked: ReimbursementDraftFile[]
  status: Omit<MaterialRecognitionDisplay, 'isDurableRecognitionRunning'>
  association: Pick<ReturnType<typeof useExpenseAssociation>, 'candidates' | 'associate' | 'open'>
  sourceActions: ExpenseSourceActions
  recovery?: MaterialRecovery
  previewLoading: boolean
  durableActionDisabledReason: string
  expenseItemLimitReason: string
}>()
const emit = defineEmits<{
  'refresh-draft': [event: MouseEvent]
  preview: [file: ReimbursementDraftFile]
  edit: [file: ReimbursementDraftFile]
  delete: [file: ReimbursementDraftFile]
  retry: [file: ReimbursementDraftFile, event: MouseEvent]
}>()

const expense = useExpenseStore()
const { expenseCategoryName } = useExpenseCategories()
const {
  recognitionDisplayFile, durableFileError, materialEditDisabledReason, materialDeleteDisabledReason,
  isRetryingDurableRecognition, canRetryDurableRecognition,
} = props.status
const {
  canAdoptDurableRecognition, isUnresolvedDurableOcrFile, hasUnrecognizedReceiptFailure,
  adoptDurableRecognition, ignoreDurableRecognition,
} = props.sourceActions
const { candidates: proofAssociationCandidates, associate: associateUnlinkedProof, open: openExpenseAssociation } = props.association
const durableRoleLabels: Record<ReimbursementDraftFileRole, string> = {
  EXPENSE_SOURCE: '票据',
  ATTACHMENT_ONLY: '行程单/证明材料',
}

const materialGroups = computed(() => {
  if (props.submitted) return props.unlinked.length ? [{ key: 'submitted', blocking: false, files: props.unlinked }] : []
  const pending: ReimbursementDraftFile[] = []
  const association: ReimbursementDraftFile[] = []
  const other: ReimbursementDraftFile[] = []
  for (const file of props.unlinked) {
    if (visibleUnlinkedProofLabel(file)) association.push(file)
    else if (durableSubmissionBlockReason(file)) pending.push(file)
    else other.push(file)
  }
  return [
    { key: 'pending', blocking: true, files: pending },
    { key: 'association', blocking: true, files: association },
    { key: 'other', blocking: false, files: other },
  ].filter(group => group.files.length)
})

type MaterialTag = { label: string; type: 'primary' | 'success' | 'warning' | 'danger' | 'info' }

function materialTag(file: ReimbursementDraftFile): MaterialTag {
  if (isRetryingDurableRecognition(file) && !visibleUnlinkedProofLabel(file)) return { label: '重新识别中', type: 'primary' }
  file = recognitionDisplayFile(file)
  if (file.status === 'RESERVED') return { label: '等待上传', type: file.ocrStale ? 'danger' : 'warning' }
  if (file.status === 'WRITING') return { label: '上传中', type: 'primary' }
  if (file.status === 'FAILED') return { label: '上传失败', type: 'danger' }
  if (file.status === 'DELETING') return { label: '删除中', type: 'primary' }
  if (file.status === 'PURGED') return { label: props.submitted ? '' : '已删除', type: file.ocrStale ? 'danger' : 'info' }
  if (file.ocrStale) return { label: '识别已中断', type: 'danger' }
  if (file.ocrStatus === 'RUNNING') return { label: '识别中', type: 'primary' }
  if (file.ocrStatus === 'FAILED' || (file.ocrStatus === 'NOT_REQUESTED' && props.status.hasError(file.id))) {
    return { label: '识别失败', type: 'danger' }
  }
  if (requiresSinglePageInvoice(file)) return { label: '需拆分', type: 'warning' }
  if (needsMaterialConfirmation(file)) {
    return { label: file.materialClassification?.status === 'pending' ? '等待分类识别' : '待确认用途', type: 'warning' }
  }
  if (!props.submitted && unlinkedProofLabel(file, expense.items)) return { label: '待关联', type: 'warning' }
  if (file.ocrStatus === 'COMPLETE') return { label: '识别完成', type: 'success' }
  if (file.role === 'ATTACHMENT_ONLY' && file.attachmentKind !== 'itinerary') return { label: '', type: 'success' }
  return { label: '等待识别', type: 'warning' }
}

const unlinkedMaterialGroups = computed(() => materialGroups.value.map(group => ({
  ...group,
  files: group.files.map(file => ({ file, tag: materialTag(file) })),
})))

function visibleUnlinkedProofLabel(file: ReimbursementDraftFile): string {
  return unlinkedProofLabel(recognitionDisplayFile(file), expense.items)
}

function isPurgedFile(file: ReimbursementDraftFile | undefined): boolean {
  return file?.status === 'PURGED'
}

function materialPurposeGuidance(file: ReimbursementDraftFile): string {
  const classification = recognitionDisplayFile(file).materialClassification
  if (classification?.status !== 'needs_confirmation' || durableFileError(file)) return ''
  return userFacingRecognitionMessage(classification.reason) || '请确认材料用途。'
}

function durableSubmissionBlockReason(file: ReimbursementDraftFile): string {
  return materialSubmissionBlockReason(file, expense.items, expense.dismissedOcrFileIds, props.files)
}

function materialBlockingDetail(file: ReimbursementDraftFile): string {
  file = recognitionDisplayFile(file)
  if (props.submitted || needsMaterialConfirmation(file)) return ''
  if (isUnresolvedDurableOcrFile(file) && props.expenseItemLimitReason) {
    return `${props.expenseItemLimitReason}，请先移除一笔费用，或将此文件保留为材料。`
  }
  if (hasUnrecognizedReceiptFailure(file)) return '识别失败，未计入费用。'
  if (isUnresolvedDurableOcrFile(file) || (file.attachmentKind === 'waybill' && unlinkedProofLabel(file, expense.items))) {
    return durableSubmissionBlockReason(file)
  }
  return ''
}

function hasDurableFileFailure(file: ReimbursementDraftFile): boolean {
  return file.status === 'FAILED'
    || file.ocrStatus === 'FAILED'
    || file.ocrStale === true
    || Boolean(durableFileError(file))
}
</script>

<template>
  <template
    v-for="group in unlinkedMaterialGroups"
    :key="group.key"
  >
    <header
      class="expense-section-heading"
      :class="{
        'expense-section-heading--warning': group.blocking,
        'expense-section-heading--neutral': group.key === 'other',
      }"
      aria-live="polite"
      :aria-label="props.submitted ? '随报销提交的材料' : '待处理票据和未关联材料'"
      tabindex="-1"
      data-testid="material-workbench"
      :data-material-group="group.key"
    >
      <strong>{{ props.submitted ? '随报销提交的材料' : group.key === 'association' ? '待关联材料' : group.blocking ? '待处理材料' : '其他报销材料' }}</strong>
      <span>{{ group.files.length }} 份</span>
    </header>
    <div
      class="receipt-list"
      :class="{ 'receipt-list--mobile': props.mobile }"
    >
      <p
        v-if="group.key === 'other'"
        class="field-help receipt-list__description"
      >
        随本次报销提交
      </p>
      <article
        v-for="{ file, tag } in group.files"
        :key="file.id"
        class="receipt-row"
        :class="{ 'receipt-row--mobile': props.mobile, 'receipt-row--association': group.key === 'association',
                  'receipt-row--recognition-failed': hasUnrecognizedReceiptFailure(file) }"
        :data-material-file-id="file.id"
        :data-material-confirmation="needsMaterialConfirmation(file) ? file.id : undefined"
        tabindex="-1"
        :aria-label="tag.label ? `${file.name}：${tag.label}` : file.name"
      >
        <div class="receipt-main">
          <div class="receipt-name-line">
            <strong v-if="props.submitted || isPurgedFile(file)">
              {{ file.name }}
            </strong>
            <button
              v-else
              type="button"
              class="receipt-file-preview-link text-action"
              :disabled="file.status !== 'ACTIVE' || previewLoading"
              :title="file.name"
              :aria-label="file.status === 'ACTIVE' ? `预览材料 ${file.name}` : file.name"
              @click="emit('preview', file)"
            >
              <span class="receipt-file-preview-name text-action-label">{{ file.name }}</span>
            </button>
            <span class="receipt-tags">
              <el-tag
                v-if="!needsMaterialConfirmation(file)"
                size="small"
                type="info"
              >
                {{ file.role === 'ATTACHMENT_ONLY' ? attachmentKindLabels[file.attachmentKind ?? 'other'] : durableRoleLabels[file.role] }}
              </el-tag>
              <el-tag
                v-if="tag.label && !hasUnrecognizedReceiptFailure(file)"
                size="small"
                :type="tag.type"
              >
                {{ tag.label }}
              </el-tag>
            </span>
          </div>
          <p
            v-if="materialPurposeGuidance(file)"
            class="field-help receipt-guidance"
          >
            {{ materialPurposeGuidance(file) }}
          </p>
          <p
            v-if="durableOcrSummary(recognitionDisplayFile(file))"
            class="receipt-meta"
          >
            {{ durableOcrSummary(recognitionDisplayFile(file)) }}
          </p>
          <MaterialStateRecoveryNotice
            v-if="recovery?.fileId === file.id"
            :message="recovery.message"
            :busy="recovery.busy"
            :loading="recovery.loading"
            @reload="emit('refresh-draft', $event)"
          />
          <p
            v-else-if="durableFileError(file)"
            class="field-error receipt-error"
            role="alert"
          >
            <RequestErrorMessage :message="durableFileError(file)" />
          </p>
          <p
            v-if="materialBlockingDetail(file)"
            class="receipt-submit-impact"
            :class="{ 'receipt-submit-impact--error': hasDurableFileFailure(file) }"
          >
            {{ materialBlockingDetail(file) }}
          </p>
          <p
            v-if="!props.submitted && visibleUnlinkedProofLabel(file) && !proofAssociationCandidates(recognitionDisplayFile(file)).length"
            class="field-help receipt-guidance"
          >
            {{ file.attachmentKind === 'payment_proof' && expense.items.length
              ? `现有费用均已关联 ${MAX_EXPENSE_MATERIALS_PER_KIND} 份付款凭证，请先解除一份或添加费用。`
              : file.attachmentKind === 'waybill'
                ? '暂无可关联的快递费用，请添加对应发票或调整已有的运单关联。'
                : '暂无可关联费用，请先添加或编辑对应费用，或修改材料用途。' }}
          </p>
        </div>
        <div
          v-if="!props.submitted"
          class="receipt-actions"
        >
          <PendingActionButton
            v-if="isRetryingDurableRecognition(file) || canRetryDurableRecognition(file)"
            class="receipt-action recognition-retry-button material-recognition-retry"
            data-testid="retry-material-recognition"
            :size="props.mobile ? 'default' : 'small'"
            :plain="!hasUnrecognizedReceiptFailure(file)"
            type="primary"
            :busy="isRetryingDurableRecognition(file)"
            :disabled="Boolean(durableActionDisabledReason)"
            :title="durableActionDisabledReason"
            @click="emit('retry', file, $event)"
          >
            重新识别
          </PendingActionButton>
          <el-button
            v-if="props.mobile && visibleUnlinkedProofLabel(file)"
            class="receipt-action"
            type="primary"
            plain
            aria-haspopup="dialog"
            :disabled="Boolean(durableActionDisabledReason) || !proofAssociationCandidates(file).length"
            @click="openExpenseAssociation(file, $event)"
          >
            关联费用
          </el-button>
          <el-dropdown
            v-else-if="visibleUnlinkedProofLabel(file)"
            class="receipt-action"
            trigger="click"
            :max-height="300"
            :disabled="Boolean(durableActionDisabledReason) || !proofAssociationCandidates(file).length"
            @command="associateUnlinkedProof(file, $event)"
          >
            <el-button
              type="primary"
              plain
              size="small"
              :disabled="Boolean(durableActionDisabledReason) || !proofAssociationCandidates(file).length"
            >
              关联费用
            </el-button>
            <template #dropdown>
              <el-dropdown-menu class="proof-association-menu">
                <el-dropdown-item
                  v-for="item in proofAssociationCandidates(file)"
                  :key="item.id"
                  :command="item.id"
                >
                  {{ item.displayDate }} · {{ expenseCategoryName(item) }} · ¥{{ item.amount }} · {{ item.description }}
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <el-button
            v-if="canAdoptDurableRecognition(file)"
            class="receipt-action"
            :size="props.mobile ? 'default' : 'small'"
            plain
            type="primary"
            :disabled="Boolean(durableActionDisabledReason || expenseItemLimitReason)"
            :title="durableActionDisabledReason || expenseItemLimitReason"
            @click="adoptDurableRecognition(file, $event)"
          >
            添加到费用明细
          </el-button>
          <el-button
            v-if="isUnresolvedDurableOcrFile(file)"
            class="receipt-action"
            :size="props.mobile ? 'default' : 'small'"
            plain
            :type="hasUnrecognizedReceiptFailure(file) ? 'default' : 'warning'"
            :disabled="Boolean(durableActionDisabledReason)"
            :title="durableActionDisabledReason"
            @click="ignoreDurableRecognition(file, $event)"
          >
            {{ hasUnrecognizedReceiptFailure(file) ? '保留为附件' : '仅作为材料保留' }}
          </el-button>
          <div class="receipt-file-actions">
            <el-button
              class="receipt-action receipt-action--edit"
              :size="props.mobile ? 'default' : 'small'"
              type="primary"
              plain
              :disabled="Boolean(materialEditDisabledReason(file))"
              :title="materialEditDisabledReason(file) || undefined"
              data-testid="edit-reimbursement-material"
              @click="emit('edit', file)"
            >
              {{ needsMaterialConfirmation(file) && !requiresSinglePageInvoice(file) ? '确认用途' : '编辑' }}
            </el-button>
            <el-button
              class="receipt-action receipt-action--delete"
              :size="props.mobile ? 'default' : 'small'"
              plain
              type="danger"
              :disabled="Boolean(materialDeleteDisabledReason(file))"
              :title="materialDeleteDisabledReason(file) || undefined"
              @click="emit('delete', file)"
            >
              {{ file.status === 'DELETING' ? '重试删除' : '删除' }}
            </el-button>
          </div>
        </div>
      </article>
    </div>
  </template>
</template>

<style scoped>
.proof-association-menu { max-width: min(480px, calc(100vw - 32px)); }
.proof-association-menu :deep(.el-dropdown-menu__item) { white-space: normal; overflow-wrap: anywhere; }
.receipt-actions {
  align-items: center;
  gap: 8px;
}
.receipt-actions :deep(.el-button) {
  margin: 0;
}
.receipt-file-actions { display: contents; }
.receipt-actions :deep(.material-recognition-retry[aria-busy='true'])::after { inset-inline-start: 1px; }
.expense-section-heading + .receipt-list { margin-top: 8px; }
.receipt-list { gap: 12px; }
.receipt-list__description { margin: 0; padding-inline: 12px; }
@container expense-card (width >= 765px) {
  .receipt-list:not(.receipt-list--mobile) { gap: 0; }
  .receipt-list:not(.receipt-list--mobile) .receipt-row {
    padding: 10px 12px;
    border: 0;
    border-bottom: 1px solid var(--el-border-color-lighter);
    border-radius: 0;
  }
  .receipt-list:not(.receipt-list--mobile) .receipt-main { display: grid; gap: 4px; }
  .receipt-list:not(.receipt-list--mobile) .receipt-main > p { margin: 0; }
  .receipt-list:not(.receipt-list--mobile) .receipt-actions {
    max-width: 48%;
    column-gap: var(--expense-desktop-action-gap);
  }
  .receipt-list:not(.receipt-list--mobile) .receipt-file-actions {
    display: grid;
    grid-template-columns: repeat(2, var(--expense-desktop-action-width));
    column-gap: var(--expense-desktop-action-gap);
  }
  .receipt-list:not(.receipt-list--mobile) .receipt-file-actions > :deep(.el-button) {
    width: 100%;
    min-width: 0;
    padding-inline: 4px;
  }
}
.receipt-tags { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
.receipt-submit-impact { color: var(--expense-warning-text-color); font-size: var(--expense-font-size-supporting); }
.receipt-submit-impact--error { color: var(--expense-error-text-color); }
.receipt-list--mobile .receipt-row--mobile {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-items: stretch;
  gap: 12px;
  padding: 14px;
  border-radius: 12px;
  background: var(--el-color-white);
  box-shadow: 0 2px 8px rgba(var(--expense-ink-rgb), 0.04);
}
.receipt-list--mobile .receipt-name-line {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 8px;
}
.receipt-list--mobile .receipt-file-preview-link {
  min-width: 0;
  line-height: 1.45;
}
.receipt-list--mobile .receipt-file-preview-name {
  display: -webkit-box;
  min-width: 0;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.receipt-list--mobile .receipt-tags {
  justify-content: flex-end;
  max-width: 132px;
}
.reimbursement-card--submitted .receipt-list--mobile .receipt-tags { max-width: 156px; }
.receipt-list--mobile .receipt-meta { display: block; margin-top: 7px; font-size: var(--expense-font-size-supporting); }
.receipt-list--mobile .receipt-main > p { margin: 8px 0 0; line-height: 1.55; }
.receipt-list--mobile .receipt-guidance {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--el-color-warning-light-9);
  color: var(--expense-warning-text-color);
}
.receipt-list--mobile .receipt-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  width: 100%;
  margin-top: 0;
  padding-top: 12px;
  border-top: 1px solid var(--el-fill-color);
}
.receipt-list--mobile .receipt-actions :deep(.el-button) {
  flex: 0 0 auto;
  max-width: 100%;
  min-height: var(--expense-mobile-card-action-height);
  margin: 0;
  padding-inline: 12px;
}
.receipt-list--mobile .receipt-actions :deep(:is(.receipt-action--edit, .receipt-action--delete)) {
  min-width: var(--expense-mobile-card-action-width);
}
.receipt-list--mobile .receipt-file-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  max-width: 100%;
  gap: 8px;
}
.receipt-row--association { container: association-material / inline-size; }
.receipt-row--association .receipt-actions { justify-content: flex-end; }
.receipt-row--association .receipt-actions :deep(.el-button),
.receipt-row--association .receipt-actions :deep(.el-dropdown) {
  flex: 0 0 auto;
  width: auto;
  max-width: 100%;
}
@container association-material (width < 280px) {
  .receipt-row--association .receipt-file-actions {
    display: flex;
    flex: 0 0 100%;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
  }
  .receipt-list--mobile .receipt-row--association .receipt-name-line { grid-template-columns: minmax(0, 1fr); }
  .receipt-list--mobile .receipt-row--association .receipt-file-preview-name { display: block; overflow-wrap: anywhere; }
  .receipt-list--mobile .receipt-row--association .receipt-tags { justify-content: flex-start; max-width: none; }
}
.receipt-list .receipt-row.receipt-row--recognition-failed {
  container: material-file / inline-size;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
}
.receipt-row--recognition-failed > .receipt-main { grid-area: 1 / 1; }
.receipt-list .receipt-row--recognition-failed > .receipt-actions {
  grid-area: 1 / 2;
  justify-self: end;
  justify-content: flex-end;
  width: auto;
  max-width: 100%;
  margin: 0;
  padding: 0;
  border: 0;
}
.receipt-row--recognition-failed.receipt-row--mobile .receipt-name-line {
  display: flex;
  flex-wrap: wrap;
}
@container material-file (width < 560px) {
  .receipt-row--recognition-failed > .receipt-main { grid-column: 1 / -1; }
  .receipt-list .receipt-row--recognition-failed > .receipt-actions { grid-area: 2 / 1 / auto / -1; }
  .receipt-list--mobile .receipt-row--recognition-failed > .receipt-actions {
    width: 100%;
  }
}
</style>
