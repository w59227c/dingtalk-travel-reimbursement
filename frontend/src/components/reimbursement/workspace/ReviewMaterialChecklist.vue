<script setup lang="ts">
import { attachmentKindLabels } from '@/utils/materialKinds'
import { computed, nextTick, watch } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ExpenseMaterialFocus } from '@/utils/expenseReview'
import { firstVisibleWorkspaceAction, workspaceViewport } from '@/utils/visibleAction'
import type { reimbursementOutputAvailability } from '../reimbursementOperationPolicy'
import type { ReviewMaterials } from './useReimbursementReviewMaterials'

const props = defineProps<{
  mobile: boolean
  active: boolean
  readonly: boolean
  sessionScope: () => string
  materials: Pick<ReviewMaterials, 'issues' | 'missing'>
  failedUpload: boolean
  notice: ReturnType<typeof reimbursementOutputAvailability>['materialPreviewNotice']
  noticeId: string
}>()
const emit = defineEmits<{ locate: [target: ExpenseMaterialFocus] }>()
const drafts = useReimbursementDraftStore()
const materialChecklistActionSelector = '[data-material-checklist-action]'
const materialChecklistGroups = computed(() => [
  {
    key: 'missing-proofs',
    message: `还有 ${props.materials.missing.length} 笔费用需补材料，补齐后才能提交 OA。`,
    messageId: undefined,
    action: '去补齐',
    rows: props.materials.missing.map(({ item, missing }) => ({
      key: item.id,
      label: item.description || '费用明细',
      amount: item.amount,
      reason: `缺${missing.map(kind => attachmentKindLabels[kind]).join('、')}`,
      target: { itemId: item.id },
    })),
  },
  {
    key: 'pending-materials',
    message: `还有 ${props.materials.issues.length} 份材料待处理，处理后才能预览报销单或提交 OA。`,
    messageId: props.notice === 'material-issue' ? props.noticeId : undefined,
    action: '去处理',
    rows: props.materials.issues.map(({ file, reason, itemId }) => ({
      key: file.id,
      label: file.name,
      amount: undefined,
      reason,
      target: itemId ? { itemId } : { fileId: file.id },
    })),
  },
].filter(group => group.rows.length > 0))

function revealFocusedMaterialAction({ target }: FocusEvent): void {
  if (!props.mobile || !(target instanceof HTMLButtonElement) || !target.matches(':focus-visible')) return
  revealMaterialReviewFocus(target)
}
function revealMaterialReviewFocus(target: HTMLElement): void {
  if (!props.mobile) return
  // Measure after the browser's own keyboard focus scroll.
  window.requestAnimationFrame(() => {
    if (document.activeElement !== target) return
    const { top, bottom } = workspaceViewport(target)
    const box = target.getBoundingClientRect()
    if (!box.height || bottom - top < box.height) return
    const label = target.closest('.material-checklist-row')?.querySelector<HTMLElement>('.material-checklist-detail')
    const labelTop = label?.getBoundingClientRect().top ?? box.top
    const lineHeight = label ? parseFloat(getComputedStyle(label).lineHeight) || box.height : box.height
    const start = Math.min(box.top, labelTop)
    const end = Math.max(box.bottom, labelTop + lineHeight)
    const fits = end - start <= bottom - top
    const revealTop = fits ? start : box.top
    const revealBottom = fits ? end : box.bottom
    if (revealTop < top) window.scrollBy({ top: Math.floor(revealTop - top), behavior: 'instant' })
    else if (revealBottom > bottom) window.scrollBy({ top: Math.ceil(revealBottom - bottom), behavior: 'instant' })
  })
}
watch([materialChecklistGroups, props.sessionScope, () => drafts.currentDraft?.id], async (
  [, scope, draftId], [, previousScope, previousDraftId],
) => {
  if (scope !== previousScope || draftId !== previousDraftId) return
  const trigger = document.activeElement
  if (!(trigger instanceof HTMLButtonElement) || !trigger.matches(materialChecklistActionSelector)) return
  const review = trigger.closest<HTMLElement>('.mobile-step-panel')
  if (!review) return
  const actions = Array.from(review.querySelectorAll<HTMLButtonElement>(materialChecklistActionSelector))
  const index = actions.indexOf(trigger)
  await nextTick()
  if (trigger.isConnected || document.activeElement !== document.body || !review.isConnected
    || scope !== props.sessionScope() || draftId !== drafts.currentDraft?.id
    || !props.active) return

  const adjacent = [...actions.slice(index + 1), ...actions.slice(0, index).reverse()]
  const target = adjacent.find(action => action.isConnected && !action.disabled)
    ?? review.querySelector<HTMLElement>(
      `${materialChecklistActionSelector}:not(:disabled), .review-submission-controls button:not(:disabled, [aria-disabled="true"])`,
    )
    ?? firstVisibleWorkspaceAction(review)
    ?? review
  target.focus({ preventScroll: true })
  if (target !== review) revealMaterialReviewFocus(target)
})
</script>

