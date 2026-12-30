import type { ReimbursementDraftStatus } from '@/types/reimbursements'

/** Server observations and active UI operations, independent of unsaved form values. */
export interface ReimbursementOperationState {
  draft: {
    status: ReimbursementDraftStatus
    retired: boolean
    recoveryPending: boolean
    expired: boolean
    unavailable: boolean
    trackedSubmission: boolean
  } | null
  mode: { general: boolean; administrator: boolean }
  options: { unavailable: boolean; changed: boolean; needsAdministrator: boolean }
  verification: {
    initializationFailed: boolean
    delegationRevoked: boolean
    workspaceUncertain: boolean
    reloadRequired: boolean
  }
  activity: {
    switchingEmployee: boolean
    initializing: boolean
    bindingDepartment: boolean
    pendingDepartmentApproval: boolean
    verifyingApprovals: boolean
    submitting: boolean
    submissionRequest: boolean
    recovering: boolean
    replacingTemplate: boolean
    confirmingReload: boolean
    processingFiles: boolean
    materialEditor: boolean
    busy: boolean
    saving: boolean
    refreshingMaterials: boolean
  }
}
export interface EditingAvailability {
  allowed: boolean
  reason: string
  noticeType?: 'primary' | 'info' | 'warning' | 'error'
}

function editingBlocked(reason: string, noticeType: NonNullable<EditingAvailability['noticeType']>): EditingAvailability {
  return { allowed: false, reason, noticeType }
}

const expiredDraftReason = '本次填写内容已过期，请重新填写'

/** One ordered decision supplies the form lock and its visible explanation. */
export function reimbursementEditingAvailability(state: ReimbursementOperationState): EditingAvailability {
  const { draft, activity, options, verification } = state
  if (verification.delegationRevoked) return editingBlocked('代报权限已失效，请返回本人报销', 'error')
  if (!draft) return editingBlocked('正在准备报销表单', 'primary')
  if (verification.initializationFailed) return editingBlocked('请先重新加载当前报销', 'error')
  if (activity.switchingEmployee) return editingBlocked('正在切换报销人，请稍候', 'primary')
  if (activity.bindingDepartment) return editingBlocked('正在确认报销部门，请稍候', 'primary')
  if (verification.workspaceUncertain) return editingBlocked('请先核对当前报销，确认新开结果后继续', 'warning')
  if (draft.retired) return editingBlocked('已新开另一笔报销，请重新进入当前报销', 'warning')
  if (draft.unavailable) return editingBlocked('当前报销记录已不可用，请新开一笔重新填写', 'warning')
  if (draft.expired) return editingBlocked(expiredDraftReason, 'warning')
  if (draft.recoveryPending || activity.recovering) {
    return editingBlocked('材料尚在恢复，请等待恢复完成', activity.recovering ? 'primary' : 'warning')
  }
  if (activity.submitting) return editingBlocked('正在提交，请稍候', 'primary')
  if (draft.status === 'LOCKED' || draft.trackedSubmission) return editingBlocked('本次报销内容已锁定，请查看提交进度', 'info')
  if (verification.reloadRequired) return editingBlocked('报销内容已更新，请核对最新报销内容', 'warning')
  if (options.unavailable) {
    if (!options.needsAdministrator) return editingBlocked('当前 OA 模板或选项不可用，请重新加载后继续填写', 'error')
    const reason = state.mode.administrator ? 'OA 表单需要确认，请前往系统设置处理' : 'OA 表单需要管理员确认，请联系管理员处理'
    return editingBlocked(reason, 'warning')
  }
  if (options.changed) return editingBlocked('OA 表单已更新，请按新表单重新填写', 'warning')
  // General approval verification uses its inline progress UI instead of a read-only banner.
  return { allowed: !(state.mode.general && activity.verifyingApprovals), reason: '' }
}

export interface WorkspaceOperationInput {
  departmentUnconfirmed: boolean
  failedUploadReason: string
  awaitingMaterials: boolean
  hasUnsavedChanges: boolean
}

