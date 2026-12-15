import { ElMessageBox } from 'element-plus'
import { onBeforeUnmount, watch } from 'vue'
import { apiErrorCode, apiErrorMessage } from '@/api/errors'
import { getReimbursementDraft } from '@/api/reimbursements'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import type { ReimbursementDraft } from '@/types/reimbursements'
import { shortNotice } from '@/utils/shortNotice'
import type { ReimbursementSession } from './useReimbursementSession'
import type { ReimbursementActivity } from './useReimbursementActivity'
import type { ReimbursementFormInput } from './useReimbursementFormInput'
import type { ReimbursementSaving } from './useReimbursementSaving'
import type { ReimbursementViewport } from './useReimbursementViewport'

const RECOVERY_POLL_INTERVAL_MS = 3_000

/** Retry recovery and follow a pending material copy until the original scope or draft changes. */
interface RecoveryContext {
  session: ReimbursementSession
  activity: ReimbursementActivity
  form: ReimbursementFormInput
  savingFlow: ReimbursementSaving
  viewport: ReimbursementViewport
  showWorkspaceReimbursement: (draft: ReimbursementDraft) => Promise<void>
  revealAttention: (kind: 'workspace') => Promise<void>
}

export function useReimbursementRecovery(context: RecoveryContext) {
  const { session, activity, form, savingFlow, viewport, showWorkspaceReimbursement, revealAttention } = context
  const drafts = useReimbursementDraftStore()
  const submission = useReimbursementSubmissionStore()
  const { sessionScope, isDisposed, workspaceReader } = session
  const {
    expiredDraftId, unavailableDraftId, recoveryErrorOwner, workspaceActionError,
    workspaceConfirmationRequired, recoveringReimbursement, draftExpired, draftUnavailable,
    activeMaterialRecovery,
  } = activity
  const { hasUnsavedUserChanges } = form
  const { scheduleAutosave } = savingFlow
  const { returnToApprovalStep } = viewport

  let recoveryGeneration = 0

  async function recoverFailedReimbursement(): Promise<void> {
    const current = drafts.currentDraft
    const scope = sessionScope()
    if (!current || current.workspaceRetired || draftExpired.value || draftUnavailable.value || workspaceConfirmationRequired.value || recoveringReimbursement.value || drafts.busy) return
    const resumeSourceId = current.recoveryPending ? current.recoverySourceDraftId : undefined
    if (!resumeSourceId && (submission.activeDraftId !== current.id
      || submission.submission?.recoveryAvailability !== 'available')) return
    const sourceId = resumeSourceId ?? current.id
    const generation = ++recoveryGeneration
    const acceptsRecovery = () => !isDisposed() && sessionScope() === scope && generation === recoveryGeneration
    recoveringReimbursement.value = true
    workspaceActionError.value = ''
    try {
      if (hasUnsavedUserChanges.value) {
        await ElMessageBox.confirm(
          '将恢复服务器已保存的报销内容和材料。本页未保存的修改不会带入，继续将舍弃这些修改。',
          '按已保存内容恢复',
          { confirmButtonText: '按已保存内容恢复', cancelButtonText: '保留本页', type: 'warning' },
        )
        if (!acceptsRecovery() || drafts.currentDraft?.id !== current.id || drafts.currentDraft.workspaceRetired) return
      }
      const source = resumeSourceId ? await getReimbursementDraft(resumeSourceId) : current
      if (!acceptsRecovery() || drafts.currentDraft?.id !== current.id || drafts.currentDraft.workspaceRetired || draftExpired.value || draftUnavailable.value) return
      const restored = await drafts.recoverDraft(source.id, source.revision)
      if (!acceptsRecovery()) return
      await showWorkspaceReimbursement(restored)
      if (!acceptsRecovery()) return
      await returnToApprovalStep()
      if (!acceptsRecovery()) return
      if (restored.status === 'LOCKED') shortNotice.success('已打开这笔报销的最新提交状态')
      else if (!restored.recoveryPending) shortNotice.success('已保留报销内容，请核对关联审批和材料后再提交')
    } catch (error) {
      if (!acceptsRecovery()) return
      if (error === 'cancel' || error === 'close') return
      if (apiErrorCode(error) === 'REIMBURSEMENT_DRAFT_NOT_FOUND'
        && resumeSourceId && drafts.currentDraft?.id === current.id) {
        unavailableDraftId.value = current.id
        void revealAttention('workspace')
        return
      }
      if (apiErrorCode(error) === 'REIMBURSEMENT_DRAFT_EXPIRED' && drafts.currentDraft?.id === current.id) {
        expiredDraftId.value = current.id
        if (!resumeSourceId) workspaceActionError.value = apiErrorMessage(error, '保留的材料已过期，请新开报销并重新上传材料')
        return
      }
      workspaceActionError.value = apiErrorMessage(error, '恢复失败，原报销和材料仍保留，请重试')
      recoveryErrorOwner.value = { sourceId, scope, generation }
      // The server may have durably begun a copy before a response was lost.
      try {
        const context = workspaceReader.capture()
        const workspace = await workspaceReader.list(context)
        const latest = workspace.kind === 'current' ? workspace.draft : undefined
        if (acceptsRecovery() && drafts.currentDraft?.id === current.id
          && latest?.recoverySourceDraftId === sourceId) {
          const loaded = await workspaceReader.load(context, latest.id, {
            accept: () => acceptsRecovery() && drafts.currentDraft?.id === current.id,
          })
          if (acceptsRecovery() && workspaceReader.accepts(context) && loaded.kind === 'loaded') await showWorkspaceReimbursement(loaded.draft)
        }
      } catch { /* Preserve the original error and original form; a reload resumes the durable copy. */ }
    }
    finally { if (acceptsRecovery()) { recoveringReimbursement.value = false; scheduleAutosave() } }
  }
  let recoveryRefreshTimer: ReturnType<typeof setTimeout> | undefined
  let recoveryRefreshGeneration = 0
  watch([() => sessionScope(), () => drafts.currentDraft?.id], () => {
    recoveryRefreshGeneration++
  }, { flush: 'sync' })
  watch(() => [sessionScope(), drafts.currentDraft?.id, activeMaterialRecovery.value] as const,
    ([scope, draftId, pending]) => {
      if (recoveryRefreshTimer) clearTimeout(recoveryRefreshTimer)
      if (!scope || !draftId || !pending) return
      const generation = ++recoveryRefreshGeneration
      const acceptsRefresh = () => !isDisposed() && generation === recoveryRefreshGeneration
        && scope === sessionScope() && drafts.currentDraft?.id === draftId && activeMaterialRecovery.value
      const refresh = async (): Promise<void> => {
        try {
          if (!acceptsRefresh()) return
          if (!recoveringReimbursement.value && !drafts.busy) {
            const latest = await getReimbursementDraft(draftId)
            if (!acceptsRefresh() || recoveringReimbursement.value) return
            if (latest.workspaceRetired) {
              drafts.currentDraft = { ...drafts.currentDraft!, workspaceRetired: true }
              return
            }
            if (latest.status === 'EXPIRED') {
              expiredDraftId.value = draftId
              return
            }
            if (!latest.recoveryPending) {
              await drafts.loadDraft(draftId, true)
              if (generation === recoveryRefreshGeneration && !isDisposed() && scope === sessionScope()
                && drafts.currentDraft?.id === draftId) await showWorkspaceReimbursement(drafts.currentDraft)
            }
          }
        } catch (error) {
          if (acceptsRefresh() && apiErrorCode(error) === 'REIMBURSEMENT_DRAFT_NOT_FOUND') {
            unavailableDraftId.value = draftId
          }
          // Transient failures retain the pending state and its explicit retry action.
        }
        finally {
          if (acceptsRefresh()) {
            recoveryRefreshTimer = setTimeout(() => void refresh(), RECOVERY_POLL_INTERVAL_MS)
          }
        }
      }
      recoveryRefreshTimer = setTimeout(() => void refresh(), RECOVERY_POLL_INTERVAL_MS)
    })

  function acceptRecoveredDraft(draft: ReimbursementDraft): void {
    const recoveryError = recoveryErrorOwner.value
    if (recoveryError && !draft.recoveryPending && draft.recoverySourceDraftId === recoveryError.sourceId
      && recoveryError.scope === sessionScope() && recoveryError.generation === recoveryGeneration) {
      workspaceActionError.value = ''
    }
  }

  function invalidateRecovery(): void {
    recoveryGeneration++
  }

  onBeforeUnmount(() => {
    if (recoveryRefreshTimer) clearTimeout(recoveryRefreshTimer)
  })

  return {
    recoverFailedReimbursement, acceptRecoveredDraft, invalidateRecovery,
  }
}
