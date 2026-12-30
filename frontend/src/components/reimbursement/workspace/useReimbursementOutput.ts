import type { ReimbursementStep } from './useReimbursementViewport'
import { PAYMENT_PROOF_THRESHOLD_YUAN } from '@/utils/expenseProofs'
import { inputSignature } from '@/utils/reimbursementInput'
import { ElMessageBox } from 'element-plus'
import { computed, nextTick, ref, watch } from 'vue'
import { reimbursementOutputAvailability } from '@/components/reimbursement/reimbursementOperationPolicy'
import { apiErrorCode, apiErrorMessage } from '@/api/errors'
import { useAuthStore } from '@/stores/auth'
import { useExpenseStore } from '@/stores/expense'
import { useHealthStore } from '@/stores/health'
import { reviewFileSignature, useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ExpenseMaterialFocus } from '@/utils/expenseReview'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import type { ReimbursementDraft } from '@/types/reimbursements'
import { shortNotice } from '@/utils/shortNotice'
import { firstVisibleWorkspaceAction, workspaceViewport } from '@/utils/visibleAction'
import type { ReimbursementAccounting } from './useReimbursementAccounting'
import { attachmentLabels, type ReviewAttachmentKind, type useReimbursementReviewMaterials } from './useReimbursementReviewMaterials'
import { relatedSignature, approvalSelection } from './useReimbursementFormInput'
import type { AttentionKind } from './useReimbursementAttention'
import type { ReimbursementEditor } from './useReimbursementEditor'