<template>
  <div
    v-if="!readonly && (failedUpload || drafts.pendingUploads.length || materialChecklistGroups.length)"
    class="material-checklist"
    data-testid="material-checklist"
    @focusin="revealFocusedMaterialAction"
  >
    <ActionableAlert
      v-if="failedUpload"
      message="有文件上传失败，暂不能预览报销单或提交 OA。"
      :message-id="notice === 'failed-upload' ? noticeId : undefined"
      type="warning"
      role="status"
      data-testid="local-upload-failure"
    >
      <template #actions>
        <el-button
          link
          type="primary"
          @click="emit('locate', { upload: 'failed' })"
        >
          去处理失败文件
        </el-button>
      </template>
    </ActionableAlert>
    <ActionableAlert
      v-if="drafts.pendingUploads.length"
      :message="`还有 ${drafts.pendingUploads.length} 份材料尚未完成上传，暂不能预览报销单或提交 OA。`"
      :message-id="notice === 'pending-upload' ? noticeId : undefined"
      type="warning"
      role="status"
    >
      <template #actions>
        <el-button
          link
          type="primary"
          @click="emit('locate', { upload: 'pending' })"
        >
          去查看上传进度
        </el-button>
      </template>
    </ActionableAlert>
    <ActionableAlert
      v-for="group in materialChecklistGroups"
      :key="group.key"
      class="material-checklist-group"
      :message="group.message"
      :message-id="group.messageId"
      type="warning"
      role="status"
    >
      <span
        class="material-checklist-list"
        role="list"
      >
        <span
          v-for="row in group.rows"
          :key="row.key"
          class="material-checklist-row"
          role="listitem"
        >
          <span class="material-checklist-detail">
            {{ row.label }} <span
              v-if="row.amount"
              class="material-checklist-detail-part"
            >· ¥{{ row.amount }}</span> <span class="material-checklist-detail-part">· {{ row.reason }}</span>
          </span>
          <el-button
            link
            type="primary"
            data-material-checklist-action
            :aria-label="`${group.action} ${row.label}`"
            @click="emit('locate', row.target)"
          >
            {{ group.action }}
          </el-button>
        </span>
      </span>
    </ActionableAlert>
  </div>
</template>

<style scoped>
.material-checklist { display: grid; gap: 8px; margin-top: 16px; }
.material-checklist-group :deep(.el-alert__title) { font-weight: 600; }
.material-checklist-detail { display: block; color: var(--expense-warning-text-color); font-weight: 400; }
.material-checklist-group :deep(.el-alert__icon) { align-self: start; }
.material-checklist-list { display: grid; gap: 2px; margin-block-start: 4px; }
.material-checklist-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; }
.material-checklist-row + .material-checklist-row {
  border-block-start: 1px solid var(--el-color-warning-light-8);
  padding-block-start: 2px;
}
.material-checklist-detail-part { display: inline-block; max-inline-size: 100%; }
@container actionable-alert (width < 360px) {
  .material-checklist-row .el-button { min-height: 36px; align-self: start; }
}
</style>
