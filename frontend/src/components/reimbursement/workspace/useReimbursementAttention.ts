import { computed, nextTick, watch, ref } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import {
  REIMBURSEMENT_SUBMISSION_PROGRESS_LABELS, useReimbursementSubmissionStore,
} from '@/stores/reimbursementSubmission'
import type { ReimbursementSession } from './useReimbursementSession'
import type { ReimbursementActivity } from './useReimbursementActivity'

export type AttentionKind = 'save' | 'workspace' | 'options' | 'submission'

export function useReimbursementAttention(
  session: ReimbursementSession,
  activity: ReimbursementActivity,
) {
  const auth = useAuthStore()
  const drafts = useReimbursementDraftStore()
  const submission = useReimbursementSubmissionStore()
  const { sessionScope, isDisposed, historyOrigin } = session
  const {
    expenseItemsCard, initializingWorkspace, pendingDepartmentApproval, visibleSaveError, saveRequiresReload,
    workspaceActionError, confirmingDraftReload, recoveringReimbursement, submitFlowPending,
    reimbursementOptionsUnavailable, templateNeedsAdmin, draftUnavailable,
  } = activity
  const historyVisible = ref(false)
  const attachmentPreviewVisible = ref(false)

  const attentionSuspended = computed(() => Boolean(historyVisible.value || attachmentPreviewVisible.value || pendingDepartmentApproval.value
    || confirmingDraftReload.value || recoveringReimbursement.value || submitFlowPending.value || expenseItemsCard.value?.hasOpenMaterialEditor))
  const pageAttention = computed(() => {
    const draft = drafts.currentDraft
    if (auth.status !== 'authenticated' || !draft || initializingWorkspace.value) return null
    const notice = (kind: AttentionKind, title: string, tone: 'error' | 'warning' = 'error') => ({
      key: JSON.stringify([sessionScope(), draft.id, kind, title]), title, tone,
      target: `[data-attention-target="${kind}"]`,
    })
    if (draft.workspaceRetired && !historyOrigin.value) return notice('workspace', '已新开另一笔报销，请打开当前报销', 'warning')
    if (saveRequiresReload.value) return notice('save', '报销内容已更新，请核对后继续', 'warning')
    if (visibleSaveError.value) return notice('save', '保存失败，内容仍保留在本页')
    if (draftUnavailable.value) return notice('workspace', '当前报销记录已不可用，请新开一笔', 'warning')
    if (workspaceActionError.value) return notice('workspace', workspaceActionError.value)
    if (draft.status !== 'LOCKED' && reimbursementOptionsUnavailable.value) return templateNeedsAdmin.value
      ? notice('options', 'OA 表单需要确认，请查看处理方式', 'warning')
      : notice('options', '暂时无法读取报销表单')
    if (submission.activeDraftId !== draft.id) return null
    if (submission.requestError) return notice('submission', submission.requestError)
    if (submission.status === 'FAILED_FINAL') return notice('submission', '审批未发起，请查看原因')
    if (submission.status === 'MANUAL_REVIEW') return notice('submission', REIMBURSEMENT_SUBMISSION_PROGRESS_LABELS.MANUAL_REVIEW, 'warning')
    if (submission.status === 'FAILED_RETRYABLE') return notice('submission', '提交遇到临时问题，等待自动重试', 'warning')
    return null
  })
  let attentionRevealGeneration = 0

  async function revealAttention(kind?: AttentionKind, explicit = false): Promise<void> {
    const generation = ++attentionRevealGeneration
    const scope = sessionScope()
    const draftId = drafts.currentDraft?.id
    const selector = kind ? `[data-attention-target="${kind}"]` : pageAttention.value?.target
    if (!scope || !draftId || !selector) return
    await nextTick()
    if (isDisposed() || generation !== attentionRevealGeneration || scope !== sessionScope()
      || draftId !== drafts.currentDraft?.id || attentionSuspended.value) return
    const active = document.activeElement
    if (!explicit && active?.matches('input, textarea, select, [contenteditable="true"]')) return
    const target = document.querySelector<HTMLElement>(`.reimbursement-page ${selector}`)
    if (!explicit && target?.contains(active)) return
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    if (target) { target.setAttribute('tabindex', '-1'); target.focus({ preventScroll: true }) }
  }
  watch(workspaceActionError, (message) => { if (message) void revealAttention('workspace') }, { flush: 'post' })

  return {
    historyVisible, attachmentPreviewVisible, attentionSuspended, pageAttention, revealAttention,
  }
}
