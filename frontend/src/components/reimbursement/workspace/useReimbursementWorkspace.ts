import { ElMessageBox } from 'element-plus'
import { computed, nextTick, ref } from 'vue'
import {
  emptyReimbursementInput, type LegacyWorkspace, type WorkspaceReadContext,
} from '@/components/reimbursement/useReimbursementWorkspaceReader'
import { apiErrorMessage } from '@/api/errors'
import { openReimbursementWorkspace } from '@/api/reimbursements'
import { useAuthStore } from '@/stores/auth'
import { useExpenseStore } from '@/stores/expense'
import { sameDepartment, saveScope, useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import type {
  ReimbursementDraft, ReimbursementDraftSummary, ReimbursementRelatedApprovalSelection,
} from '@/types/reimbursements'
import { shortNotice } from '@/utils/shortNotice'
import type { ReimbursementEditor } from './useReimbursementEditor'

/** Resolve the current workspace, including legacy choices and uncertain replacements, before opening a draft. */
export function useReimbursementWorkspace(editor: ReimbursementEditor) {
  const {
    session, activity, form, savingFlow, viewport,
    hydrate, showWorkspaceReimbursement, refreshOptionsAfterError,
  } = editor
  const { revealAttention } = editor.attention
  const auth = useAuthStore()
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const submission = useReimbursementSubmissionStore()
  const {
    sessionScope, isDisposed, isGeneral, historyOrigin, selectableDepartments, trackedSubmission,
    workspaceReader, generalScopeOptions,
  } = session
  const {
    formReadOnly, generalDepartmentConfirmed, changingDepartment, newEntryOpen, initializingWorkspace,
    initializationError, departmentBindingError, bindingApprovalDepartment, workspaceGuards,
    saving, saveError, saveRequiresReload, workspaceNewRetry, workspaceActionError,
    workspaceConfirmationRequired, confirmingDraftReload, replacingTemplate,
    templateMismatch, reimbursementOptionsUnavailable, draftExpired, draftUnavailable, delegationRevoked,
    canReplaceOutdatedForm, generalDepartmentRequired, needsReimbursementDepartment,
  } = activity
  const {
    companyValue, budgetCodeValue, generalApprovalIds, selectedRelatedApprovals, formDirty,
    hasUnsavedUserChanges, acceptAuthoritativeRelatedApprovals, matchesSavedInput,
    matchesSavedApprovals,
  } = form
  const { verifyRelatedApprovals, scheduleAutosave } = savingFlow
  const { returnToApprovalStep } = viewport

  const departmentWorkspaceReady = ref(false)
  const generalDepartment = ref('')
  const legacyWorkspace = ref<LegacyWorkspace>()
  const legacyDrafts = computed(() => legacyWorkspace.value?.items ?? [])
  const choosingLegacyDraft = ref(false)
  const firstTravelReadbackPending = ref(false)
  type ReplacementReadResult = { kind: 'unchanged' } | { kind: 'conflict' } | { kind: 'stale' } | { kind: 'empty' }
    | { kind: 'loaded'; draft: ReimbursementDraft }
  const pendingNewApproval = ref<ReimbursementRelatedApprovalSelection | null>(null)
  let initializationPromise: Promise<void> | null = null
  let initializationScope = ''
  let initializedScope = ''
  // Exiting a locked, expired or recovering workspace remains available even
  // when its read-only notice also offers to reload the saved receipt.
  const nonEditableSource = computed(() => drafts.currentDraft?.status === 'LOCKED'
    || draftExpired.value || draftUnavailable.value || drafts.currentDraft?.recoveryPending)
  const hasRestartableReimbursement = computed(() => Boolean(drafts.currentDraft
    && (trackedSubmission.value || nonEditableSource.value || expense.items.length
      || selectedRelatedApprovals.value.length || drafts.files.length || drafts.pendingUploads.length
      || (isGeneral.value && (companyValue.value || budgetCodeValue.value
        || generalApprovalIds.value.length))
      || expense.includeSubsidy)))
  const canStartNewReimbursement = computed(() => Boolean(drafts.currentDraft && !historyOrigin.value
    && !delegationRevoked.value && !saving.value && (!saveRequiresReload.value || nonEditableSource.value)
    && hasRestartableReimbursement.value && !initializingWorkspace.value && !drafts.currentDraft.workspaceRetired
    && !workspaceGuards.value.recordChangeBlocked))

  async function openSavedWorkspace(
    chosen: ReimbursementDraftSummary, options: { workspace?: LegacyWorkspace; restoreExisting?: boolean } = {},
  ): Promise<void> {
    const origin = auth.session
    const scope = sessionScope()
    if (!origin || choosingLegacyDraft.value) return
    choosingLegacyDraft.value = true
    try {
      const workspace = options.workspace
      if (workspace) await ElMessageBox.confirm(
        `保留「${chosen.department?.name ?? '原部门'}」这笔报销。其余 ${workspace.items.length - 1} 笔旧报销将退出工作区，普通未提交材料会清理；已提交记录及在途任务继续保留。`,
        '选择保留的当前报销', { confirmButtonText: '保留这笔', cancelButtonText: '返回核对', type: 'warning' },
      )
      if (isDisposed() || scope !== sessionScope()) return
      const selection = workspace?.workspaceVersion
        ? { workspaceVersion: workspace.workspaceVersion, expectedRevision: chosen.revision }
        : (workspace?.items ?? [chosen]).map(d => ({ id: d.id, revision: d.revision }))
      const result = await openReimbursementWorkspace(chosen.id, selection, generalScopeOptions.value)
      if (isDisposed() || scope !== sessionScope()) return
      bindingApprovalDepartment.value = true
      auth.applyReimbursementContext({ ...origin, ...result })
      generalDepartmentConfirmed.value = true
      legacyWorkspace.value = undefined
      await nextTick()
      bindingApprovalDepartment.value = false
      // The previous read belongs to the old department scope; start a fresh one.
      forgetInitialization()
      await initializeWorkspace(true, options.restoreExisting)
    } catch (error) {
      if (!isDisposed() && auth.session?.user.userId === origin.user.userId && error !== 'cancel' && error !== 'close') {
        initializationError.value = apiErrorMessage(error, '无法打开保留的报销，请重新加载后核对')
      }
    } finally { choosingLegacyDraft.value = false }
  }

  async function readReplacementResult(previousId: string, context: WorkspaceReadContext): Promise<ReplacementReadResult> {
    const workspace = await workspaceReader.list(context)
    if (workspace.kind === 'stale' || !workspaceReader.accepts(context) || drafts.currentDraft?.id !== previousId) return { kind: 'stale' }
    if (workspace.kind === 'legacy') throw new Error('发现多笔旧报销，请重新加载并选择保留哪一笔')
    if (workspace.kind === 'empty') return { kind: 'empty' }
    const latest = workspace.draft, previous = drafts.currentDraft
    if (!formDirty.value && latest.id === previousId && latest.revision === previous.revision && latest.status === previous.status
      && Boolean(latest.recoveryPending) === Boolean(previous.recoveryPending)
      && Boolean(latest.workspaceRetired) === Boolean(previous.workspaceRetired)) {
      workspaceConfirmationRequired.value = false
      return { kind: 'unchanged' }
    }
    let conflict = false, preserveEdits = false
    const loaded = await workspaceReader.load(context, latest.id, { accept: ({ draft: incoming, files, pendingUploads }) => {
      if (incoming.id !== previousId || !formDirty.value) return true
      const editable = ['DRAFT', 'REVIEW_READY'].includes(incoming.status) && !incoming.recoveryPending
      if (!editable || !matchesSavedInput(incoming.input)
        || !sameDepartment(previous.department, incoming.department)
        || saveScope(previous, drafts.files, drafts.pendingUploads) !== saveScope(incoming, files, pendingUploads)
        || !matchesSavedApprovals(incoming.relatedApprovals)) {
        conflict = true
        return false
      }
      preserveEdits = true
      return true
    } })
    if (loaded.kind === 'stale' || !workspaceReader.accepts(context)) return { kind: 'stale' }
    if (conflict) {
      workspaceConfirmationRequired.value = false
      saveRequiresReload.value = true
      saveError.value = '服务器中的报销状态或内容已变化，本页修改已保留，请核对最新报销内容'
      return { kind: 'conflict' }
    }
    if (loaded.kind === 'rejected') throw new Error(loaded.message || '当前报销读取期间已变化，请重新核对')
    workspaceConfirmationRequired.value = false
    drafts.mutationError = ''
    return preserveEdits ? { kind: 'unchanged' } : loaded
  }

  async function confirmCurrentWorkspace(): Promise<void> {
    const previousId = drafts.currentDraft?.id
    if (!previousId || !sessionScope() || !workspaceConfirmationRequired.value || initializingWorkspace.value) return
    const context = workspaceReader.begin()
    initializingWorkspace.value = true
    try {
      const result = await readReplacementResult(previousId, context)
      if (!workspaceReader.accepts(context) || result.kind === 'stale') return
      if (result.kind === 'empty') {
        if (!await openEditableReimbursement(false, context)) return
        if (!workspaceReader.accepts(context)) return
        pendingNewApproval.value = null
        await returnToApprovalStep()
        if (!workspaceReader.accepts(context)) return
      } else if (result.kind === 'loaded') {
        await showWorkspaceReimbursement(result.draft)
        if (!workspaceReader.accepts(context) || drafts.currentDraft?.id !== result.draft.id) return
        pendingNewApproval.value = null
        await returnToApprovalStep()
        if (!workspaceReader.accepts(context)) return
      }
      workspaceActionError.value = ''
      drafts.mutationError = ''
    } catch {
      if (workspaceReader.accepts(context)) workspaceActionError.value = '暂时无法核对当前报销，请稍后重试'
    } finally {
      if (workspaceReader.accepts(context)) { initializingWorkspace.value = false; scheduleAutosave() }
    }
  }

  async function openEditableReimbursement(
    replaceCurrent = false,
    context = workspaceReader.begin(),
  ): Promise<boolean> {
    if (legacyDrafts.value.length > 1) throw new Error('请先选择保留哪一笔当前报销')
    const previous = replaceCurrent && drafts.currentDraft
      ? { id: drafts.currentDraft.id, revision: drafts.currentDraft.revision } : undefined
    let created: ReimbursementDraft
    try {
      created = await drafts.createDraft(emptyReimbursementInput(drafts.reimbursementKind), true, auth.session?.selectedDepartment ?? undefined, previous)
    } catch (error) {
      if (!workspaceReader.accepts(context)) return false
      if (!previous || drafts.currentDraft?.id !== previous.id) throw error
      workspaceConfirmationRequired.value = true
      let result: ReplacementReadResult
      try { result = await readReplacementResult(previous.id, context) }
      catch { throw new Error('无法确认新开结果，请先核对当前报销') }
      if (!workspaceReader.accepts(context) || result.kind === 'stale') return false
      if (result.kind === 'empty') return openEditableReimbursement(false, context)
      if (result.kind === 'conflict') {
        drafts.mutationError = ''
        workspaceActionError.value = ''
        void revealAttention('save')
        return false
      }
      if (result.kind === 'unchanged') throw error
      created = result.draft
    }
    if (!workspaceReader.accepts(context) || drafts.currentDraft?.id !== created.id) return false
    workspaceConfirmationRequired.value = false
    expense.reset()
    await showWorkspaceReimbursement(created)
    if (!workspaceReader.accepts(context) || drafts.currentDraft?.id !== created.id) return false
    if (templateMismatch.value) await drafts.loadReimbursementOptions()
    return workspaceReader.accepts(context) && drafts.currentDraft?.id === created.id
  }

  async function runWorkspaceInitialization(scope: string, restoreExisting: boolean): Promise<void> {
    const context = workspaceReader.begin()
    if (context.scope !== scope) return
    initializingWorkspace.value = true
    initializationError.value = ''
    try {
      const loadDisplayOptions = () => Promise.all([
        expense.loadCategories(), drafts.loadReimbursementOptions({ reuseRecent: restoreExisting }),
      ])
      const workspace = restoreExisting ? await workspaceReader.list(context)
        : (await Promise.all([loadDisplayOptions(), workspaceReader.list(context)]))[1]
      if (workspace.kind === 'stale' || !workspaceReader.accepts(context)) return
      // Only the current reimbursement is restored; replaced work is never
      // rediscovered merely because a background submission changed status.
      legacyWorkspace.value = workspace.kind === 'legacy' ? workspace : undefined
      const recent = workspace.kind === 'current' ? workspace.draft : undefined
      if (workspace.kind === 'legacy') return
      const currentDepartment = selectableDepartments.value.find(d => d.id === recent?.department.id)
      if (recent && (!auth.session?.selectedDepartment || (currentDepartment
        && (currentDepartment.id !== auth.session.selectedDepartment.id
          || currentDepartment.name !== auth.session.selectedDepartment.name)))) {
        await openSavedWorkspace(recent, { restoreExisting })
        return
      }
      if (recent) generalDepartmentConfirmed.value = true
      if (restoreExisting) {
        if (!recent) return
        await loadDisplayOptions()
        if (!workspaceReader.accepts(context)) return
      }
      if (!recent && (auth.status === 'department_required' || generalDepartmentRequired.value)) {
        if (!isGeneral.value && drafts.reimbursementOptionsError) throw new Error(drafts.reimbursementOptionsError)
        departmentWorkspaceReady.value = true
        return
      }
      if (recent) {
        const loaded = await workspaceReader.load(context, recent.id)
        if (loaded.kind === 'stale' || !workspaceReader.accepts(context)) return
        if (loaded.kind === 'rejected') throw new Error(loaded.message || '报销内容加载失败')
        const opened = loaded.draft
        workspaceConfirmationRequired.value = false
        hydrate(opened)
        try {
          await submission.restoreForDraft(opened)
        } catch { /* The submission card renders the recoverable error. */ }
      } else {
        if (drafts.reimbursementOptionsError) throw new Error(drafts.reimbursementOptionsError)
        if (!await openEditableReimbursement(false, context)) return
      }
      if (workspaceReader.accepts(context)) initializedScope = scope
    } catch (error) {
      if (workspaceReader.accepts(context)) initializationError.value = error instanceof Error ? error.message : '报销表单加载失败，请重试'
    } finally {
      if (workspaceReader.accepts(context)) { initializingWorkspace.value = false; scheduleAutosave() }
    }
  }

  function initializeWorkspace(force = false, restoreExisting = false): Promise<void> {
    const scope = sessionScope()
    if (!scope || isDisposed() || changingDepartment.value
      || (!force && initializedScope === scope)) return Promise.resolve()
    if (!restoreExisting && initializationPromise && initializationScope === scope) return initializationPromise
    initializationScope = scope
    const running = runWorkspaceInitialization(scope, restoreExisting).finally(() => {
      if (initializationPromise === running) initializationPromise = null
    })
    initializationPromise = running
    return running
  }

  async function readCurrentAfterFirstApproval(): Promise<void> {
    const scope = sessionScope()
    firstTravelReadbackPending.value = true
    await initializeWorkspace(true, true)
    if (isDisposed() || sessionScope() !== scope || initializationError.value) return
    firstTravelReadbackPending.value = false
    departmentBindingError.value = ''
    acceptAuthoritativeRelatedApprovals()
  }

  function retryWorkspaceInitialization(): Promise<void> {
    return firstTravelReadbackPending.value ? readCurrentAfterFirstApproval() : initializeWorkspace(true)
  }

  async function openCurrentWorkspace(): Promise<void> {
    const draftId = drafts.currentDraft?.id
    const readContext = workspaceReader.capture()
    if (initializingWorkspace.value || drafts.busy || saving.value || confirmingDraftReload.value) return
    if (hasUnsavedUserChanges.value) {
      confirmingDraftReload.value = true
      try {
        await ElMessageBox.confirm(
          '这笔报销已被新开内容替换，本页尚未保存的修改无法再保存。打开当前报销将舍弃这些修改，请先留存需要的内容。',
          '打开当前报销',
          { confirmButtonText: '舍弃本页修改并打开', cancelButtonText: '保留本页', type: 'warning' },
        )
      } catch { return }
      finally { if (workspaceReader.accepts(readContext)) confirmingDraftReload.value = false }
    }
    if (!workspaceReader.accepts(readContext)
      || draftId !== drafts.currentDraft?.id || drafts.busy || saving.value) return
    await initializeWorkspace(true)
  }

  async function newReimbursement(): Promise<void> {
    if (needsReimbursementDepartment.value) {
      if (!newEntryOpen.value) generalDepartment.value = ''
      newEntryOpen.value = true
      await nextTick()
      const target = document.querySelector<HTMLElement>('[data-testid="reimbursement-department-gate"]')
      target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
      target?.focus({ preventScroll: true })
      return
    }
    await startNewInDepartment()
  }

  async function finishNewEntry(selection?: ReimbursementRelatedApprovalSelection): Promise<void> {
    const scope = sessionScope()
    if (!scope || !newEntryOpen.value) return
    await initializeWorkspace()
    if (isDisposed() || scope !== sessionScope() || !newEntryOpen.value) return
    if (canStartNewReimbursement.value) {
      await startNewInDepartment(selection)
      if (!isDisposed() && scope === sessionScope()) newEntryOpen.value = false
      return
    }
    newEntryOpen.value = false
    if (selection && !formReadOnly.value) await verifyRelatedApprovals([selection])
  }

  async function startNewInDepartment(newSelection?: ReimbursementRelatedApprovalSelection): Promise<void> {
    if (!canStartNewReimbursement.value || drafts.busy
      || reimbursementOptionsUnavailable.value || confirmingDraftReload.value) return
    const readContext = workspaceReader.capture()
    const draftId = drafts.currentDraft?.id
    const revision = drafts.currentDraft?.revision
    if (!submission.succeeded || hasUnsavedUserChanges.value) {
      confirmingDraftReload.value = true
      try {
        await ElMessageBox.confirm(
          submission.succeeded
            ? '新开后将舍弃本页未保存的修改，已提交的报销记录会保留。确定新开一笔吗？'
            : submission.status === 'MANUAL_REVIEW'
            ? '新开后将进入空白报销单。原单仍待核对，请勿重复报销同一笔费用。'
            : trackedSubmission.value && submission.status !== 'FAILED_FINAL'
            ? '新开后，本页将填写另一笔报销。上一笔仍会继续提交或核对结果，请勿重复报销同一笔费用。'
            : '新开后将放弃当前填写内容和材料，不能返回继续填写。确定新开一笔吗？',
          '新开一笔报销',
          { confirmButtonText: '确认新开', cancelButtonText: '继续当前报销', type: 'warning' },
        )
      } catch {
        if (workspaceReader.accepts(readContext) && draftId === drafts.currentDraft?.id) {
          confirmingDraftReload.value = false
          if (!saveError.value) scheduleAutosave()
        }
        return
      }
      if (workspaceReader.accepts(readContext)) confirmingDraftReload.value = false
      if (!workspaceReader.accepts(readContext) || draftId !== drafts.currentDraft?.id
        || !canStartNewReimbursement.value || drafts.busy || reimbursementOptionsUnavailable.value) return
      // Only the displayed revision was confirmed. The server also checks it atomically.
      if (revision !== drafts.currentDraft?.revision) {
        saveRequiresReload.value = true
        saveError.value = '确认期间原单已变化，本次未新开。请核对最新报销内容后再确认。'
        return
      }
    }
    const selection = newSelection ?? pendingNewApproval.value
    const context = workspaceReader.begin()
    if (workspaceNewRetry.value !== 'new') workspaceActionError.value = ''
    initializingWorkspace.value = true
    try {
      if (!await openEditableReimbursement(true, context)) return
      if (!workspaceReader.accepts(context)) return
      workspaceActionError.value = ''
      await returnToApprovalStep()
      if (!workspaceReader.accepts(context)) return
      const opened = drafts.currentDraft
      if (opened?.status !== 'DRAFT' && opened?.status !== 'REVIEW_READY') return
      pendingNewApproval.value = null
      if (selection && !opened.relatedApprovals.length) {
        await verifyRelatedApprovals([selection])
      } else if (selection && !opened.relatedApprovals.some((approval) => approval.processInstanceId === selection.processInstanceId)) {
        shortNotice.warning('已打开当前报销并保留原有关联，请在出差审批中核对后再调整。')
      }
    }
    catch (error) {
      if (!workspaceReader.accepts(context)) return
      const message = apiErrorMessage(error, '新报销准备失败')
      if (workspaceConfirmationRequired.value || drafts.mutationError === message) drafts.mutationError = ''
      pendingNewApproval.value = selection
      workspaceActionError.value = message
      workspaceNewRetry.value = workspaceConfirmationRequired.value ? 'confirm' : 'new'
      void refreshOptionsAfterError(error)
    }
    finally {
      if (workspaceReader.accepts(context)) {
        initializingWorkspace.value = false
        if (!saveError.value) scheduleAutosave()
      }
    }
  }

  async function replaceOutdatedForm(): Promise<void> {
    if (!canReplaceOutdatedForm.value || replacingTemplate.value || drafts.busy) return
    const original = drafts.currentDraft
    if (!original) return
    const { id: draftId, revision } = original
    const originalScope = saveScope(original, drafts.files, drafts.pendingUploads)
    const readContext = workspaceReader.capture()
    let context: WorkspaceReadContext | undefined
    const acceptsReplacement = () => context ? workspaceReader.accepts(context)
      : workspaceReader.accepts(readContext)
    replacingTemplate.value = true
    try {
      await ElMessageBox.confirm(
        '将打开新版 OA 表单，当前填写内容和材料不会自动转入。确认后将放弃当前内容，需要重新填写并上传材料。',
        '按新表单重新填写',
        { confirmButtonText: '重新填写', cancelButtonText: '返回查看', type: 'warning' },
      )
      if (!acceptsReplacement() || drafts.currentDraft?.id !== draftId
        || !canReplaceOutdatedForm.value || drafts.busy) return
      // Do not adopt a different editable version under the old consent.
      // The existing review action protects local edits before rehydrating.
      let changed = false
      const adopted = await drafts.loadDraft(draftId, true, ({ draft, files, pendingUploads }) => {
        if (!acceptsReplacement()) return false
        if (draft.status === 'LOCKED' || draft.status === 'EXPIRED' || draft.workspaceRetired || draft.recoveryPending) return true
        changed = draft.revision !== revision || !matchesSavedInput(draft.input)
          || !sameDepartment(original.department, draft.department)
          || saveScope(draft, files, pendingUploads) !== originalScope
        return !changed
      })
      if (!acceptsReplacement()) return
      const latest = drafts.currentDraft
      if (changed || (latest?.id === draftId && latest.revision !== revision && canReplaceOutdatedForm.value)) {
        workspaceActionError.value = ''
        saveRequiresReload.value = true
        saveError.value = '确认期间原单已变化，本次未重新填写。请核对最新报销内容后再确认。'
        return
      }
      if (!adopted || !latest || latest.id !== draftId || drafts.loadError) {
        throw new Error(drafts.loadError || '无法核对原报销状态，请重试')
      }
      if (latest.status === 'LOCKED') {
        hydrate(latest)
        try {
          await submission.restoreForDraft(latest)
        } catch { /* The submission panel shows the recovery action. */ }
        return
      }
      if (!canReplaceOutdatedForm.value || drafts.busy) return
      context = workspaceReader.begin()
      initializingWorkspace.value = true
      if (!await openEditableReimbursement(true, context)) return
      if (acceptsReplacement()) {
        workspaceActionError.value = ''
        await returnToApprovalStep()
      }
    } catch (error) {
      if (!acceptsReplacement()) return
      if (error !== 'cancel' && error !== 'close') {
        const message = apiErrorMessage(error, '无法按新表单重新填写，请重试')
        if (workspaceConfirmationRequired.value || drafts.mutationError === message) drafts.mutationError = ''
        workspaceActionError.value = message
        workspaceNewRetry.value = workspaceConfirmationRequired.value ? 'confirm' : 'replace'
      }
    } finally {
      if (acceptsReplacement()) { replacingTemplate.value = false; initializingWorkspace.value = false }
    }
  }

  function markInitialized(scope: string): void { initializedScope = scope }

  function resetWorkspace(): void {
    departmentWorkspaceReady.value = false
    firstTravelReadbackPending.value = false
    pendingNewApproval.value = null
    workspaceReader.invalidate()
  }

  function forgetInitialization(): void {
    initializedScope = ''
    initializationScope = ''
    initializationPromise = null
  }

  return {
    departmentWorkspaceReady, generalDepartment, legacyWorkspace, legacyDrafts, choosingLegacyDraft,
    firstTravelReadbackPending, pendingNewApproval, hasRestartableReimbursement,
    canStartNewReimbursement, openSavedWorkspace, confirmCurrentWorkspace, openEditableReimbursement,
    initializeWorkspace, readCurrentAfterFirstApproval, retryWorkspaceInitialization,
    openCurrentWorkspace, newReimbursement, finishNewEntry, replaceOutdatedForm, markInitialized,
    resetWorkspace, forgetInitialization,
  }
}

export type ReimbursementWorkspace = ReturnType<typeof useReimbursementWorkspace>
