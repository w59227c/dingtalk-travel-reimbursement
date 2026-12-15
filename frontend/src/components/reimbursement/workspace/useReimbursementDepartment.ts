import { inputSignature } from '@/utils/reimbursementInput'
import axios from 'axios'
import { computed, nextTick, ref } from 'vue'
import { apiErrorCode, apiErrorMessage } from '@/api/errors'
import { getMe, selectDepartmentForGeneralReimbursement } from '@/api/auth'
import { correctReimbursementDepartment } from '@/api/reimbursements'
import { useAuthStore } from '@/stores/auth'
import { readConsistentDraft, sameDepartment, saveScope, useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { AuthSession } from '@/types/auth'
import type {
  ReimbursementDraft, ReimbursementDraftInput, ReimbursementRelatedApprovalSelection,
} from '@/types/reimbursements'
import { shortNotice } from '@/utils/shortNotice'
import { reimbursementDepartments } from './useReimbursementSession'
import type { ReimbursementWorkspace } from './useReimbursementWorkspace'
import type { ReimbursementSwitch } from './useReimbursementSwitch'
import type { ReimbursementEditor } from './useReimbursementEditor'

function matchesCorrectionTarget(draft: ReimbursementDraft, session: AuthSession, requestedId?: string): boolean {
  // Another tab may have already changed the session's selected department.
  // Derive the actual target from the reverified group and current roster.
  const available = reimbursementDepartments(session.departments)
  const origins = new Set(draft.relatedApprovals.map(approval => approval.originatorDepartmentId))
  const fromApprovals = origins.size === 1 ? available.find(item => origins.has(item.id)) : undefined
  const target = fromApprovals ?? (requestedId ? available.find(item => item.id === requestedId)
    : available.length === 1 ? available[0] : undefined)
  return Boolean(target && (!requestedId || target.id === requestedId) && sameDepartment(target, draft.department))
}

/** Department corrections and the first approval share the same explicit-choice and readback safeguards. */
export function useReimbursementDepartment(
  editor: ReimbursementEditor,
  workspace: ReimbursementWorkspace,
  switching: ReimbursementSwitch,
) {
  const { session, activity, form, savingFlow, viewport, hydrate } = editor
  const auth = useAuthStore()
  const drafts = useReimbursementDraftStore()
  const { sessionScope, isCurrentDraft, isDisposed, isGeneral, selectableDepartments } = session
  const {
    formReadOnly, generalDepartmentConfirmed, changingDepartment, generalDepartmentUnconfirmed,
    newEntryOpen, initializationError, departmentBindingError, bindingApprovalDepartment, applyDelegationDenial,
    pendingDepartmentApproval, saveError, saveRequiresReload, verifyingRelatedApprovals, relatedApprovalRetry,
    showDepartmentChange, draftExpired, draftDepartmentInvalid, canRecoverTravelDepartmentFromApproval,
  } = activity
  const {
    selectedRelatedApprovals, inputDirty, formDirty,
    acceptAuthoritativeRelatedApprovals,
  } = form
  const { verifyRelatedApprovals, flushAutosave, scheduleAutosave, saveCoordinator } = savingFlow
  const {
    generalDepartment, legacyDrafts, firstTravelReadbackPending, pendingNewApproval,
    initializeWorkspace, readCurrentAfterFirstApproval, finishNewEntry, markInitialized,
    forgetInitialization,
  } = workspace
  const { reimbursementSwitchRecheck, reimbursementOperationBlock } = switching
  const { mobileStep } = viewport

  const retryDepartmentApproval = ref<ReimbursementRelatedApprovalSelection | null>(null)
  const recheckApprovalDepartment = ref(false)
  const selectedDepartmentChoiceId = ref('')
  let departmentBindingGeneration = 0

  async function openDepartmentPicker(): Promise<void> {
    const draft = drafts.currentDraft
    if (!auth.session || !draft || !showDepartmentChange.value
      || reimbursementOperationBlock.value || reimbursementSwitchRecheck.value) return
    generalDepartment.value = draft.department.id
    selectedDepartmentChoiceId.value = ''
    departmentBindingError.value = ''
    changingDepartment.value = true
    await nextTick()
    document.querySelector<HTMLElement>('[data-testid="reimbursement-department-gate"]')?.focus()
  }

  function closeDepartmentPicker(): void {
    if (bindingApprovalDepartment.value || generalDepartmentUnconfirmed.value) return
    changingDepartment.value = false
    selectedDepartmentChoiceId.value = ''
    departmentBindingError.value = ''
    scheduleAutosave()
  }

  const generalDepartmentSelectionDisabled = computed(() => !generalDepartment.value
    || (changingDepartment.value && saveRequiresReload.value)
    || (changingDepartment.value && !generalDepartmentUnconfirmed.value
      && generalDepartment.value === (drafts.currentDraft?.department.id ?? auth.session?.selectedDepartment?.id)
      && !draftDepartmentInvalid.value))

  async function confirmGeneralDepartment(): Promise<void> {
    const origin = auth.session
    if (!origin || generalDepartmentSelectionDisabled.value || bindingApprovalDepartment.value) return
    const departmentId = generalDepartment.value
    if (changingDepartment.value && drafts.currentDraft) {
      await correctCurrentDepartment(departmentId)
      return
    }
    const leavingEditableDraft = changingDepartment.value && !formReadOnly.value
    const originScope = sessionScope()
    const isCurrent = () => !isDisposed() && isGeneral.value && auth.session === origin && sessionScope() === originScope
    let confirmed = false
    bindingApprovalDepartment.value = true
    departmentBindingError.value = ''
    try {
      if (leavingEditableDraft && !generalDepartmentUnconfirmed.value) {
        await flushAutosave()
        if (!isCurrent()) return
        if (formDirty.value) throw new Error('请先保存当前报销')
      }
      let boundSession: AuthSession
      try {
        const selectedDepartment = await selectDepartmentForGeneralReimbursement(departmentId)
        boundSession = { ...origin, selectedDepartment }
      } catch (error) {
        const latest = await getMe().catch(() => null)
        if (!isCurrent()) return
        if (latest?.user.userId !== origin.user.userId || latest?.csrfToken !== origin.csrfToken
          || (latest.selectedDepartment?.id !== departmentId
            && latest.selectedDepartment?.id !== origin.selectedDepartment?.id)) {
          generalDepartmentUnconfirmed.value = true
          throw new Error('暂时无法确认已切换到哪个部门，请在这里重新选择并确认', { cause: error })
        }
        generalDepartmentUnconfirmed.value = false
        if (latest.selectedDepartment?.id !== departmentId) throw error
        boundSession = latest
      }
      if (!isCurrent()) return
      if (boundSession.selectedDepartment?.id !== departmentId) throw new Error('办理部门已变化，请重新选择')
      auth.applyReimbursementContext(boundSession)
      generalDepartmentUnconfirmed.value = false
      changingDepartment.value = false
      generalDepartmentConfirmed.value = true
      mobileStep.value = 'basics'
      confirmed = true
    } catch (error) {
      if (isCurrent()) departmentBindingError.value = apiErrorMessage(error, '部门确认失败，请重试')
    } finally {
      bindingApprovalDepartment.value = false
    }
    if (confirmed) {
      await nextTick()
      if (isDisposed() || !isGeneral.value || auth.session?.user.userId !== origin.user.userId
        || auth.session?.selectedDepartment?.id !== departmentId) return
      if (newEntryOpen.value) await finishNewEntry()
      else await initializeWorkspace()
    }
  }

  async function correctCurrentDepartment(
    departmentId?: string, selection?: ReimbursementRelatedApprovalSelection,
  ): Promise<void> {
    const origin = auth.session
    const draft = drafts.currentDraft
    let scope = sessionScope()
    if (!origin || !draft || bindingApprovalDepartment.value || saveRequiresReload.value) return
    const accepts = () => isCurrentDraft(scope, draft.id)
    bindingApprovalDepartment.value = true
    departmentBindingError.value = ''
    try {
      try {
        await flushAutosave({ requirePreviousSave: Boolean(selection) })
      } catch (error) {
        if (!selection || !accepts() || !saveError.value || !inputDirty.value
          || saveRequiresReload.value || activity.delegationRevoked.value) throw error
        // This selection needs the department endpoint, even after an independent
        // expense save. Keep the displayed choice out of ordinary approval writes.
        selectedRelatedApprovals.value = [selection]
        relatedApprovalRetry.value = {
          selections: [selection], queued: true, message: '出差审批尚未核验，请重试保存',
          retryDepartment: async () => {
            if (!accepts() || bindingApprovalDepartment.value) return
            relatedApprovalRetry.value = null
            acceptAuthoritativeRelatedApprovals()
            await correctCurrentDepartment(departmentId, selection)
          },
        }
        return
      }
      if (!accepts()) return
      if (formDirty.value) throw new Error('请先保存当前报销')
      const baseline = drafts.currentDraft!
      const expectedRevision = baseline.revision
      const expectedInput = baseline.input
      const expectedScope = saveScope(baseline, drafts.files, drafts.pendingUploads)
      const approvalKey = (approval: { processInstanceId: string; profileKey: string }) =>
        [approval.processInstanceId, approval.profileKey]
      const expectedApprovals = JSON.stringify((selection ? [selection] : baseline.relatedApprovals).map(approvalKey))
      let result
      let boundSession = origin
      try {
        result = await correctReimbursementDepartment(draft.id, expectedRevision, departmentId, selection)
      } catch (error) {
        if (!accepts()) return
        if (apiErrorCode(error) === 'REIMBURSEMENT_DEPARTMENT_CHOICE_REQUIRED' && selection) {
          pendingDepartmentApproval.value = selection
          selectedDepartmentChoiceId.value = ''
          return
        }
        if (apiErrorCode(error) && axios.isAxiosError(error) && error.response && error.response.status < 500) {
          if (['REIMBURSEMENT_DRAFT_REVISION_CONFLICT', 'REIMBURSEMENT_DRAFT_REPLACED',
            'REIMBURSEMENT_DRAFT_LOCKED', 'REIMBURSEMENT_RECOVERY_PENDING',
            'REIMBURSEMENT_DRAFT_EXPIRED', 'REIMBURSEMENT_WORKSPACE_SELECTION_REQUIRED'].includes(apiErrorCode(error)!)) {
            saveRequiresReload.value = true
          }
          throw error
        }
        // A successful write may lose its response. Read the same record and the
        // actual Session before deciding; never create a replacement on retry.
        const [record, identity] = await Promise.allSettled([
          readConsistentDraft(draft.id, { reimbursementContext: origin.reimbursementContext ?? null }),
          getMe(origin.reimbursementContext),
        ])
        if (!accepts()) return
        for (const result of [record, identity]) {
          if (result.status === 'rejected' && applyDelegationDenial(scope, result.reason)) return
        }
        const read = record.status === 'fulfilled' ? record.value : null
        const latest = read?.draft
        const session = identity.status === 'fulfilled' ? identity.value : null
        const businessInput = (input: ReimbursementDraftInput) => inputSignature(!isGeneral.value
          ? { ...input, companyValue: '', budgetCodeValue: '', project: null, accountingSourceVerified: false }
          : input)
        if (!read || !latest || !session || session.user.userId !== origin.user.userId
          || session.csrfToken !== origin.csrfToken || latest.id !== draft.id
          || session.operator?.userId !== origin.operator?.userId
          || latest.revision !== expectedRevision + 1
          || latest.workspaceRetired || latest.recoveryPending || !['DRAFT', 'REVIEW_READY'].includes(latest.status)
          || businessInput(latest.input) !== businessInput(expectedInput)
          || !matchesCorrectionTarget(latest, session, departmentId)
          || JSON.stringify(latest.relatedApprovals.map(approvalKey)) !== expectedApprovals
          // Reverification replaces approval metadata. The template and the
          // entire material list must still match what the user was shown.
          || saveScope({ ...latest, relatedApprovals: baseline.relatedApprovals }, read.files, read.pendingUploads) !== expectedScope) {
          saveRequiresReload.value = true
          throw error
        }
        boundSession = session
        result = { draft: latest, selectedDepartment: latest.department,
          reimbursementContext: session.reimbursementContext }
      }
      if (!accepts()) return
      if (drafts.currentDraft?.revision !== expectedRevision || formDirty.value) {
        saveRequiresReload.value = true
        throw new Error('更正部门期间报销内容已变化，请核对最新报销内容')
      }
      // Suppress workspace reinitialization while adopting this same record.
      bindingApprovalDepartment.value = true
      auth.applyReimbursementContext({ ...boundSession, selectedDepartment: result.selectedDepartment,
        ...(result.reimbursementContext ? { reimbursementContext: result.reimbursementContext } : {}) }, draft.id)
      scope = sessionScope()
      await nextTick()
      if (!accepts()) return
      drafts.currentDraft = result.draft
      hydrate(result.draft)
      changingDepartment.value = false
      generalDepartmentConfirmed.value = true
      selectedDepartmentChoiceId.value = ''
      pendingDepartmentApproval.value = null
      markInitialized(scope)
    } catch (error) {
      if (accepts() && !applyDelegationDenial(scope, error)) {
        departmentBindingError.value = apiErrorMessage(error, '部门更正失败，请核对当前报销后重试')
          + (saveRequiresReload.value && changingDepartment.value ? '。请取消更换，核对最新报销内容。' : '')
      }
    } finally {
      if (!isDisposed() && scope === sessionScope()) {
        bindingApprovalDepartment.value = false
        verifyingRelatedApprovals.value = false
        if (!saveError.value) scheduleAutosave()
      }
    }
  }

  async function chooseTravelApprovalForDepartment(
    selections: ReimbursementRelatedApprovalSelection[],
  ): Promise<void> {
    if (bindingApprovalDepartment.value) return
    const selection = selections.at(-1)
    if (!selection) {
      selectedRelatedApprovals.value = []
      pendingDepartmentApproval.value = null
      selectedDepartmentChoiceId.value = ''
      verifyingRelatedApprovals.value = false
      return
    }
    await resolveDepartmentForApproval(selection)
  }

  async function resolveDepartmentForApproval(
    selection: ReimbursementRelatedApprovalSelection,
    selectedDepartmentId?: string,
  ): Promise<void> {
    if (bindingApprovalDepartment.value || firstTravelReadbackPending.value) return
    if (drafts.currentDraft && !newEntryOpen.value && (!formReadOnly.value || draftDepartmentInvalid.value)) {
      await correctCurrentDepartment(selectedDepartmentId, selection)
      return
    }
    const generation = ++departmentBindingGeneration
    let scope = sessionScope()
    const acceptsBinding = () => !isDisposed() && generation === departmentBindingGeneration && scope === sessionScope()
    const requestedSelections = [selection]
    const openFirstDraft = !drafts.currentDraft && !newEntryOpen.value
    const explicitSwitch = changingDepartment.value && !isGeneral.value
    const saveSource = explicitSwitch ? !formReadOnly.value && formDirty.value : inputDirty.value
    saveCoordinator.cancelScheduled()
    verifyingRelatedApprovals.value = true
    if (!explicitSwitch) selectedRelatedApprovals.value = requestedSelections
    bindingApprovalDepartment.value = true
    departmentBindingError.value = ''
    retryDepartmentApproval.value = null
    try {
      const preserveInput = auth.status === 'authenticated' && drafts.currentDraft && saveSource
      if (preserveInput) {
        await flushAutosave({ includeRelated: explicitSwitch })
        if (!acceptsBinding()) return
      }
      const previousScope = sessionScope()
      const resolution = await auth.selectDepartmentFromTravelApproval(
        selection,
        selectedDepartmentId,
        Boolean(drafts.currentDraft && !newEntryOpen.value),
        openFirstDraft,
      )
      if (isDisposed() || generation !== departmentBindingGeneration || !resolution.isCurrent()) return
      // Selecting the approval can legitimately change the department. Adopt only
      // the session change performed by this still-current authenticated request.
      scope = sessionScope()
      bindingApprovalDepartment.value = true
      verifyingRelatedApprovals.value = true
      if (resolution.selectionRequired || !resolution.selectedDepartment) {
        pendingDepartmentApproval.value = selection
        selectedDepartmentChoiceId.value = ''
        return
      }
      recheckApprovalDepartment.value = false
      pendingDepartmentApproval.value = null
      selectedDepartmentChoiceId.value = ''
      if (openFirstDraft || resolution.reservedDraftId) {
        await readCurrentAfterFirstApproval()
        return
      }
      if (explicitSwitch) {
        changingDepartment.value = false
          mobileStep.value = 'basics'
        if (scope === previousScope) return
      }
      if (!drafts.currentDraft || sessionScope() !== previousScope) {
        forgetInitialization()
        await initializeWorkspace(true)
        if (!acceptsBinding()) return
      }
      const opened = drafts.currentDraft
      if (!opened) throw new Error(initializationError.value || '报销表单加载失败，请重试')
      if (newEntryOpen.value) {
        acceptAuthoritativeRelatedApprovals()
        bindingApprovalDepartment.value = false
        verifyingRelatedApprovals.value = false
        await finishNewEntry(selection)
        return
      }
      const alreadyLinked = opened.relatedApprovals.some(
        (item) => item.processInstanceId === selection.processInstanceId,
      )
      if (alreadyLinked) {
        acceptAuthoritativeRelatedApprovals()
        drafts.mutationError = ''
        saveError.value = ''
        return
      }
      if (!['DRAFT', 'REVIEW_READY'].includes(opened.status) || opened.recoveryPending
        || opened.workspaceRetired || draftExpired.value) {
        pendingNewApproval.value = selection
        return
      }
      if (opened.relatedApprovals.length) {
        acceptAuthoritativeRelatedApprovals()
        shortNotice.warning('已打开当前报销并保留原有关联，请在出差审批中核对后再调整。')
        return
      }
      await verifyRelatedApprovals(requestedSelections)
    } catch (error) {
      if (!acceptsBinding()) return
      if (applyDelegationDenial(scope, error)) {
        acceptAuthoritativeRelatedApprovals()
        return
      }
      const code = apiErrorCode(error)
      if (openFirstDraft && (code === null || [
        'REIMBURSEMENT_CURRENT_EXISTS', 'REIMBURSEMENT_DEPARTMENT_CORRECTION_REQUIRED',
        'REIMBURSEMENT_WORKSPACE_SELECTION_REQUIRED', 'INTERNAL_ERROR',
      ].includes(code))) {
        // Manual fallback may still be open when another tab creates a draft.
        pendingDepartmentApproval.value = null
        selectedDepartmentChoiceId.value = ''
        await readCurrentAfterFirstApproval()
        if (!acceptsBinding() || drafts.currentDraft || legacyDrafts.value.length) return
        if (firstTravelReadbackPending.value) {
          departmentBindingError.value = '暂时无法确认当前报销，请重新加载后继续'
          return
        }
      }
      if (!explicitSwitch) acceptAuthoritativeRelatedApprovals()
      verifyingRelatedApprovals.value = false
      const message = apiErrorMessage(error, '无法读取出差审批的所在部门，请重试')
      if (auth.status === 'authenticated' && !drafts.currentDraft) {
        initializationError.value = message
        if (newEntryOpen.value) retryDepartmentApproval.value = selection
      }
      else if (!saveError.value && !saveRequiresReload.value) {
        if (drafts.currentDraft) recheckApprovalDepartment.value = true
        departmentBindingError.value = message
      }
    } finally {
      if (acceptsBinding()) {
        bindingApprovalDepartment.value = false
        if (!pendingDepartmentApproval.value) verifyingRelatedApprovals.value = false
        scheduleAutosave()
      }
    }
  }

  function updateRelatedApprovals(
    selections: ReimbursementRelatedApprovalSelection[],
  ): void {
    if (canRecoverTravelDepartmentFromApproval.value) {
      const selection = selections.at(-1)
      if (selection) void resolveDepartmentForApproval(selection)
      return
    }
    const firstSelection = selections.length === 1 && selectedRelatedApprovals.value.length === 0
      ? selections[0]
      : undefined
    if (!firstSelection || (selectableDepartments.value.length <= 1 && !draftDepartmentInvalid.value)) {
      void verifyRelatedApprovals(selections)
      return
    }
    const candidate = drafts.travelApprovals.find(
      (approval) => approval.processInstanceId === firstSelection.processInstanceId,
    )
    const currentDepartmentId = drafts.currentDraft?.department.id ?? auth.session?.selectedDepartment?.id
    if (!recheckApprovalDepartment.value && candidate?.originatorDepartmentId === currentDepartmentId) {
      void verifyRelatedApprovals(selections)
      return
    }
    void resolveDepartmentForApproval(firstSelection)
  }

  function confirmDepartmentChoice(): void {
    const pending = pendingDepartmentApproval.value
    if (!pending || !selectedDepartmentChoiceId.value) return
    void resolveDepartmentForApproval(pending, selectedDepartmentChoiceId.value)
  }

  function cancelDepartmentChoice(): void {
    pendingDepartmentApproval.value = null
    retryDepartmentApproval.value = null
    firstTravelReadbackPending.value = false
    selectedDepartmentChoiceId.value = ''
    acceptAuthoritativeRelatedApprovals()
    verifyingRelatedApprovals.value = false
    scheduleAutosave()
  }

  function resetDepartmentChoice(): void {
    retryDepartmentApproval.value = null
    recheckApprovalDepartment.value = false
    selectedDepartmentChoiceId.value = ''
  }

  return {
    retryDepartmentApproval, selectedDepartmentChoiceId, openDepartmentPicker, closeDepartmentPicker,
    generalDepartmentSelectionDisabled, confirmGeneralDepartment, correctCurrentDepartment,
    chooseTravelApprovalForDepartment, resolveDepartmentForApproval, updateRelatedApprovals,
    confirmDepartmentChoice, cancelDepartmentChoice, resetDepartmentChoice,
  }
}