/** Use the same saved input for the review preview, confirmation and the final submission. */
export function useReimbursementOutput(
  editor: ReimbursementEditor,
  accounting: ReimbursementAccounting,
  materials: ReturnType<typeof useReimbursementReviewMaterials>,
) {
  const {
    session, activity, form, savingFlow, viewport,
    props, hydrate, refreshOptionsAfterError,
  } = editor
  const { revealAttention, attachmentPreviewVisible } = editor.attention
  const auth = useAuthStore()
  const expense = useExpenseStore()
  const health = useHealthStore()
  const drafts = useReimbursementDraftStore()
  const submission = useReimbursementSubmissionStore()
  const { sessionScope, isCurrentDraft, isGeneral, trackedSubmission } = session
  const {
    operationState, editingAvailability, formReadOnly, expenseItemsCard, localUploadFailureReason,
    visibleSaveError, saveRequiresReload, expiredDraftId, workspaceActionError, submitFlowPending,
    canReplaceOutdatedForm,
  } = activity
  const { companyValue, budgetCodeValue, selectedRelatedApprovals, currentFormInput, formDirty } = form
  const { flushAutosave, scheduleAutosave } = savingFlow
  const {
    companyOptions, budgetOptions, accountingOptionsChanged, generalCompanyError, generalBudgetError,
    needsApprovalReconfirmation, relatedApprovalVerificationPending,
  } = accounting
  const {
    mobileStep, stepIndex, reimbursementPage, restoreWorkspaceFocus, selectMobileStep,
  } = viewport

  const { materialSubmissionIssues, hasActiveMaterials, hasValidSubsidy, hasClaimContent, excelOnlySubmission,
    missingMaterialsByItem, missingMaterialItems } = materials

  const generalApprovalOpen = ref(false)
  watch(() => drafts.currentDraft?.id, () => { generalApprovalOpen.value = false })
  const refreshingServiceStatus = ref(false)
  const serviceRefreshError = ref('')
  const refreshingServiceMessage = ref('')
  const submissionServiceReason = computed(() => submission.oaSubmissionEnabled === false
    ? (trackedSubmission.value || drafts.currentDraft?.status === 'LOCKED'
        ? 'OA 提交服务未开启，请保留本次提交并稍后核对' : 'OA 提交服务未开启，可继续填写')
    : submission.oaSubmissionEnabled === null ? '正在确认 OA 提交服务状态' : '')
  const showSubmissionServiceInWorkspace = computed(() => trackedSubmission.value || drafts.currentDraft?.status === 'LOCKED')
  const submissionServiceMessage = computed(() => canReplaceOutdatedForm.value && submission.oaSubmissionEnabled === false
    ? 'OA 提交服务未开启' : submissionServiceReason.value)
  const displayedSubmissionServiceMessage = computed(() => refreshingServiceMessage.value || submissionServiceMessage.value)
  const subsidyInputError = computed(() => formReadOnly.value ? '' : expense.policyInputError)
  const attachmentPreview = ref<{ name: string; kind: ReviewAttachmentKind }>()
  let attachmentTrigger: HTMLElement | null = null

  function showAttachmentPreview(kind: ReviewAttachmentKind, trigger: HTMLElement | null): void {
    const draft = drafts.currentDraft
    if (attachmentPreview.value || !draft || (!hasClaimContent.value && draft.status !== 'LOCKED')) return
    attachmentTrigger = trigger
    attachmentPreview.value = { name: attachmentLabels[kind], kind }
    attachmentPreviewVisible.value = true
  }

  function finishAttachmentPreview(): void {
    const trigger = attachmentTrigger
    attachmentTrigger = null
    attachmentPreview.value = undefined
    if (!trigger) return
    if (trigger.isConnected && !trigger.matches(':disabled, [aria-disabled="true"]')) {
      trigger.focus({ preventScroll: true })
      return
    }
    const recovery = reimbursementPage.value?.querySelector<HTMLButtonElement>('[data-testid="review-new-draft-action"]:not(:disabled)')
    if (recovery) recovery.focus()
    else restoreWorkspaceFocus()
  }

  watch([sessionScope, () => drafts.currentDraft?.id, () => drafts.currentDraft?.revision], ([scope, id], [oldScope, oldId]) => {
    attachmentPreviewVisible.value = false
    if (scope === oldScope && id === oldId) return
    attachmentTrigger = null
    attachmentPreview.value = undefined
  }, { flush: 'sync' })
  const outputAvailability = computed(() => reimbursementOutputAvailability(operationState.value, editingAvailability.value, {
    mobile: props.mobile, failedUploadReason: localUploadFailureReason.value,
    companyError: generalCompanyError.value, budgetError: generalBudgetError.value,
    accountingChanged: Boolean(accountingOptionsChanged.value), approvalReconfirmationRequired: needsApprovalReconfirmation.value,
    approvalVerificationPending: relatedApprovalVerificationPending.value, queuedApprovalReason: activity.queuedApprovalReason.value,
    companySelected: Boolean(companyValue.value), budgetSelected: Boolean(budgetCodeValue.value),
    expenseCount: expense.items.length, hasValidSubsidy: hasValidSubsidy.value, itemReadinessError: expense.itemReadinessError,
    subsidyInputError: subsidyInputError.value, subsidyCalculationReason: expense.subsidyCalculationReason,
    serviceReason: submissionServiceReason.value, hasActiveMaterials: hasActiveMaterials.value,
    pendingUploadCount: drafts.pendingUploads.length, materialIssueCount: materialSubmissionIssues.value.length,
    missingMaterialExpenseCount: missingMaterialItems.value.length, saveError: visibleSaveError.value, formDirty: formDirty.value,
  }))
  const submissionButtonReason = computed(() => outputAvailability.value.submitReason)
  const previewDisabledReason = computed(() => outputAvailability.value.previewReason)

  async function prepareExcelPreview(): Promise<void> {
    const scope = sessionScope(), draftId = drafts.currentDraft?.id
    try {
      if (localUploadFailureReason.value) throw new Error(localUploadFailureReason.value)
      await flushAutosave()
      if (localUploadFailureReason.value) throw new Error(localUploadFailureReason.value)
      if (!isCurrentDraft(scope, draftId)) {
        throw new DOMException('当前报销已变化，已取消原预览', 'AbortError')
      }
    }
    catch (error) {
      if (isCurrentDraft(scope, draftId)) await revealAttention('save')
      throw error
    }
  }
  interface SubmissionValidationIssue extends ExpenseMaterialFocus { message: string; step: ReimbursementStep }

  function validateSubmission(): SubmissionValidationIssue | null {
    const issue = (message: string, step: ReimbursementStep, itemId?: string, fileId?: string) => ({ message, step, itemId, fileId })
    if (localUploadFailureReason.value) return { message: localUploadFailureReason.value, step: 'materials', upload: 'failed' }
    if (generalCompanyError.value || generalBudgetError.value) return issue(generalCompanyError.value || generalBudgetError.value, 'basics')
    if (!hasClaimContent.value) {
      return issue(isGeneral.value ? '请添加费用明细' : '请添加费用明细或申请有效的出差补助', 'materials')
    }
    if (!companyOptions.value.some((option) => option.value === companyValue.value)) {
      return issue(isGeneral.value ? '请选择报销主体' : '请选择所属公司', 'basics')
    }
    if (!budgetOptions.value.some((option) => option.value === budgetCodeValue.value)) return issue('请选择预算代码', 'basics')
    if (expense.includeSubsidy && expense.tripPayloads().length !== selectedRelatedApprovals.value.length) {
      return issue(expense.policyInputError || '请完整确认每个补助项的出发和返回时段', 'subsidy')
    }
    if (expense.subsidyCalculationReason) return issue(expense.subsidyCalculationReason, 'subsidy')
    if (!isGeneral.value && expense.items.length && (expense.categoryLoadError || !expense.categories.length)) return issue('请先加载费用类别', 'materials')
    if (expense.itemReadinessError) return issue(expense.itemReadinessError, 'materials')
    if (materialSubmissionIssues.value.length) {
      const material = materialSubmissionIssues.value[0]!
      return issue(`请先处理“${material.file.name}”：${material.reason}`, 'materials', material.itemId, material.itemId ? undefined : material.file.id)
    }
    if (!isGeneral.value && !selectedRelatedApprovals.value.length) return issue('请至少关联一张已通过的出差审批', 'basics')
    if (!hasActiveMaterials.value && !excelOnlySubmission.value) return issue('请上传报销材料', 'materials')
    for (const item of expense.items) {
      const missing = missingMaterialsByItem.value.get(item)
      if (missing?.includes('hotel_bill')) return issue(`“${item.description || '住宿费用'}”缺少住宿明细，请补充后提交`, 'materials', item.id)
      if (missing?.includes('itinerary')) return issue(`“${item.description || '网约车费用'}”缺少对应行程单，请点击编辑补齐`, 'materials', item.id)
      if (missing?.includes('payment_proof')) return issue(`“${item.description || '本行费用'}”超过 ${PAYMENT_PROOF_THRESHOLD_YUAN} 元，请补充付款凭证`, 'materials', item.id)
    }
    return null
  }

  async function revealValidationIssue(issue: SubmissionValidationIssue): Promise<void> {
    const scope = sessionScope(), draftId = drafts.currentDraft?.id
    if (props.mobile) selectMobileStep(issue.step)
    await nextTick()
    if (!isCurrentDraft(scope, draftId)) return
    const panel = document.getElementById(`reimbursement-step-${stepIndex(issue.step)}`)
    panel?.scrollIntoView?.({ behavior: 'smooth', block: props.mobile ? 'start' : 'center' })
    if (issue.itemId || issue.fileId || issue.upload) expenseItemsCard.value?.focusMaterial(issue)
  }

  async function focusReviewApprovals(): Promise<void> {
    if (isGeneral.value) generalApprovalOpen.value = true
    if (props.mobile) selectMobileStep('basics')
    await nextTick()
    const target = document.getElementById(isGeneral.value ? 'general-approval-anchor' : 'travel-approval-heading')
    target?.focus({ preventScroll: true })
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }

  async function confirmAndSubmit(): Promise<void> {
    if (submissionButtonReason.value) return
    const error = validateSubmission()
    if (error) {
      shortNotice.warning(error.message)
      await revealValidationIssue(error)
      return
    }
    const scope = sessionScope(), draftId = drafts.currentDraft?.id
    const acceptsSubmit = () => isCurrentDraft(scope, draftId)
    const confirmedInput = inputSignature(currentFormInput.value)
    const confirmedFiles = reviewFileSignature(drafts.files)
    const confirmedApprovals = relatedSignature(selectedRelatedApprovals.value)
    const confirmedCategories = currentFormInput.value.items.map(item => item.category)
    const confirmedDepartment = { ...drafts.currentDraft!.department }
    const requireConfirmedDepartment = (draft: ReimbursementDraft): void => {
      if (draft.department.id !== confirmedDepartment.id || draft.department.name !== confirmedDepartment.name) {
        throw new Error('报销部门已更新，请核对后重新提交')
      }
    }
    const confirmedTotalAmount = expense.displayTotal
    if (confirmedTotalAmount === null) return
    const confirmedTotals = JSON.stringify([expense.displayExpenseTotal, expense.displaySubsidyTotal,
      expense.displayTotal, expense.displayReceiptCount])
    let failureTarget: AttentionKind | undefined
    submitFlowPending.value = true
    try {
      const subject = auth.session?.operator
        ? `报销人：${auth.session.user.name}（${confirmedDepartment.name}）。` : ''
      await ElMessageBox.confirm(
        subject + (excelOnlySubmission.value
          ? '核对无误后将生成报销单 Excel，并正式提交钉钉 OA。提交后内容将锁定。'
          : '核对无误后将生成票据汇总 PDF 和报销单 Excel，并正式提交钉钉 OA。提交后内容将锁定。'),
        '提交报销申请', { confirmButtonText: '确认提交', cancelButtonText: '返回检查', type: 'warning' },
      )
      if (!acceptsSubmit()) return
      workspaceActionError.value = ''
      await flushAutosave()
      if (!acceptsSubmit()) return
      requireConfirmedDepartment(drafts.currentDraft!)
      if (localUploadFailureReason.value) throw new Error(localUploadFailureReason.value)
      const ready = await drafts.markReviewReady(confirmedFiles)
      if (!acceptsSubmit() || ready.id !== draftId) return
      requireConfirmedDepartment(ready)
      if (confirmedInput !== inputSignature(currentFormInput.value)
        || confirmedApprovals !== relatedSignature(selectedRelatedApprovals.value)) {
        throw new Error('报销内容已更新，请核对后重新提交')
      }
      if (isGeneral.value && (ready.input.items.length !== confirmedCategories.length
        || ready.input.items.some((item, index) => item.category !== confirmedCategories[index]))) {
        hydrate(ready)
        void drafts.loadReimbursementOptions({ storedOnly: true })
        throw new Error('费用科目类别已更新，请核对科目和所需材料后重新提交')
      }
      if (confirmedTotals !== JSON.stringify([ready.totals.expenseTotal, ready.totals.subsidyTotal,
        ready.totals.totalAmount, ready.totals.receiptCount])) {
        hydrate(ready)
        throw new Error('报销金额已更新，请核对最新金额后重新提交')
      }
      if (confirmedInput !== inputSignature(ready.input)
        || confirmedApprovals !== relatedSignature(ready.relatedApprovals.map(approvalSelection))) {
        saveRequiresReload.value = true
        throw new Error('报销内容已更新，请核对最新报销内容后重新提交')
      }
      await submission.submit(ready.id, ready.revision, confirmedTotalAmount)
    } catch (error) {
      if (!acceptsSubmit()) return
      if (apiErrorCode(error) === 'REIMBURSEMENT_DRAFT_EXPIRED' && drafts.currentDraft) {
        expiredDraftId.value = drafts.currentDraft.id
      }
      void refreshOptionsAfterError(error)
      if (apiErrorCode(error) === 'REIMBURSEMENT_TOTAL_CHANGED') void expense.refreshCalculations()
      if (error !== 'cancel' && error !== 'close') {
        const message = submission.errorMessage || visibleSaveError.value || drafts.mutationError
          || (error instanceof Error ? error.message : '提交失败，请重试')
        if (apiErrorCode(error) === 'REIMBURSEMENT_TOTAL_CHANGED') {
          workspaceActionError.value = message
          failureTarget = 'workspace'
        } else if (visibleSaveError.value || saveRequiresReload.value) failureTarget = 'save'
        else if (submission.activeDraftId === draftId && submission.errorMessage) failureTarget = 'submission'
        else { workspaceActionError.value = message; failureTarget = 'workspace' }
      }
    } finally {
      if (acceptsSubmit()) {
        submitFlowPending.value = false
        scheduleAutosave()
        if (failureTarget) void revealAttention(failureTarget)
      }
    }
  }

  async function refreshSubmissionService(refreshProgress = false, event?: MouseEvent): Promise<void> {
    if (refreshingServiceStatus.value) return
    const scope = sessionScope()
    const trigger = event?.currentTarget
    const hadFocus = trigger instanceof HTMLElement && document.activeElement === trigger
    const draftId = drafts.currentDraft?.id
    const step = mobileStep.value
    if (trigger) refreshingServiceMessage.value = submissionServiceMessage.value
    refreshingServiceStatus.value = true
    try {
      const [config, progress] = await Promise.allSettled([
        auth.refreshPublicConfig(),
        ...(refreshProgress ? [submission.pollNow()] : [health.check()]),
      ])
      if (scope !== sessionScope()) return
      if (config.status === 'fulfilled') serviceRefreshError.value = ''
      else if (!(refreshProgress && progress?.status === 'rejected' && submission.requestError)) {
        serviceRefreshError.value = apiErrorMessage(config.reason, '服务状态刷新失败，请重试')
      }
    } finally {
      if (scope === sessionScope()) {
        refreshingServiceMessage.value = ''
        refreshingServiceStatus.value = false
      }
    }
    if (!hadFocus || submissionServiceMessage.value || serviceRefreshError.value) return
    await nextTick()
    if (trigger.isConnected || document.activeElement !== document.body || scope !== sessionScope()
      || draftId !== drafts.currentDraft?.id || step !== mobileStep.value) return
    const review = reimbursementPage.value?.querySelector<HTMLElement>('[data-testid="mobile-review-step"]')
    const submit = reimbursementPage.value?.querySelector<HTMLElement>('[data-oa-submit-action]:not(:disabled)')
    if (submit) {
      const box = submit.getBoundingClientRect()
      const { top, bottom } = props.mobile ? { top: 0, bottom: window.innerHeight } : workspaceViewport(submit)
      if (box.height && box.top >= top && box.bottom <= bottom) {
        submit.focus({ preventScroll: true })
        return
      }
    }
    const target = review?.getClientRects().length ? firstVisibleWorkspaceAction(review, true) ?? review : undefined
    if (target) target.focus({ preventScroll: true })
    else restoreWorkspaceFocus()
  }

  function resetServiceStatus(): void {
    refreshingServiceStatus.value = false
    refreshingServiceMessage.value = ''
    serviceRefreshError.value = ''
  }

  return {
    generalApprovalOpen, refreshingServiceStatus, serviceRefreshError,
    showSubmissionServiceInWorkspace, displayedSubmissionServiceMessage, attachmentPreview,
    showAttachmentPreview, finishAttachmentPreview, outputAvailability, submissionButtonReason,
    previewDisabledReason, prepareExcelPreview, focusReviewApprovals, confirmAndSubmit,
    refreshSubmissionService, resetServiceStatus,
  }
}
