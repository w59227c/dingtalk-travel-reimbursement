import { ElMessageBox } from 'element-plus'
import { computed, onBeforeUnmount, ref, type Ref } from 'vue'
import { reimbursementWorkspaceAvailability } from '@/components/reimbursement/reimbursementOperationPolicy'
import { apiErrorMessage, isDelegationContextError } from '@/api/errors'
import { getMe, prepareReimbursementContext } from '@/api/auth'
import { useAuthStore } from '@/stores/auth'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import type { ReimbursementEmployee } from '@/types/auth'
import type { ReimbursementKind } from '@/types/reimbursements'
import { shortNotice } from '@/utils/shortNotice'
import type { ReimbursementWorkspace } from './useReimbursementWorkspace'
import type { ReimbursementEditor } from './useReimbursementEditor'

/** Check pending work and read the target employee before replacing the active workspace. */
export function useReimbursementSwitch(
  editor: ReimbursementEditor,
  workspace: ReimbursementWorkspace,
  awaitingMaterialUpload: Readonly<Ref<boolean>>,
) {
  const { session, activity, form, savingFlow, viewport, props, showWorkspaceReimbursement } = editor
  const { revealAttention } = editor.attention
  const auth = useAuthStore()
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const submission = useReimbursementSubmissionStore()
  const { sessionScope, isDisposed, workspaceReader } = session
  const {
    operationState, editingAvailability, formReadOnly, localUploadFailureReason,
    generalDepartmentConfirmed, changingDepartment, generalDepartmentUnconfirmed, newEntryOpen,
    initializationError, departmentBindingError, switchingReimbursement, applyDelegationDenial,
    saveError, saveRequiresReload, delegationRevoked,
  } = activity
  const { companyValue, budgetCodeValue, formDirty, hasUnsavedUserChanges, clearInput } = form
  const { flushAutosave, scheduleAutosave, saveCoordinator } = savingFlow
  const { generalDepartment, markInitialized } = workspace
  const { mobileStep } = viewport

  const switchingKind = ref(false)
  const employeePickerOpen = ref(false)
  const reimbursementSwitchError = ref('')
  const mobileSwitchError = computed(() => props.mobile && !employeePickerOpen.value ? reimbursementSwitchError.value : '')
  let reimbursementSwitchRequest: AbortController | undefined
  let reimbursementSwitchTarget: string | null = null
  const workspaceAvailability = computed(() => reimbursementWorkspaceAvailability(operationState.value, editingAvailability.value, {
    departmentUnconfirmed: generalDepartmentUnconfirmed.value,
    failedUploadReason: localUploadFailureReason.value,
    awaitingMaterials: awaitingMaterialUpload.value || drafts.runningOcrFiles.length > 0,
    hasUnsavedChanges: hasUnsavedUserChanges.value,
  }))
  const reimbursementOperationBlock = computed(() => workspaceAvailability.value.operationReason)
  const reimbursementSwitchBlock = computed(() => workspaceAvailability.value.switchBlockReason)
  const reimbursementSwitchRecheck = computed(() => workspaceAvailability.value.switchRecheckReason)

  async function switchKind(kind: ReimbursementKind): Promise<void> {
    if (kind === drafts.reimbursementKind || switchingKind.value || reimbursementSwitchBlock.value
      || reimbursementSwitchRecheck.value || (kind === 'general' && auth.session?.operator)) return
    const originalScope = sessionScope()
    switchingKind.value = true
    try {
      if (drafts.currentDraft && !formReadOnly.value) {
        await flushAutosave()
        if (formDirty.value) throw new Error('请先保存当前报销')
      }
      if (isDisposed() || sessionScope() !== originalScope) return
      newEntryOpen.value = false
      generalDepartment.value = ''
      generalDepartmentConfirmed.value = false
      changingDepartment.value = false
      departmentBindingError.value = ''
      drafts.reset()
      expense.reset()
      submission.reset()
      companyValue.value = ''
      budgetCodeValue.value = ''
      initializationError.value = ''
      mobileStep.value = 'basics'
      drafts.reimbursementKind = kind
    } catch (error) {
      if (isDisposed() || sessionScope() !== originalScope) return
      if (saveError.value || saveRequiresReload.value) void revealAttention('save')
      else shortNotice.error(apiErrorMessage(error, '当前报销保存失败，请重试后切换'))
    } finally {
      switchingKind.value = false
    }
  }

  async function switchReimbursementEmployee(userId: string | null): Promise<void> {
    const origin = auth.session
    if (!origin || (!origin.canDelegateReimbursements && !origin.operator) || reimbursementSwitchBlock.value) return
    const returningToPersonal = userId === null && Boolean(origin.operator)
    const recheckReason = reimbursementSwitchRecheck.value
    if (!returningToPersonal && (delegationRevoked.value || recheckReason)) return
    if (userId === origin.user.userId || (userId === null && !origin.operator)) {
      reimbursementSwitchError.value = ''
      employeePickerOpen.value = false
      return
    }
    const formWasReadOnly = formReadOnly.value
    const oldScope = sessionScope()
    const draftId = drafts.currentDraft?.id
    const request = new AbortController()
    const accepts = () => !isDisposed() && !request.signal.aborted && auth.session === origin
      && oldScope === sessionScope() && draftId === drafts.currentDraft?.id
    reimbursementSwitchRequest = request
    if (!employeePickerOpen.value || reimbursementSwitchTarget !== userId) reimbursementSwitchError.value = ''
    reimbursementSwitchTarget = userId
    switchingReimbursement.value = true
    saveCoordinator.cancelScheduled()
    let discardDeniedEdits = false
    try {
      if (returningToPersonal && recheckReason && !delegationRevoked.value) {
        try {
          // A conflict or cached file status can hide a revoked scope from autosave.
          await getMe(origin.reimbursementContext, request.signal)
        } catch (error) {
          if (!isDelegationContextError(error)) throw error
          if (accepts()) applyDelegationDenial(oldScope, error)
        }
        if (!accepts()) return
        if (!delegationRevoked.value) throw new Error(recheckReason)
      }
      if (!delegationRevoked.value && !formWasReadOnly && (formDirty.value || saveCoordinator.pending.value)) {
        try {
          await flushAutosave()
        } catch (error) {
          if (!returningToPersonal || !isDelegationContextError(error)) throw error
        }
      }
      if (!accepts()) return
      if (draftId && (hasUnsavedUserChanges.value || localUploadFailureReason.value)) {
        if (!returningToPersonal || !delegationRevoked.value) {
          throw new Error('当前报销还有未保存的内容，请确认保存后再切换')
        }
        try {
          await ElMessageBox.confirm(
            localUploadFailureReason.value
              ? '返回本人将舍弃本页未上传成功的文件和未保存的修改。已保存的草稿和票据会保留。'
              : '代报权限或办理对象已变化。返回本人将舍弃本页未保存的修改。已保存的草稿和票据会保留。',
            '返回本人报销',
            { type: 'warning', confirmButtonText: '舍弃修改并返回', cancelButtonText: '保留本页' },
          )
        } catch { return }
        if (!accepts()) return
        discardDeniedEdits = true
      }
      const target = await prepareReimbursementContext(userId, request.signal)
      if (!accepts()) return
      if (userId === null ? Boolean(target.operator || target.reimbursementContext)
        : target.user.userId !== userId || !target.operator || !target.reimbursementContext) {
        throw new Error('返回的报销人不匹配，请重新选择')
      }
      const workspace = await workspaceReader.prepareEmployee(target, request.signal)
      if (!accepts() || workspace === undefined) return
      if (draftId && (hasUnsavedUserChanges.value || localUploadFailureReason.value) && !discardDeniedEdits) {
        throw new Error('当前报销还有未保存的内容，请确认保存后再切换')
      }
      auth.applyReimbursementContext(target)
      reimbursementSwitchError.value = ''
      employeePickerOpen.value = false
      mobileStep.value = 'basics'
      if (workspace) {
        drafts.restoreWorkspace(workspace.read, workspace.options)
        markInitialized(sessionScope())
        void expense.loadCategories()
        void showWorkspaceReimbursement(workspace.read.draft)
      } else {
        initializationError.value = ''
        saveError.value = ''
        saveRequiresReload.value = false
        clearInput()
      }
    } catch (error) {
      if (accepts()) reimbursementSwitchError.value = apiErrorMessage(error, '无法切换报销人，请重试')
    } finally {
      if (reimbursementSwitchRequest === request) {
        reimbursementSwitchRequest = undefined
        switchingReimbursement.value = false
        if (!saveError.value) scheduleAutosave()
      }
    }
  }

  function openReimbursementEmployeePicker(): void {
    reimbursementSwitchError.value = ''
    employeePickerOpen.value = true
  }

  function chooseReimbursementEmployee(employee: ReimbursementEmployee): void {
    void switchReimbursementEmployee(employee.userId === auth.session?.operator?.userId ? null : employee.userId)
  }

  onBeforeUnmount(() => reimbursementSwitchRequest?.abort())

  return {
    switchingKind, employeePickerOpen, reimbursementSwitchError, mobileSwitchError,
    workspaceAvailability, reimbursementSwitchBlock, reimbursementSwitchRecheck,
    reimbursementOperationBlock, switchKind, switchReimbursementEmployee,
    openReimbursementEmployeePicker, chooseReimbursementEmployee,
  }
}

export type ReimbursementSwitch = ReturnType<typeof useReimbursementSwitch>