/** Leaving the page, changing records and reloading a record have different prerequisites. */
export function reimbursementWorkspaceGuards({ activity, verification }: ReimbursementOperationState) {
  const approvalPending = activity.bindingDepartment || activity.pendingDepartmentApproval || activity.verifyingApprovals
  const transitionPending = approvalPending || activity.switchingEmployee || activity.recovering || activity.submitting
  return {
    approvalPending,
    navigationBlocked: transitionPending || activity.initializing || activity.replacingTemplate,
    recordChangeBlocked: transitionPending || activity.submissionRequest || verification.workspaceUncertain,
    recordReadBlocked: activity.initializing || activity.busy || activity.saving
      || activity.submitting || activity.submissionRequest || activity.confirmingReload,
  }
}

/** A revoked delegate may return to their own scope after the caller rechecks permission. */
export function reimbursementWorkspaceAvailability(
  state: ReimbursementOperationState, editing: EditingAvailability, input: WorkspaceOperationInput,
) {
  const { activity, verification } = state
  let operationReason = ''
  let waitingForOperation = false
  if (input.departmentUnconfirmed) operationReason = '请先确认办理部门'
  else if (reimbursementWorkspaceGuards(state).navigationBlocked || activity.submissionRequest
    || activity.confirmingReload) {
    operationReason = '请等待当前操作完成'
    waitingForOperation = true
  } else if (activity.processingFiles) operationReason = '请等待本批文件上传和识别完成'
  else if (activity.materialEditor) operationReason = '请先完成材料编辑'
  else if (activity.busy || activity.saving || activity.refreshingMaterials) {
    operationReason = '请等待当前报销操作完成'
    waitingForOperation = true
  }

  let switchRecheckReason = ''
  if (verification.workspaceUncertain) switchRecheckReason = '请先核对当前报销，确认新开结果后再切换'
  else if (input.awaitingMaterials) switchRecheckReason = '请等待本批文件上传和识别完成'
  else if (verification.reloadRequired) switchRecheckReason = '请先核对最新报销内容'
  else if (state.draft && !editing.allowed && input.hasUnsavedChanges) switchRecheckReason = editing.reason

  // A revoked delegate cannot retry or remove local failures. Only returning
  // to self is available, with discard consent after active work finishes.
  const switchBlockReason = operationReason || (verification.delegationRevoked ? '' : input.failedUploadReason)
  return { operationReason, switchBlockReason, switchRecheckReason, waitingForOperation }
}

export interface ReimbursementOutputInput {
  mobile: boolean
  failedUploadReason: string
  companyError: string
  budgetError: string
  accountingChanged: boolean
  approvalReconfirmationRequired: boolean
  approvalVerificationPending: boolean
  queuedApprovalReason: string
  companySelected: boolean
  budgetSelected: boolean
  expenseCount: number
  hasValidSubsidy: boolean
  itemReadinessError: string
  subsidyInputError: string
  subsidyCalculationReason: string
  serviceReason: string
  hasActiveMaterials: boolean
  pendingUploadCount: number
  materialIssueCount: number
  missingMaterialExpenseCount: number
  saveError: string
  formDirty: boolean
}

