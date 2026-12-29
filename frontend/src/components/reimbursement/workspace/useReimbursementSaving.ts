import { inputSignature } from '@/utils/reimbursementInput'
import { computed, ref, watch } from 'vue'
import { useReimbursementSaveCoordinator } from '@/components/reimbursement/useReimbursementSaveCoordinator'
import { apiErrorCode, apiErrorMessage } from '@/api/errors'
import { useExpenseStore } from '@/stores/expense'
import { sameDepartment, saveScope, useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ReimbursementDraft, ReimbursementRelatedApprovalSelection } from '@/types/reimbursements'
import { shortNotice } from '@/utils/shortNotice'
import type { ReimbursementSession } from './useReimbursementSession'
import type { ReimbursementActivity } from './useReimbursementActivity'
import { approvalSelection, cloneRelatedApprovalSelections, relatedSignature, type ReimbursementFormInput } from './useReimbursementFormInput'

/** Approval changes and ordinary edits use the same per-draft write queue and readback rules. */
export function useReimbursementSaving(
  session: ReimbursementSession,
  activity: ReimbursementActivity,
  form: ReimbursementFormInput,
  actions: {
    hydrate: (draft: ReimbursementDraft) => void
    revealAttention: (kind: 'save') => Promise<void>
    refreshOptionsAfterError: (error: unknown) => Promise<void>
  },
) {
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const { sessionScope, isCurrentDraft, isGeneral, trackedSubmission } = session
  const {
    formReadOnly, changingDepartment, initializingWorkspace,
    delegationRevoked, applyDelegationDenial, workspaceGuards, saving, saveError,
    saveRequiresReload, expiredDraftId, unavailableDraftId, confirmingDraftReload,
    verifyingRelatedApprovals, relatedApprovalRetry,
  } = activity
  const {
    generalApprovalIds, queuedGeneralApprovalIds, selectedRelatedApprovals, currentFormInput, inputDirty, relatedDirty, formDirty,
    acceptAuthoritativeRelatedApprovals, hasSavedInput, matchesSavedInput, matchesSavedApprovals, applyInput, beginSave,
    acknowledgeSave,
  } = form

  const { hydrate, revealAttention, refreshOptionsAfterError } = actions

  const generalApprovalError = ref('')
  watch([sessionScope, () => drafts.currentDraft?.id], () => {
    generalApprovalError.value = ''
    queuedGeneralApprovalIds.value = null
  }, { flush: 'sync' })
  const saveBlockedByMaterials = computed(() => drafts.busy || drafts.runningOcrFiles.length > 0)
  const saveCoordinator = useReimbursementSaveCoordinator({
    target: () => ({ scope: sessionScope(), draftId: drafts.currentDraft?.id }),
    canAutosave: () => Boolean(sessionScope()) && !changingDepartment.value
      && !initializingWorkspace.value && !formReadOnly.value && !saveBlockedByMaterials.value
      && !confirmingDraftReload.value && !workspaceGuards.value.approvalPending && formDirty.value,
    autosave: () => flushAutosave(),
  })
  const scheduleAutosave = saveCoordinator.schedule

  async function saveGeneralApprovalSelection(ids: string[]): Promise<void> {
    if (!isGeneral.value || formReadOnly.value || drafts.busy || verifyingRelatedApprovals.value) return
    const scope = sessionScope()
    const draftId = drafts.currentDraft?.id
    verifyingRelatedApprovals.value = true
    generalApprovalError.value = ''
    const changed = JSON.stringify(ids) !== JSON.stringify(generalApprovalIds.value)
    let sent = false
    try {
      await flushAutosave()
      if (!isCurrentDraft(scope, draftId) || inputDirty.value || saveRequiresReload.value) return
      if (!changed) {
        queuedGeneralApprovalIds.value = null
        return
      }
      sent = true
      const saved = await drafts.saveGeneralApprovals(ids)
      if (isCurrentDraft(scope, draftId)) hydrate(saved)
    } catch (error) {
      if (isCurrentDraft(scope, draftId)) {
        // A rejected approval write restores the server's choice. An unsent
        // choice stays editable until the expense write can be confirmed.
        queuedGeneralApprovalIds.value = !sent && changed ? [...ids] : null
        if (!sent) return
        const latest = drafts.currentDraft
        if (latest && ['DRAFT', 'REVIEW_READY'].includes(latest.status)
          && !latest.workspaceRetired && !latest.recoveryPending
          && JSON.stringify(latest.input.generalApprovalIds ?? []) === JSON.stringify(ids)
          && inputSignature(currentFormInput.value) === inputSignature(latest.input)) {
          drafts.mutationError = ''
          hydrate(latest)
        } else {
          generalApprovalError.value = apiErrorMessage(error, '关联审批保存失败，请重试')
          if (drafts.revisionConflict) saveRequiresReload.value = true
          void refreshOptionsAfterError(error)
        }
      }
    } finally {
      if (scope === sessionScope()) verifyingRelatedApprovals.value = false
    }
  }

  function lastApprovalScope(draft = drafts.currentDraft): string {
    return JSON.stringify([sessionScope(), draft?.id, draft?.revision, draft?.relatedApprovals])
  }

  function acceptApprovalReadback(draft: ReimbursementDraft): boolean {
    // A timeout can reveal another page's selection. Pause subsidy sync before
    // it can rebuild the trips and discard unsaved adjustments.
    if (!matchesSavedApprovals(draft.relatedApprovals)
      && relatedSignature(draft.relatedApprovals.map(approvalSelection)) !== relatedSignature(selectedRelatedApprovals.value)) {
      saveRequiresReload.value = true
      // A failed removal of the last approval must show the server's choices.
      if (selectedRelatedApprovals.value.length) return false
    }
    acceptAuthoritativeRelatedApprovals()
    if (hasSavedInput() && !matchesSavedInput(draft.input)) {
      saveRequiresReload.value = true
    }
    return !saveRequiresReload.value
  }

  function reconcileRelatedApprovalsFromServer(
    targetSignature: string,
    draftId: string,
    scope: string,
    isRemoval: boolean,
    lastRemovalScope?: string,
  ): 'accepted' | 'restored' | 'conflict' | 'stale' {
    const draft = drafts.currentDraft
    if (
      !draft
      || !isCurrentDraft(scope, draftId)
      || relatedSignature(selectedRelatedApprovals.value) !== targetSignature
    ) return 'stale'
    if (!acceptApprovalReadback(draft)) return 'conflict'
    if (relatedSignature(selectedRelatedApprovals.value) === targetSignature
      && (isRemoval || draft.input.accountingSourceVerified === true)) return 'accepted'
    // A failed removal may have loaded another tab's choices. An empty target
    // alone is never permission to remove the newly loaded approvals.
    if (lastRemovalScope && lastRemovalScope !== lastApprovalScope()) {
      saveRequiresReload.value = true
      return 'conflict'
    }
    return 'restored'
  }

  async function verifyRelatedApprovals(
    selections: ReimbursementRelatedApprovalSelection[],
    recheckRemoval = false,
  ): Promise<'accepted' | 'restored' | 'conflict' | 'stale'> {
    const requestedSelections = cloneRelatedApprovalSelections(selections)
    const targetSignature = relatedSignature(requestedSelections)
    const original = drafts.currentDraft
    if (!original) return 'stale'
    const remainingIds = new Set(requestedSelections.map(selection => selection.processInstanceId))
    const isRemoval = requestedSelections.length < original.relatedApprovals.length
      && targetSignature === relatedSignature(original.relatedApprovals
        .filter(approval => remainingIds.has(approval.processInstanceId)).map(approvalSelection))
    let lastRemovalScope = isRemoval && !requestedSelections.length ? lastApprovalScope(original) : undefined
    const draftId = original.id
    const originalScope = saveScope(original, drafts.files, drafts.pendingUploads)
    const scope = sessionScope()
    relatedApprovalRetry.value = null
    verifyingRelatedApprovals.value = true
    selectedRelatedApprovals.value = requestedSelections

    // Even a rejected request may have reached the server. Use the same readback for both outcomes.
    function finishVerification(failure?: { error: unknown }) {
      const result = reconcileRelatedApprovalsFromServer(targetSignature, draftId, scope, isRemoval, lastRemovalScope)
      if (result === 'conflict' || result === 'stale') return result
      const message = drafts.mutationError
      drafts.mutationError = ''
      if (result === 'restored') {
        const reason = failure
          ? message || (failure.error instanceof Error ? failure.error.message : '出差审批核验失败，请重新选择或重试')
          : '所选出差审批未保存，请重新选择或重试'
        relatedApprovalRetry.value = { selections: requestedSelections, lastRemovalScope, message: reason }
        if (failure) void refreshOptionsAfterError(failure.error)
      }
      return result
    }

    try {
      if (expense.legacySubsidyReviewRequired && expense.trip.tripType === 'same_city_project'
        && !drafts.currentDraft?.relatedApprovals.length
        && !drafts.currentDraft?.input.editingState?.legacySubsidyReviewRequired) {
        await flushAutosave({ includeRelated: false })
        if (!isCurrentDraft(scope, draftId)) return 'stale'
      }
      return await saveCoordinator.run(async () => {
        // A preceding save may have read another tab's revision. Only advance
        // to our acknowledged input with the same approvals and materials.
        const current = drafts.currentDraft
        if (!current || delegationRevoked.value || relatedSignature(selectedRelatedApprovals.value) !== targetSignature) return 'stale'
        if (saveRequiresReload.value || current.revision !== original.revision && (
          !sameDepartment(original.department, current.department) || !matchesSavedInput(current.input)
          || saveScope(current, drafts.files, drafts.pendingUploads) !== originalScope
        )) {
          saveRequiresReload.value = true
          return 'conflict'
        }
        // The queue can advance to this page's acknowledged expense save.
        if (lastRemovalScope) lastRemovalScope = lastApprovalScope(current)
        if (saveError.value && inputDirty.value) {
          // The preceding expense write was not confirmed. Keep this unsent
          // choice for explicit retry without applying its accounting fields.
          if (lastRemovalScope) {
            if (!acceptApprovalReadback(current)) return 'conflict'
            if (!current.relatedApprovals.length) return 'restored'
          }
          relatedApprovalRetry.value = {
            selections: requestedSelections, lastRemovalScope, queued: true, message: '出差审批尚未核验，请重试保存',
          }
          return 'restored'
        }
        await drafts.saveRelatedApprovals(requestedSelections, recheckRemoval ? current.revision : undefined)
        return finishVerification()
      })
    } catch (error) {
      if (isCurrentDraft(scope, draftId) && applyDelegationDenial(scope, error)) {
        acceptAuthoritativeRelatedApprovals()
        return 'restored'
      }
      return finishVerification({ error })
    } finally {
      if (scope === sessionScope()) {
        verifyingRelatedApprovals.value = false
        if (!saveError.value) scheduleAutosave()
        if (drafts.currentDraft?.id === draftId && relatedApprovalRetry.value) void revealAttention('save')
      }
    }
  }

  async function reconfirmRelatedApprovals(): Promise<void> {
    await verifyRelatedApprovals(selectedRelatedApprovals.value)
  }

  async function retrySave(): Promise<void> {
    if (verifyingRelatedApprovals.value || formReadOnly.value) return
    if (queuedGeneralApprovalIds.value) return saveGeneralApprovalSelection(queuedGeneralApprovalIds.value)
    const retry = relatedApprovalRetry.value
    if (!retry || (saveError.value && !retry.queued)) return flushAutosave().catch(() => undefined)
    const removalBase = retry.lastRemovalScope ? drafts.currentDraft : undefined
    if (retry.lastRemovalScope && retry.lastRemovalScope !== lastApprovalScope(removalBase)) {
      relatedApprovalRetry.value = null
      shortNotice.warning('报销单已变化，请核对后重新选择审批')
      return
    }
    if (retry.queued && inputDirty.value) {
      const scope = sessionScope()
      const draftId = drafts.currentDraft?.id
      try { await flushAutosave({ includeRelated: false }) }
      catch { return }
      if (!isCurrentDraft(scope, draftId) || retry !== relatedApprovalRetry.value
        || inputDirty.value || formReadOnly.value || verifyingRelatedApprovals.value) return
      if (retry.lastRemovalScope && retry.lastRemovalScope !== lastApprovalScope()) {
        saveRequiresReload.value = true
        return
      }
    }
    if (retry.retryDepartment) return retry.retryDepartment()
    await verifyRelatedApprovals(retry.selections, Boolean(retry.lastRemovalScope))
  }
  const fileOperationPause = new Error('请等待材料处理完成后重试')

  async function flushAutosave(options: { includeRelated?: boolean; requirePreviousSave?: boolean } = {}): Promise<void> {
    await saveCoordinator.run(async () => {
      const includeRelated = options.includeRelated !== false && !relatedApprovalRetry.value?.queued
      // Never enqueue a snapshot behind a file mutation: its references can already
      // be deleted by the time the queued save runs. The idle watcher retries using
      // the latest form; explicit preview/submit must not treat a skipped save as success.
      if (drafts.busy) throw fileOperationPause
      if (delegationRevoked.value) throw new Error('代报权限已失效，请返回本人报销')
      if (saveRequiresReload.value) throw new Error('请先核对最新报销内容')
      if (options.requirePreviousSave && saveError.value && inputDirty.value) throw new Error(saveError.value)
      if (!drafts.currentDraft || (!inputDirty.value && !(includeRelated && relatedDirty.value))) return
      if (saveBlockedByMaterials.value) throw fileOperationPause
      const draftId = drafts.currentDraft.id
      const scope = sessionScope()
      saving.value = true
      saveError.value = ''
      try {
        // Keep typing enabled, save snapshots, and never hydrate an older response over live edits.
        while ((inputDirty.value || (includeRelated && relatedDirty.value))
          && isCurrentDraft(scope, draftId)) {
          if (saveBlockedByMaterials.value) throw fileOperationPause
          // A selection made while this save was in flight owns the next
          // queue entry. Do not also send it from this loop.
          if (includeRelated && relatedDirty.value && verifyingRelatedApprovals.value) break
          // Verify the selected approvals first. Their company/budget values are
          // server-owned and should not wait behind unrelated form autosaves.
          if (includeRelated && relatedDirty.value) {
            const selections = cloneRelatedApprovalSelections(selectedRelatedApprovals.value)
            await drafts.saveRelatedApprovals(selections)
            if (!isCurrentDraft(scope, draftId)) return
            if (!acceptApprovalReadback(drafts.currentDraft)) throw new Error('请先核对最新报销内容')
          }
          if (inputDirty.value) {
            if (saveBlockedByMaterials.value) throw fileOperationPause
            const snapshot = beginSave()
            const retry = relatedApprovalRetry.value
            const base = drafts.currentDraft
            const pendingRemoval = retry?.lastRemovalScope === lastApprovalScope(base) ? retry : null
            const previousScope = pendingRemoval && saveScope(base, drafts.files, drafts.pendingUploads)
            const saved = await drafts.saveDraft(snapshot)
            if (!isCurrentDraft(scope, draftId)) return
            acknowledgeSave(snapshot)
            // Only our acknowledged expense save may advance the removal retry.
            if (pendingRemoval && pendingRemoval === relatedApprovalRetry.value && matchesSavedInput(saved.input)
              && sameDepartment(base.department, saved.department)
              && saveScope(saved, drafts.files, drafts.pendingUploads) === previousScope) {
              pendingRemoval.lastRemovalScope = lastApprovalScope(saved)
            }
          }
        }
      } catch (error) {
        if (error !== fileOperationPause && isCurrentDraft(scope, draftId)) {
          if (includeRelated && relatedDirty.value && !verifyingRelatedApprovals.value) acceptApprovalReadback(drafts.currentDraft)
          if (apiErrorCode(error) === 'REIMBURSEMENT_DRAFT_EXPIRED') expiredDraftId.value = draftId
          applyDelegationDenial(scope, error)
          saveError.value = drafts.mutationError || (error instanceof Error ? error.message : '自动保存失败')
          void refreshOptionsAfterError(error)
        }
        throw error
      } finally { if (isCurrentDraft(scope, draftId)) saving.value = false }
    })
  }
  watch(currentFormInput, scheduleAutosave, { deep: true })
  watch(selectedRelatedApprovals, () => {
    if (!relatedApprovalRetry.value?.queued) scheduleAutosave()
  }, { deep: true })
  watch(formReadOnly, (readOnly) => {
    if (readOnly) saveCoordinator.cancelScheduled()
    else if (!saveError.value) scheduleAutosave()
  })
  watch(() => drafts.revisionConflict, (conflict) => {
    if (conflict && drafts.currentDraft && !trackedSubmission.value) saveRequiresReload.value = true
  }, { flush: 'sync' })
  watch(saveBlockedByMaterials, () => {
    // A file operation becoming idle should resume saving. Our own failed save
    // must keep the existing explicit-retry behavior, not retry every 600 ms.
    if (!saving.value && !saveError.value) scheduleAutosave()
  })

  function resetSave(): void {
    saveCoordinator.reset()
    relatedApprovalRetry.value = null
    queuedGeneralApprovalIds.value = null
  }

  function restoreInput(draft: ReimbursementDraft): void {
    applyInput(draft)
    queuedGeneralApprovalIds.value = null
    saveError.value = ''
    saveRequiresReload.value = false
    drafts.revisionConflict = false
    expiredDraftId.value = ''
    unavailableDraftId.value = ''
    relatedApprovalRetry.value = null
  }

  return {
    generalApprovalError, saveGeneralApprovalSelection,
    verifyRelatedApprovals, reconfirmRelatedApprovals, retrySave, flushAutosave,
    scheduleAutosave, restoreInput, resetSave, fileOperationPause, saveCoordinator,
  }
}

export type ReimbursementSaving = ReturnType<typeof useReimbursementSaving>
