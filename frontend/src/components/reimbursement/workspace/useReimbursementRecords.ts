import { ElMessageBox } from 'element-plus'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { apiErrorMessage } from '@/api/errors'
import { getOaReimbursementSubmissionForDraft } from '@/api/reimbursements'
import { useAuthStore } from '@/stores/auth'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import type { ReimbursementSubmission } from '@/types/reimbursements'
import { firstVisibleWorkspaceAction, workspaceViewport } from '@/utils/visibleAction'
import type { ReimbursementWorkspace } from './useReimbursementWorkspace'
import type { ReimbursementEditor } from './useReimbursementEditor'

/** Guard saved, material and historical reads against replacement, cancellation and unsaved edits. */
export function useReimbursementRecords(
  editor: ReimbursementEditor,
  workspace: ReimbursementWorkspace,
) {
  const {
    session, activity, form, savingFlow, viewport,
    hydrate, showWorkspaceReimbursement, deferredMaterialRevision, hydratedLockedDraftId,
  } = editor
  const { historyVisible, attachmentPreviewVisible } = editor.attention
  const auth = useAuthStore()
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const submission = useReimbursementSubmissionStore()
  const {
    sessionScope, historyScope, isCurrentDraft, isDisposed, hasReimbursementLogin, historyOrigin,
    selectableDepartments, trackedSubmission, workspaceReader,
  } = session
  const {
    formReadOnly, expenseItemsCard, localUploadFailureReason, generalDepartmentConfirmed,
    changingDepartment, initializingWorkspace, workspaceGuards, saving, refreshingMaterialStatus,
    reloadingMaterialDraft, saveError, saveRequiresReload, workspaceActionError, confirmingDraftReload,
  } = activity
  const { formDirty, hasUnsavedUserChanges } = form
  const { flushAutosave, scheduleAutosave, saveCoordinator } = savingFlow
  const { legacyWorkspace, pendingNewApproval, openEditableReimbursement } = workspace
  const {
    mobileStep, reimbursementPage, restoreWorkspaceFocus, scrollToWorkspaceStart, returnToApprovalStep,
  } = viewport

  const materialStatusError = ref('')
  const materialDraftReloadError = ref('')
  watch(() => drafts.currentDraft?.id, () => {
    materialStatusError.value = ''
    materialDraftReloadError.value = ''
  })
  watch(() => drafts.mutationError, () => { materialDraftReloadError.value = '' }, { flush: 'sync' })
  const historyDetailError = ref('')
  const historyOpeningId = ref('')
  const historicalSubmission = ref<ReimbursementSubmission | null>(null)
  const receiptLoadError = ref('')
  let historyDetailRequest: AbortController | undefined
  const submittedResult = computed(() => historyOrigin.value ? historicalSubmission.value
    : trackedSubmission.value && submission.succeeded ? submission.submission : null)
  const submittedReimbursement = computed(() => drafts.currentDraft?.status === 'LOCKED'
    && hydratedLockedDraftId.value === drafts.currentDraft.id ? submittedResult.value : null)
  const historyObstructed = computed(() => attachmentPreviewVisible.value || expenseItemsCard.value?.hasOpenMaterialEditor)
  const canOpenHistory = computed(() => hasReimbursementLogin.value && !historyOrigin.value
    && !changingDepartment.value && !historyObstructed.value
    && !workspaceGuards.value.recordChangeBlocked && !localUploadFailureReason.value)
  // A transient read or save disables the button without closing an open dialog.
  const historyDisabled = computed(() => !canOpenHistory.value || workspaceGuards.value.recordReadBlocked)

  async function loadSubmittedReceipt(): Promise<void> {
    const result = submittedResult.value
    const scope = sessionScope()
    if (!result || !scope || drafts.loadingCurrentDraft || submittedReimbursement.value) return
    if (hasUnsavedUserChanges.value) {
      // A different tab may have submitted while this page still held real edits.
      // Status discovery is a read, not consent to discard those edits.
      saveRequiresReload.value = true
      saveError.value = '这笔报销已提交，本页未保存的修改仍保留，请核对最新报销内容'
      return
    }
    receiptLoadError.value = ''
    await drafts.loadDraft(result.draftId, true)
    if (isDisposed() || sessionScope() !== scope || submittedResult.value?.draftId !== result.draftId) return
    const locked = drafts.currentDraft
    if (drafts.loadError || locked?.id !== result.draftId || locked.status !== 'LOCKED') {
      receiptLoadError.value = drafts.loadError || '暂未读到本次提交的报销内容，请重试。'
      return
    }
    hydrate(locked)
  }

  async function openSavedReimbursement(
    draftId: string, history?: AbortSignal, materialRead?: 'recovery' | 'status',
  ): Promise<void> {
    const scope = history ? historyScope() : sessionScope()
    let context = workspaceReader.capture()
    const acceptsRead = () => workspaceReader.accepts(context) && !(history && (history.aborted || historyObstructed.value))
      && scope === (history ? historyScope() : sessionScope())
    const previousId = drafts.currentDraft?.id
    if (!scope || workspaceGuards.value.recordReadBlocked || (history && !canOpenHistory.value)) return
    if (!history && draftId !== previousId) return
    if (history && !trackedSubmission.value && formDirty.value && !formReadOnly.value) {
      try {
        await flushAutosave()
        if (formDirty.value) throw new Error('报销内容尚未保存，请核对后再查看记录')
      } catch (error) {
        if (acceptsRead() && previousId === drafts.currentDraft?.id) {
          workspaceActionError.value = error instanceof Error ? error.message : '保存失败，请重试'
        }
        return
      }
    }
    if (!acceptsRead() || previousId !== drafts.currentDraft?.id) return
    if (previousId && hasUnsavedUserChanges.value) {
      confirmingDraftReload.value = true
      saveCoordinator.cancelScheduled()
      try {
        await ElMessageBox.confirm(
          '本页有尚未保存的修改。继续将读取服务器保存的内容，本页未保存的修改会被舍弃。',
          '读取已保存的报销',
          { confirmButtonText: '读取已保存内容', cancelButtonText: '保留本页', type: 'warning' },
        )
      } catch { return }
      finally {
        // Cancelling the history read must still release its own confirmation.
        if (workspaceReader.accepts(context)) { confirmingDraftReload.value = false; scheduleAutosave() }
      }
    }
    if (!acceptsRead() || previousId !== drafts.currentDraft?.id
      || drafts.busy || saving.value || (history && !canOpenHistory.value)) return
    context = workspaceReader.begin()
    saveCoordinator.cancelScheduled()
    initializingWorkspace.value = true
    reloadingMaterialDraft.value = !history && (Boolean(materialRead) || Boolean(localUploadFailureReason.value))
    workspaceActionError.value = ''
    const showReadError = (message: string) => {
      if (history) historyDetailError.value = message
      else if (drafts.currentDraft?.id === draftId && materialRead === 'recovery') materialDraftReloadError.value = message
      else if (drafts.currentDraft?.id === draftId && materialRead === 'status') materialStatusError.value = message
      else workspaceActionError.value = message
    }
    try {
      const receipt = history ? await getOaReimbursementSubmissionForDraft(draftId, { history: true, signal: history }) : null
      if (!acceptsRead()) return
      if (history && (receipt?.status !== 'SUBMITTED' || receipt.draftId !== draftId)) {
        throw new Error('这笔报销的成功回执暂不可用，请重新加载')
      }
      const loaded = await workspaceReader.load(context, draftId, {
        source: history ? 'history' : 'saved', accept: acceptsRead,
      })
      if (!acceptsRead() || loaded.kind === 'stale') return
      if (loaded.kind === 'rejected') {
        showReadError(loaded.message || '这笔报销已不可用，请重新加载报销列表')
        return
      }
      const opened = loaded.draft
      if (history) {
        historyOrigin.value = { draftId: previousId, mobileStep: mobileStep.value, pendingApproval: pendingNewApproval.value }
        pendingNewApproval.value = null
      }
      drafts.mutationError = ''
      materialDraftReloadError.value = ''
      materialStatusError.value = ''
      activity.departmentBindingError.value = ''
      hydrate(opened)
      if (history) historicalSubmission.value = receipt
      else {
        try {
          await submission.restoreForDraft(opened)
        } catch { /* The submission panel shows the recovery action. */ }
      }
      if (!acceptsRead() || drafts.currentDraft?.id !== draftId) return
      if (previousId !== draftId) {
        await returnToApprovalStep()
      }
    } catch (error) {
      if (acceptsRead()) showReadError(apiErrorMessage(error, '报销明细加载失败，请重试'))
    } finally {
      if (workspaceReader.accepts(context)) {
        reloadingMaterialDraft.value = false
        initializingWorkspace.value = false
        scheduleAutosave()
      }
    }
  }

  async function reloadMaterialDraft(event?: MouseEvent): Promise<void> {
    const draftId = drafts.currentDraft?.id
    if (!draftId) return
    await keepMaterialRefreshFocus(event, () => openSavedReimbursement(draftId, undefined, 'recovery'))
  }

  async function keepMaterialRefreshFocus(event: MouseEvent | undefined, refresh: () => Promise<void>): Promise<void> {
    const trigger = event?.currentTarget
    const hadFocus = trigger instanceof HTMLElement && document.activeElement === trigger
    const row = hadFocus ? trigger.closest('[data-material-file-id], .expense-material-file, [data-pending-uploads]') : null
    const draftId = drafts.currentDraft?.id
    const scroll = window.scrollY
    const scope = sessionScope()
    const step = mobileStep.value
    await refresh()
    await nextTick()
    if (!hadFocus || !isCurrentDraft(scope, draftId) || step !== mobileStep.value) return
    if (trigger.isConnected) {
      if (document.activeElement === trigger && window.scrollY === scroll) {
        const bottom = workspaceViewport(trigger).bottom
        const offset = Math.ceil(trigger.getBoundingClientRect().bottom - bottom)
        if (offset > 0) window.scrollBy(0, offset)
      }
      return
    }
    if (document.activeElement !== document.body) return
    const materials = reimbursementPage.value?.querySelector<HTMLElement>('[data-testid="mobile-material-step"]')
    const action = row instanceof HTMLElement ? firstVisibleWorkspaceAction(row) : undefined
    const target = action ?? (materials && firstVisibleWorkspaceAction(materials))
    if (target) target.focus({ preventScroll: true })
    else restoreWorkspaceFocus()
  }

  async function reconcileMaterialRevision(): Promise<void> {
    const draft = drafts.currentDraft
    if (!draft || !sessionScope() || !['DRAFT', 'REVIEW_READY'].includes(draft.status)) return
    if (expenseItemsCard.value?.hasOpenMaterialEditor) {
      deferredMaterialRevision.value = draft.id
      return
    }
    deferredMaterialRevision.value = null
    if (formDirty.value || saveRequiresReload.value) {
      saveRequiresReload.value = true
      drafts.mutationError = '材料状态已更新，请先核对最新报销内容。'
    } else await openSavedReimbursement(draft.id, undefined, 'status')
  }

  async function refreshMaterialStatus(event?: MouseEvent): Promise<void> {
    const draft = drafts.currentDraft
    const scope = sessionScope()
    if (!draft || !scope || drafts.busy || refreshingMaterialStatus.value) return
    refreshingMaterialStatus.value = true
    await keepMaterialRefreshFocus(event, async () => {
      try {
        const result = await drafts.refreshCurrentFiles()
        if (!isCurrentDraft(scope, draft.id)) return
        if (result === 'revision-changed') await reconcileMaterialRevision()
        else materialStatusError.value = ''
      } catch (error) {
        if (isCurrentDraft(scope, draft.id)) {
          materialStatusError.value = apiErrorMessage(error, '材料状态刷新失败，请重试')
        }
      } finally {
        if (scope === sessionScope()) refreshingMaterialStatus.value = false
      }
    })
  }

  function openHistory(): boolean {
    if (!canOpenHistory.value) return false
    historyDetailError.value = ''
    historyVisible.value = true
    return true
  }

  async function chooseHistoryRecord(draftId: string): Promise<void> {
    if (historyOpeningId.value) return
    const request = new AbortController()
    historyDetailRequest = request
    historyOpeningId.value = draftId
    historyDetailError.value = ''
    try { await openSavedReimbursement(draftId, request.signal) }
    finally {
      if (historyDetailRequest === request) {
        historyDetailRequest = undefined
        historyOpeningId.value = ''
        if (historyOrigin.value) historyVisible.value = false
      }
    }
  }

  async function returnFromHistory(): Promise<void> {
    const origin = historyOrigin.value
    const historicalId = drafts.currentDraft?.id
    if (!origin || !historicalId || workspaceGuards.value.recordReadBlocked) return
    if (!sessionScope()) {
      historyOrigin.value = null
      historicalSubmission.value = null
      drafts.reset()
      expense.reset()
      return
    }
    const context = workspaceReader.begin()
    initializingWorkspace.value = true
    workspaceActionError.value = ''
    try {
      const workspace = await workspaceReader.list(context)
      if (workspace.kind === 'stale' || !workspaceReader.accepts(context) || historyOrigin.value !== origin || drafts.currentDraft?.id !== historicalId) return
      if (workspace.kind === 'legacy') {
        legacyWorkspace.value = workspace
        historyOrigin.value = null
        historicalSubmission.value = null
        drafts.reset()
        expense.reset()
        return
      }
      const latest = workspace.kind === 'current' ? workspace.draft : undefined
      if (!latest) {
        // History's type only controls its display. First-entry department
        // selection belongs to the original workspace and must follow this read.
        const needsFirstGeneralDepartment = drafts.reimbursementKind === 'general'
          && selectableDepartments.value.length > 1 && !generalDepartmentConfirmed.value
        if (!auth.session?.selectedDepartment || needsFirstGeneralDepartment) {
          historyOrigin.value = null
          historicalSubmission.value = null
          drafts.reset()
          expense.reset()
          pendingNewApproval.value = null
          mobileStep.value = 'basics'
          return
        }
        if (!await openEditableReimbursement(false, context) || !workspaceReader.accepts(context)) return
        historyOrigin.value = null
        historicalSubmission.value = null
        pendingNewApproval.value = null
        await returnToApprovalStep()
        return
      }
      const loaded = await workspaceReader.load(context, latest.id)
      if (loaded.kind === 'stale' || !workspaceReader.accepts(context)) return
      if (loaded.kind === 'rejected') throw new Error(loaded.message || '当前报销已变化，请重新返回')
      if (drafts.reimbursementKind === 'general') generalDepartmentConfirmed.value = true
      historyOrigin.value = null
      historicalSubmission.value = null
      await showWorkspaceReimbursement(loaded.draft)
      if (!workspaceReader.accepts(context) || drafts.currentDraft?.id !== latest.id) return
      pendingNewApproval.value = latest.id === origin.draftId ? origin.pendingApproval : null
      mobileStep.value = latest.id === origin.draftId ? origin.mobileStep : 'basics'
      await nextTick()
      if (workspaceReader.accepts(context)) scrollToWorkspaceStart()
    } catch (error) {
      if (workspaceReader.accepts(context)) workspaceActionError.value = error instanceof Error ? error.message : '当前报销读取失败，请重试返回'
    } finally {
      if (workspaceReader.accepts(context)) { initializingWorkspace.value = false; scheduleAutosave() }
    }
  }
  watch(historyScope, () => {
    historyVisible.value = false
    historyOrigin.value = null
    historicalSubmission.value = null
  })
  watch(() => expenseItemsCard.value?.hasOpenMaterialEditor, (open) => {
    if (open === false && deferredMaterialRevision.value === drafts.currentDraft?.id) {
      void reconcileMaterialRevision()
    }
  })
  watch(() => submittedResult.value?.draftId, (draftId) => {
    if (draftId) void loadSubmittedReceipt()
  })
  watch(canOpenHistory, (canOpen) => {
    if (!canOpen) historyVisible.value = false
  })
  watch(historyVisible, (visible) => {
    if (visible) return
    historyDetailRequest?.abort()
    historyDetailRequest = undefined
    historyOpeningId.value = ''
  }, { flush: 'sync' })

  function resetReads(): void {
    materialStatusError.value = ''
    materialDraftReloadError.value = ''
    historyVisible.value = false
    historyOrigin.value = null
    historicalSubmission.value = null
    deferredMaterialRevision.value = null
  }
  onBeforeUnmount(() => historyDetailRequest?.abort())

  return {
    materialStatusError, materialDraftReloadError, historyOpeningId,
    historyDetailError, receiptLoadError, submittedResult, submittedReimbursement, historyDisabled,
    loadSubmittedReceipt, openSavedReimbursement, reloadMaterialDraft, refreshMaterialStatus,
    reconcileMaterialRevision, openHistory, chooseHistoryRecord, returnFromHistory,
    resetReads,
  }
}