/** Preview may read frozen content; submitting always uses the editable saved workflow. */
export function reimbursementOutputAvailability(
  state: ReimbursementOperationState, editing: EditingAvailability, input: ReimbursementOutputInput,
): {
  previewReason: string
  submitReason: string
  previewPending?: boolean
  materialPreviewNotice?: 'failed-upload' | 'pending-upload' | 'material-issue'
} {
  const { draft, activity, verification } = state
  if (activity.initializing) {
    return { previewReason: '请等待当前操作完成', previewPending: true, submitReason: '请等待当前操作完成' }
  }
  const reconfirmation = input.approvalReconfirmationRequired ? '请先重新确认出差审批' : ''
  const approvalBlock = input.approvalVerificationPending ? '正在核验关联审批，请稍候' : input.queuedApprovalReason
  const submitReason = editing.reason || input.failedUploadReason || input.companyError || input.budgetError
    || (input.accountingChanged ? '请重新关联出差审批' : '')
    || reconfirmation
    || input.subsidyInputError || input.subsidyCalculationReason || input.serviceReason
    || approvalBlock
    || (activity.busy ? '请等待材料处理完成' : '')
    || (input.pendingUploadCount ? '有材料尚未完成上传，请查看上传进度' : '')
    || (input.materialIssueCount ? `还有 ${input.materialIssueCount} 份材料需处理后才能提交 OA` : '')
    || (input.missingMaterialExpenseCount ? `还有 ${input.missingMaterialExpenseCount} 笔费用需补材料` : '')

  if (verification.initializationFailed) return { previewReason: '请先重新加载当前报销', submitReason }
  if (input.failedUploadReason) {
    return { previewReason: input.failedUploadReason, submitReason, materialPreviewNotice: 'failed-upload' }
  }

  if (activity.processingFiles) {
    return { previewReason: '请等待本批文件上传和识别完成后再预览报销单', submitReason, previewPending: true }
  }
  const unavailableReason = (draft?.unavailable ? '当前报销记录已不可用，请新开一笔重新填写' : '')
    || (draft?.recoveryPending && draft.expired ? '保留的材料已过期，请新开报销并重新上传材料' : '')
    || (draft?.expired && draft.status !== 'LOCKED' ? expiredDraftReason : '')
  if (unavailableReason) return { previewReason: unavailableReason, submitReason }
  if (draft?.recoveryPending || activity.recovering) {
    return { previewReason: '请等待材料恢复完成后再预览报销单', submitReason, previewPending: true }
  }
  const higherPriorityReason = (verification.workspaceUncertain ? '请先核对当前报销，确认新开结果后再预览报销单' : '')
    || (draft?.retired && draft.status !== 'LOCKED' ? '请先打开当前报销' : '')
    || (state.mode.general && state.options.changed && draft?.status !== 'LOCKED' ? 'OA 表单已更新，请按新表单重新填写' : '')
    || input.companyError || input.budgetError || input.itemReadinessError
    || (state.mode.general && editing.allowed && input.expenseCount && !input.hasActiveMaterials ? '请先上传报销材料' : '')
    || (verification.reloadRequired ? '请先核对最新报销内容' : '')
    || (input.accountingChanged ? '请重新关联出差审批' : '')
    || reconfirmation
    || input.subsidyInputError || (editing.allowed ? input.subsidyCalculationReason : '')
  if (higherPriorityReason) return { previewReason: higherPriorityReason, submitReason }
  if (editing.allowed && input.pendingUploadCount) {
    return { previewReason: '请等待材料上传完成后再预览报销单', submitReason, materialPreviewNotice: 'pending-upload' }
  }
  if (editing.allowed && input.materialIssueCount) {
    return { previewReason: '请先处理全部待确认或未完成的材料（含待关联材料），再预览报销单', submitReason, materialPreviewNotice: 'material-issue' }
  }

  const emptyDraft = editing.allowed && !input.expenseCount && !input.hasValidSubsidy
  const missingSelectionReason = emptyDraft ? '' : (state.mode.general && !input.companySelected ? '请先选择报销主体' : '')
    || (!input.budgetSelected ? '请先选择预算代码' : '')
  if (missingSelectionReason) return { previewReason: missingSelectionReason, submitReason }
  if (approvalBlock) {
    return { previewReason: approvalBlock, submitReason, previewPending: input.approvalVerificationPending }
  }
  if (input.mobile && editing.allowed && input.saveError) {
    return { previewReason: '保存失败，请重试保存后再预览报销单', submitReason }
  }
  const previewReason = (input.mobile && editing.allowed && (activity.saving || input.formDirty) ? '正在保存当前内容，请稍候' : '')
    || (activity.submitting ? '正在提交，请稍候' : '')
  return previewReason ? { previewReason, submitReason, previewPending: true } : { previewReason, submitReason }
}
