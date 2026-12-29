import { nextTick, ref } from 'vue'
import { apiErrorCode } from '@/api/errors'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import type { ReimbursementDraft } from '@/types/reimbursements'
import { reimbursementOptionErrorKind } from '@/utils/reimbursementOptionErrors'
import { useReimbursementActivity } from './useReimbursementActivity'
import { useReimbursementAttention } from './useReimbursementAttention'
import { useReimbursementFormInput } from './useReimbursementFormInput'
import { useReimbursementRecovery } from './useReimbursementRecovery'
import { useReimbursementSaving } from './useReimbursementSaving'
import { useReimbursementSession } from './useReimbursementSession'
import { useReimbursementViewport } from './useReimbursementViewport'

/** One editor per mounted page. Every path that opens a draft restores the same input and receipt state. */
export function useReimbursementEditor(props: { readonly mobile: boolean }) {
  const drafts = useReimbursementDraftStore()
  const submission = useReimbursementSubmissionStore()
  const session = useReimbursementSession()
  const form = useReimbursementFormInput(session)
  const activity = useReimbursementActivity(session, form)
  const viewport = useReimbursementViewport(session, activity, props)
  const attention = useReimbursementAttention(session, activity)
  const { sessionScope, isDisposed, isGeneral } = session
  const { formReadOnly, initializationError } = activity
  const { returnToApprovalStep } = viewport
  const { revealAttention } = attention
  const approvalSelector = ref<{ search?: (reuseRecentOptions: boolean) => Promise<void> } | null>(null)
  const deferredMaterialRevision = ref<string | null>(null)
  const hydratedLockedDraftId = ref('')

  const savingFlow = useReimbursementSaving(session, activity, form, {
    hydrate, refreshOptionsAfterError, revealAttention,
  })
  const recovery = useReimbursementRecovery({
    session, activity, form, savingFlow, viewport, showWorkspaceReimbursement, revealAttention,
  })

  async function showWorkspaceReimbursement(restored: ReimbursementDraft): Promise<void> {
    submission.abort()
    hydrate(restored)
    if (restored.status === 'LOCKED') {
      try { await submission.restoreForDraft(restored) }
      catch { /* Keep the persisted submission and its existing refresh action. */ }
    }
  }

  async function refreshFormOptions(): Promise<void> {
    const scope = sessionScope()
    if (!scope || drafts.loadingReimbursementOptions) return
    await drafts.loadReimbursementOptions()
    await nextTick()
    if (scope === sessionScope() && !isDisposed() && !formReadOnly.value) {
      await approvalSelector.value?.search?.(true)
    }
  }

  async function recoverAccountingOptions(): Promise<void> {
    await returnToApprovalStep()
    await refreshFormOptions()
  }

  async function refreshOptionsAfterError(error: unknown): Promise<void> {
    const kind = reimbursementOptionErrorKind(apiErrorCode(error))
    if (isGeneral.value && (kind === 'selection' || kind === 'rate-limit')) {
      // Review may have saved the catalog before a later approval read was rate limited.
      await drafts.loadReimbursementOptions({ storedOnly: true, background: kind === 'rate-limit' })
    } else if (kind && kind !== 'rate-limit') await refreshFormOptions()
  }

  function hydrate(draft: ReimbursementDraft): void {
    initializationError.value = ''
    recovery.acceptRecoveredDraft(draft)
    deferredMaterialRevision.value = null
    hydratedLockedDraftId.value = draft.status === 'LOCKED' ? draft.id : ''
    savingFlow.restoreInput(draft)
  }

  return {
    session, activity, form, viewport, savingFlow, attention, recovery, props, approvalSelector,
    deferredMaterialRevision, hydratedLockedDraftId, hydrate, showWorkspaceReimbursement,
    refreshFormOptions, recoverAccountingOptions, refreshOptionsAfterError,
  }
}

export type ReimbursementEditor = ReturnType<typeof useReimbursementEditor>
