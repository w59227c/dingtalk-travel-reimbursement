import { computed, ref, watch } from 'vue'
import { isDelegationContextError } from '@/api/errors'
import {
  reimbursementEditingAvailability, reimbursementWorkspaceGuards, type ReimbursementOperationState,
} from '@/components/reimbursement/reimbursementOperationPolicy'
import { useAuthStore } from '@/stores/auth'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ExpenseMaterialFocus } from '@/utils/expenseReview'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import type { ReimbursementRelatedApprovalSelection } from '@/types/reimbursements'
import { reimbursementOptionErrorKind } from '@/utils/reimbursementOptionErrors'
import type { ReimbursementFormInput } from './useReimbursementFormInput'
import type { ReimbursementSession } from './useReimbursementSession'

/** Share activity flags and the resulting operation policy across one mounted workspace. */
export function useReimbursementActivity(session: ReimbursementSession, form: ReimbursementFormInput) {
  const auth = useAuthStore()
  const drafts = useReimbursementDraftStore()
  const submission = useReimbursementSubmissionStore()
  const { sessionScope, isGeneral, historyOrigin, selectableDepartments, trackedSubmission } = session

  const expenseItemsCard = ref<{
    readonly hasOpenMaterialEditor: boolean
    readonly hasUnpersistedFailedUploads: boolean
    focusMaterial: (target: ExpenseMaterialFocus) => void
  } | null>(null)
  const changingDepartment = ref(false)
  const generalDepartmentUnconfirmed = ref(false)
  const initializingWorkspace = ref(false)
  const initializationError = ref('')
  const switchingReimbursement = ref(false)
  const bindingApprovalDepartment = ref(false)
  const pendingDepartmentApproval = ref<ReimbursementRelatedApprovalSelection | null>(null)
  const saving = ref(false)
  const refreshingMaterialStatus = ref(false)
  const reloadingMaterialDraft = ref(false)
  const saveError = ref('')
  const relatedApprovalRetry = ref<{
    selections: ReimbursementRelatedApprovalSelection[]
    lastRemovalScope?: string
    queued?: boolean
    retryDepartment?: () => Promise<void>
    message: string
  } | null>(null)
  const saveRequiresReload = ref(false)
  const queuedApprovalReason = computed(() => form.queuedGeneralApprovalIds.value !== null
    ? '关联审批尚未保存，请重试保存' : '')
  const visibleSaveError = computed(() => saveError.value
    || (saveRequiresReload.value && drafts.revisionConflict ? drafts.mutationError : '')
    || relatedApprovalRetry.value?.message || queuedApprovalReason.value)
  const expiredDraftId = ref('')
  const unavailableDraftId = ref('')
  const workspaceErrorMessage = ref('')
  const workspaceNewRetry = ref<'new' | 'replace' | 'confirm'>()
  const recoveryErrorOwner = ref<{ sourceId: string; scope: string; generation: number } | null>(null)
  const workspaceActionError = computed({
    get: () => workspaceErrorMessage.value,
    set: (message: string) => {
      recoveryErrorOwner.value = null
      workspaceNewRetry.value = undefined
      workspaceErrorMessage.value = message
    },
  })
  const workspaceConfirmationRequired = ref(false)
  // The mounted materials card owns the only copies of failed local files.
  // Keep it until replacement actually changes the draft.
  const showWorkspaceDuringRetry = computed(() => Boolean(
    drafts.currentDraft && (expenseItemsCard.value?.hasUnpersistedFailedUploads
      || (workspaceActionError.value && (workspaceNewRetry.value || workspaceConfirmationRequired.value))),
  ))
  const confirmingDraftReload = ref(false)
  const recoveringReimbursement = ref(false)
  const verifyingRelatedApprovals = ref(false)
  const submitFlowPending = ref(false)
  const replacingTemplate = ref(false)
  const localMaterialWorkPending = computed(() => drafts.processingFiles || drafts.uploading)
  const departmentBindingError = ref('')
  const generalDepartmentConfirmed = ref(false)
  const newEntryOpen = ref(false)

  const templateMismatch = computed(() => {
    const draft = drafts.currentDraft
    const options = drafts.reimbursementOptions
    return Boolean(draft && options && (
      draft.template.processCode !== options.reimbursementProcessCode
      || draft.template.configVersion !== options.templateConfigVersion
    ))
  })
  const reimbursementOptionsUnavailable = computed(() => Boolean(drafts.reimbursementOptionsError))
  const delegationRevoked = computed(() => Boolean(auth.session?.operator && drafts.delegationDenied))
  watch(sessionScope, () => { drafts.delegationDenied = false }, { flush: 'sync' })
  watch(delegationRevoked, denied => {
    if (!denied) return
    pendingDepartmentApproval.value = null
    changingDepartment.value = false
  }, { flush: 'sync' })
  function applyDelegationDenial(scope: string, error: unknown): boolean {
    if (!auth.session?.operator || scope !== sessionScope() || !isDelegationContextError(error)) return false
    drafts.delegationDenied = true
    return true
  }
  const templateNeedsAdmin = computed(() => {
    const code = drafts.reimbursementOptionsErrorCode
    const kind = reimbursementOptionErrorKind(code)
    return code === 'INVALID_SYSTEM_CONFIGURATION' || kind === 'general-template'
      || kind === 'travel-template-review' || kind === 'travel-template-missing'
  })
  const draftExpired = computed(() => Boolean(drafts.currentDraft
    && (drafts.currentDraft.status === 'EXPIRED' || drafts.currentDraft.id === expiredDraftId.value)))
  const draftUnavailable = computed(() => Boolean(drafts.currentDraft && drafts.currentDraft.id === unavailableDraftId.value))
  const activeMaterialRecovery = computed(() => Boolean(drafts.currentDraft?.recoveryPending
    && !drafts.currentDraft.workspaceRetired && !draftExpired.value && !draftUnavailable.value))
  const canReplaceOutdatedForm = computed(() => templateMismatch.value && Boolean(drafts.currentDraft
    && ['DRAFT', 'REVIEW_READY'].includes(drafts.currentDraft.status) && !drafts.currentDraft.workspaceRetired)
    && !saveRequiresReload.value && !delegationRevoked.value && !activeMaterialRecovery.value
    && !draftExpired.value && !draftUnavailable.value
    && !trackedSubmission.value && !submitFlowPending.value && !initializingWorkspace.value && !workspaceConfirmationRequired.value
    && !switchingReimbursement.value)
  const draftDepartmentInvalid = computed(() => Boolean(drafts.currentDraft
    && !historyOrigin.value && !draftExpired.value && !drafts.currentDraft.workspaceRetired
    && !drafts.currentDraft.recoveryPending && ['DRAFT', 'REVIEW_READY'].includes(drafts.currentDraft.status)
    && !selectableDepartments.value.some(d => d.id === drafts.currentDraft?.department.id
      && d.name === drafts.currentDraft.department.name)))
  const operationState = computed<ReimbursementOperationState>(() => ({
    draft: drafts.currentDraft ? {
      status: drafts.currentDraft.status, retired: Boolean(drafts.currentDraft.workspaceRetired),
      recoveryPending: Boolean(drafts.currentDraft.recoveryPending), expired: draftExpired.value,
      unavailable: draftUnavailable.value, trackedSubmission: trackedSubmission.value,
    } : null,
    mode: { general: isGeneral.value, administrator: auth.isAdmin },
    options: { unavailable: reimbursementOptionsUnavailable.value, changed: templateMismatch.value,
      needsAdministrator: templateNeedsAdmin.value },
    verification: { initializationFailed: Boolean(initializationError.value), delegationRevoked: delegationRevoked.value,
      workspaceUncertain: workspaceConfirmationRequired.value, reloadRequired: saveRequiresReload.value },
    activity: {
      switchingEmployee: switchingReimbursement.value, initializing: initializingWorkspace.value,
      bindingDepartment: bindingApprovalDepartment.value, pendingDepartmentApproval: Boolean(pendingDepartmentApproval.value),
      verifyingApprovals: verifyingRelatedApprovals.value, submitting: submitFlowPending.value,
      submissionRequest: submission.submitting, recovering: recoveringReimbursement.value,
      replacingTemplate: replacingTemplate.value, confirmingReload: confirmingDraftReload.value,
      processingFiles: drafts.processingFiles, materialEditor: Boolean(expenseItemsCard.value?.hasOpenMaterialEditor),
      busy: drafts.busy, saving: saving.value, refreshingMaterials: refreshingMaterialStatus.value,
    },
  }))
  const workspaceGuards = computed(() => reimbursementWorkspaceGuards(operationState.value))
  const editingAvailability = computed(() => reimbursementEditingAvailability(operationState.value))
  const formOperationBlocked = computed(() => !editingAvailability.value.allowed
    || (initializingWorkspace.value && showWorkspaceDuringRetry.value))
  const formReadOnly = computed(() => formOperationBlocked.value || reloadingMaterialDraft.value)
  const canRecoverTravelDepartmentFromApproval = computed(() => !isGeneral.value
    && draftDepartmentInvalid.value && !formOperationBlocked.value
    && !drafts.currentDraft?.relatedApprovals.length)
  const departmentGateError = computed(() => departmentBindingError.value || initializationError.value
    || (changingDepartment.value ? saveError.value : ''))
  const travelDepartmentNeedsChoice = computed(() => !isGeneral.value && selectableDepartments.value.length > 1
    && Boolean(drafts.currentDraft?.input.accountingSourceVerified)
    && Boolean(drafts.currentDraft?.relatedApprovals.length)
    && (new Set(drafts.currentDraft!.relatedApprovals.map(a => a.originatorDepartmentId)).size !== 1
      || !drafts.currentDraft!.relatedApprovals.some(approval => selectableDepartments.value.some(
        department => department.id === approval.originatorDepartmentId,
      ))))
  const showDepartmentChange = computed(() => isGeneral.value
    ? selectableDepartments.value.length > 1 || draftDepartmentInvalid.value
    : travelDepartmentNeedsChoice.value)
  const localUploadFailureReason = computed(() => expenseItemsCard.value?.hasUnpersistedFailedUploads
    ? '请先重试或移除尚未上传成功的文件' : '')
  const generalDepartmentRequired = computed(() => isGeneral.value && selectableDepartments.value.length > 1
    && !generalDepartmentConfirmed.value)
  const needsReimbursementDepartment = computed(() => auth.status === 'department_required'
    && !drafts.currentDraft || generalDepartmentRequired.value || changingDepartment.value || newEntryOpen.value)

  function resetActivity(): void {
    saving.value = false
    verifyingRelatedApprovals.value = false
    bindingApprovalDepartment.value = false
    pendingDepartmentApproval.value = null
    departmentBindingError.value = ''
    submitFlowPending.value = false
    refreshingMaterialStatus.value = false
    reloadingMaterialDraft.value = false
    confirmingDraftReload.value = false
    replacingTemplate.value = false
    recoveringReimbursement.value = false
    workspaceConfirmationRequired.value = false
    workspaceActionError.value = ''
  }

  return {
    operationState, workspaceGuards, editingAvailability, formReadOnly, expenseItemsCard, localUploadFailureReason,
    localMaterialWorkPending, generalDepartmentConfirmed, changingDepartment,
    generalDepartmentUnconfirmed, newEntryOpen, initializingWorkspace, initializationError,
    departmentBindingError, switchingReimbursement, applyDelegationDenial, bindingApprovalDepartment,
    pendingDepartmentApproval, saving, refreshingMaterialStatus, reloadingMaterialDraft, saveError,
    saveRequiresReload, visibleSaveError, queuedApprovalReason, relatedApprovalRetry, expiredDraftId, unavailableDraftId, workspaceNewRetry,
    recoveryErrorOwner, workspaceActionError, workspaceConfirmationRequired, confirmingDraftReload,
    recoveringReimbursement, verifyingRelatedApprovals, submitFlowPending, replacingTemplate,
    showDepartmentChange, templateMismatch, reimbursementOptionsUnavailable, delegationRevoked,
    templateNeedsAdmin, draftExpired, draftUnavailable, activeMaterialRecovery, canReplaceOutdatedForm,
    draftDepartmentInvalid, canRecoverTravelDepartmentFromApproval, departmentGateError,
    generalDepartmentRequired, needsReimbursementDepartment, showWorkspaceDuringRetry,
    travelDepartmentNeedsChoice, formOperationBlocked, resetActivity,
  }
}

export type ReimbursementActivity = ReturnType<typeof useReimbursementActivity>
