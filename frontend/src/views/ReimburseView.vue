<script setup lang="ts">
import { settingsPath, settingsHash, TEMPLATE_CATALOG_ID } from '@/router/locations'
import { computed, defineAsyncComponent, h, onBeforeUnmount, onMounted, ref, shallowRef, watch, type Component } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { useHealthStore } from '@/stores/health'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import { shortNotice } from '@/utils/shortNotice'
import ActionableAlert from '@/components/ActionableAlert.vue'
import DepartmentChoiceDialog from '@/components/reimbursement/workspace/DepartmentChoiceDialog.vue'
import DraftRecoveryNotices from '@/components/reimbursement/workspace/DraftRecoveryNotices.vue'
import LegacyDraftChoices from '@/components/reimbursement/workspace/LegacyDraftChoices.vue'
import MobileStepFooter from '@/components/reimbursement/workspace/MobileStepFooter.vue'
import MobileStepNavigation from '@/components/reimbursement/workspace/MobileStepNavigation.vue'
import PanelLoadError from '@/components/reimbursement/workspace/PanelLoadError.vue'
import ReimbursementBasicsCard from '@/components/reimbursement/workspace/ReimbursementBasicsCard.vue'
import ReimbursementDepartmentGate from '@/components/reimbursement/workspace/ReimbursementDepartmentGate.vue'
import ReimbursementHeader from '@/components/reimbursement/workspace/ReimbursementHeader.vue'
import ReimbursementLoginCard from '@/components/reimbursement/workspace/ReimbursementLoginCard.vue'
import ReimbursementOptionNotices from '@/components/reimbursement/workspace/ReimbursementOptionNotices.vue'
import ReimbursementReview from '@/components/reimbursement/workspace/ReimbursementReview.vue'
import ReimbursementSaveIndicator from '@/components/reimbursement/workspace/ReimbursementSaveIndicator.vue'
import ReimbursementStepPanel from '@/components/reimbursement/workspace/ReimbursementStepPanel.vue'
import ReimbursementSubjectControls from '@/components/reimbursement/workspace/ReimbursementSubjectControls.vue'
import ReimbursementSwitchError from '@/components/reimbursement/workspace/ReimbursementSwitchError.vue'
import TravelAccountingSummary from '@/components/reimbursement/workspace/TravelAccountingSummary.vue'
import WorkspaceLoadNotices from '@/components/reimbursement/workspace/WorkspaceLoadNotices.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import ExpenseItemsCard from '@/components/reimbursement/ExpenseItemsCard.vue'
import ReimbursementEmployeePicker from '@/components/reimbursement/ReimbursementEmployeePicker.vue'
import ReviewAttachmentPreview from '@/components/reimbursement/preview/ReviewAttachmentPreview.vue'
import SubmissionServiceNotice from '@/components/reimbursement/submission/SubmissionServiceNotice.vue'
import ReimbursementAttentionNotice from '@/components/reimbursement/ReimbursementAttentionNotice.vue'
import TravelApprovalSelector from '@/components/reimbursement/approvals/TravelApprovalSelector.vue'
import TripSubsidyCard from '@/components/reimbursement/approvals/TripSubsidyCard.vue'
import { useReimbursementAccounting } from '@/components/reimbursement/workspace/useReimbursementAccounting'
import { useReimbursementDepartment } from '@/components/reimbursement/workspace/useReimbursementDepartment'
import { useReimbursementEditor } from '@/components/reimbursement/workspace/useReimbursementEditor'
import { useReimbursementNavigation } from '@/components/reimbursement/workspace/useReimbursementNavigation'
import { useReimbursementOutput } from '@/components/reimbursement/workspace/useReimbursementOutput'
import { useReimbursementRecords } from '@/components/reimbursement/workspace/useReimbursementRecords'
import { useReimbursementReviewMaterials } from '@/components/reimbursement/workspace/useReimbursementReviewMaterials'
import { useReimbursementSwitch } from '@/components/reimbursement/workspace/useReimbursementSwitch'
import { useReimbursementWorkspace } from '@/components/reimbursement/workspace/useReimbursementWorkspace'

function deferredPanel<T extends Component>(label: string, loader: () => Promise<{ default: T }>) {
  return defineAsyncComponent<T>({
    loader,
    timeout: 15_000,
    loadingComponent: () => h('p', { role: 'status' }, `正在加载${label}…`),
    errorComponent: () => h(PanelLoadError, {
      message: `${label}加载失败。`, reloadBlock: pageReloadBlock.value, onReload: reloadPage,
    }),
  })
}

const GeneralApprovalPicker = deferredPanel('普通费用关联审批',
  () => import('@/components/reimbursement/approvals/GeneralApprovalPicker.vue'))
const OaSubmissionStatus = deferredPanel('提交状态',
  () => import('@/components/reimbursement/submission/OaSubmissionStatus.vue'))
const SubmittedReimbursement = deferredPanel('已提交的报销详情',
  () => import('@/components/reimbursement/workspace/SubmittedReimbursement.vue'))

const props = withDefaults(defineProps<{
  mobile?: boolean
}>(), {
  mobile: false,
})

const auth = useAuthStore()
const router = useRouter()
const health = useHealthStore()
const drafts = useReimbursementDraftStore()
const submission = useReimbursementSubmissionStore()

const editor = useReimbursementEditor(props)
const {
  session, activity, viewport, form, savingFlow, attention, recovery,
  approvalSelector, refreshFormOptions, recoverAccountingOptions,
} = editor
const materials = useReimbursementReviewMaterials()
const workspace = useReimbursementWorkspace(editor)
const records = useReimbursementRecords(editor, workspace)
const switching = useReimbursementSwitch(editor, workspace, materials.awaitingMaterialUpload)
const department = useReimbursementDepartment(editor, workspace, switching)
const accounting = useReimbursementAccounting(session, activity, form)
const output = useReimbursementOutput(editor, accounting, materials)
const { recoverSettingsEntry, pageReloadBlock, reloadPage } = useReimbursementNavigation(editor)

const {
  sessionScope, historyScope, isGeneral, reimbursementSubject, hasReimbursementLogin,
  historyOrigin, selectableDepartments,
} = session
const {
  operationState, editingAvailability, formReadOnly, expenseItemsCard, localUploadFailureReason,
  generalDepartmentConfirmed, changingDepartment, generalDepartmentUnconfirmed, newEntryOpen,
  initializingWorkspace, initializationError, departmentBindingError, switchingReimbursement,
  bindingApprovalDepartment, pendingDepartmentApproval, saving, refreshingMaterialStatus,
  reloadingMaterialDraft, visibleSaveError, workspaceNewRetry, workspaceActionError,
  workspaceConfirmationRequired, recoveringReimbursement,
  verifyingRelatedApprovals, submitFlowPending, replacingTemplate, showDepartmentChange,
  reimbursementOptionsUnavailable, delegationRevoked, templateNeedsAdmin, draftExpired,
  draftUnavailable, activeMaterialRecovery, canReplaceOutdatedForm, draftDepartmentInvalid,
  canRecoverTravelDepartmentFromApproval, departmentGateError, needsReimbursementDepartment,
  showWorkspaceDuringRetry, travelDepartmentNeedsChoice, formOperationBlocked,
} = activity
const { companyValue, budgetCodeValue, generalApprovalIds, queuedGeneralApprovalIds, selectedRelatedApprovals, formDirty } = form
const {
  generalApprovalError, saveGeneralApprovalSelection, reconfirmRelatedApprovals, retrySave,
} = savingFlow
const {
  displayedCompanyLabel, displayedBudgetLabel, selectedTravelTypeLabel, selectedSubsidyApprovals,
  selectedSubsidyTripType, selectedTravelPeriods, accountingOptionsChanged, generalCompanyError,
  generalBudgetError, needsApprovalReconfirmation,
} = accounting
const {
  mobileStep, mobileSteps, mobileStepIndex, stepPanel, mobileFooterDock, mobileFooterHeight,
  reimbursementPage, workspaceEnd, workspaceStyle, setNoticeClearance, restoreWorkspaceFocus,
  scrollToWorkspaceStart, returnToApprovalStep, selectStepAt, focusMobileMaterial,
} = viewport
const { recoverFailedReimbursement } = recovery
const {
  departmentWorkspaceReady, generalDepartment, legacyWorkspace, legacyDrafts, choosingLegacyDraft,
  firstTravelReadbackPending, pendingNewApproval, hasRestartableReimbursement,
  canStartNewReimbursement, openSavedWorkspace, confirmCurrentWorkspace, initializeWorkspace,
  readCurrentAfterFirstApproval, retryWorkspaceInitialization, openCurrentWorkspace,
  newReimbursement, replaceOutdatedForm,
} = workspace
const {
  switchingKind, employeePickerOpen, reimbursementSwitchError, mobileSwitchError,
  workspaceAvailability, reimbursementSwitchBlock, reimbursementSwitchRecheck,
  reimbursementOperationBlock, switchKind, switchReimbursementEmployee,
  openReimbursementEmployeePicker, chooseReimbursementEmployee,
} = switching
const {
  retryDepartmentApproval, selectedDepartmentChoiceId, openDepartmentPicker, closeDepartmentPicker,
  generalDepartmentSelectionDisabled, confirmGeneralDepartment, correctCurrentDepartment,
  chooseTravelApprovalForDepartment, resolveDepartmentForApproval, updateRelatedApprovals,
  confirmDepartmentChoice, cancelDepartmentChoice,
} = department
const {
  materialStatusError, materialDraftReloadError, historyOpeningId,
  historyDetailError, receiptLoadError, submittedResult, submittedReimbursement, historyDisabled,
  loadSubmittedReceipt, openSavedReimbursement, reloadMaterialDraft, refreshMaterialStatus,
  reconcileMaterialRevision, openHistory, chooseHistoryRecord, returnFromHistory,
} = records
const { historyVisible, attachmentPreviewVisible, attentionSuspended, pageAttention, revealAttention } = attention
const historyDialog = shallowRef<typeof import('@/components/reimbursement/ReimbursementHistoryDialog.vue')['default']>()
const historyModuleState = ref<'idle' | 'loading' | 'failed'>('idle')
const {
  generalApprovalOpen, refreshingServiceStatus, serviceRefreshError,
  showSubmissionServiceInWorkspace, displayedSubmissionServiceMessage, attachmentPreview,
  showAttachmentPreview, finishAttachmentPreview, outputAvailability, submissionButtonReason,
  previewDisabledReason, prepareExcelPreview, focusReviewApprovals, confirmAndSubmit,
  refreshSubmissionService,
} = output
const { reviewMaterials, attachmentNames, awaitingMaterialUpload, hasValidSubsidy } = materials

const showHeaderNewReimbursement = computed(() => hasReimbursementLogin.value && !historyOrigin.value)
const newReimbursementDisabled = computed(() => changingDepartment.value || generalDepartmentUnconfirmed.value
  || (needsReimbursementDepartment.value ? bindingApprovalDepartment.value || switchingKind.value
    : !canStartNewReimbursement.value || drafts.busy || reimbursementOptionsUnavailable.value))

function openTemplateSettings(): void {
  if (!auth.isAdmin) return
  void router.push({
    path: settingsPath(props.mobile),
    hash: settingsHash(TEMPLATE_CATALOG_ID, isGeneral.value ? 'general' : 'travel'),
  })
}

async function showHistoryDialog(): Promise<void> {
  if (historyDisabled.value || historyModuleState.value !== 'idle') return
  const scope = historyScope()
  const draftId = drafts.currentDraft?.id
  if (!historyDialog.value) {
    historyModuleState.value = 'loading'
    try {
      historyDialog.value = (await import('@/components/reimbursement/ReimbursementHistoryDialog.vue')).default
    } catch {
      historyModuleState.value = 'failed'
      return
    }
    historyModuleState.value = 'idle'
  }
  if (session.isDisposed() || scope !== historyScope() || draftId !== drafts.currentDraft?.id) return
  // Saving only blocks choosing a record. It does not cancel an accepted open.
  if (employeePickerOpen.value || activity.confirmingDraftReload.value || !openHistory()) {
    shortNotice.warning('请完成当前操作后重新打开报销记录')
  }
}

async function advanceMobileStep(): Promise<void> {
  if (!isGeneral.value && mobileStep.value === 'basics' && !selectedRelatedApprovals.value.length) {
    shortNotice.warning('请至少关联一张已通过的出差审批')
    return
  }
  if (mobileStep.value !== 'review') {
    selectStepAt(mobileStepIndex.value + 1)
    return
  }
  await confirmAndSubmit()
}

async function handleMobilePrimaryAction(): Promise<void> {
  if (mobileStep.value === 'review' && canReplaceOutdatedForm.value) {
    await replaceOutdatedForm()
    return
  }
  if (formReadOnly.value) {
    scrollToWorkspaceStart()
    return
  }
  await advanceMobileStep()
}

onMounted(async () => { void health.check(); await auth.bootstrap(); await initializeWorkspace() })
watch(reimbursementSubject, () => {
  newEntryOpen.value = false
  generalDepartmentConfirmed.value = false
  changingDepartment.value = false
  legacyWorkspace.value = undefined
  generalDepartmentUnconfirmed.value = false
})

watch([sessionScope, reimbursementSubject], ([currentScope, subject], [, previousSubject]) => {
  const resolvingTravelDepartment = subject === previousSubject && bindingApprovalDepartment.value
  savingFlow.resetSave()
  activity.resetActivity()
  department.resetDepartmentChoice()
  output.resetServiceStatus()
  recovery.invalidateRecovery()
  workspace.resetWorkspace()
  records.resetReads()
  if (currentScope && !resolvingTravelDepartment) void initializeWorkspace()
  else workspace.forgetInitialization()
})
onBeforeUnmount(() => submission.abort())
</script>

<template>
  <main
    ref="reimbursementPage"
    class="page-shell reimbursement-page"
    :class="{ 'page-shell--mobile': props.mobile, 'page-shell--submitted': submittedResult }"
    :style="workspaceStyle"
  >
    <ReimbursementHeader
      :mobile="props.mobile"
      :general="isGeneral"
      :view="historyOrigin ? 'history' : hasReimbursementLogin ? 'current' : 'guest'"
      :initializing="initializingWorkspace"
      :history-disabled="historyDisabled || historyModuleState === 'failed'"
      :history-loading="historyModuleState === 'loading'"
      :return-disabled="submission.submitting || refreshingServiceStatus || switchingReimbursement"
      :new-disabled="newReimbursementDisabled"
      :blank="!needsReimbursementDepartment && !hasRestartableReimbursement"
      :switch-disabled="switchingKind || Boolean(reimbursementSwitchBlock || reimbursementSwitchRecheck)"
      @history="showHistoryDialog"
      @return="returnFromHistory"
      @start="newReimbursement"
      @switch-kind="switchKind"
    >
      <template #status>
        <ReimbursementSaveIndicator
          v-if="auth.status === 'authenticated' && !needsReimbursementDepartment && !historyOrigin"
          :activity="operationState.activity"
          :load-failed="Boolean(initializationError)"
          :save-failed="Boolean(visibleSaveError)"
          :dirty="formDirty"
          :readonly="formReadOnly"
        />
      </template>
      <ReimbursementSubjectControls
        v-if="!isGeneral && hasReimbursementLogin && !historyOrigin"
        :activity="operationState.activity"
        :availability="workspaceAvailability"
        :revoked="delegationRevoked"
        :failed-upload-reason="localUploadFailureReason"
        :awaiting-upload="awaitingMaterialUpload"
        :error="!props.mobile && !employeePickerOpen ? reimbursementSwitchError : ''"
        @choose="openReimbursementEmployeePicker"
        @personal="switchReimbursementEmployee(null)"
        @dismiss="reimbursementSwitchError = ''"
      />
    </ReimbursementHeader>
    <ActionableAlert
      v-if="auth.settingsEntryError"
      data-testid="settings-entry-error"
      :message="auth.settingsEntryError.message"
    >
      <span v-if="!auth.settingsEntryError.retryTarget && pageReloadBlock">{{ pageReloadBlock }}。</span>
      <template #actions>
        <el-button
          type="primary"
          link
          :disabled="!auth.settingsEntryError.retryTarget && Boolean(pageReloadBlock)"
          @click="recoverSettingsEntry"
        >
          {{ auth.settingsEntryError.retryTarget ? '重试进入设置' : '刷新页面' }}
        </el-button>
      </template>
    </ActionableAlert>
    <PanelLoadError
      v-if="historyModuleState === 'failed' && hasReimbursementLogin && !historyOrigin"
      data-testid="history-load-error"
      message="报销记录界面加载失败，请刷新页面后重新打开。"
      :reload-block="pageReloadBlock"
      @reload="reloadPage"
    />
    <ReimbursementLoginCard v-if="auth.status === 'loading' || auth.status === 'idle' || auth.status === 'mock_required'" />
    <LegacyDraftChoices
      v-else-if="legacyDrafts.length"
      :drafts="legacyDrafts"
      :busy="choosingLegacyDraft"
      :error="initializationError"
      @select="openSavedWorkspace($event, { workspace: legacyWorkspace })"
      @reload="retryWorkspaceInitialization"
    />

    <template v-else-if="hasReimbursementLogin || historyOrigin">
      <ReimbursementDepartmentGate
        v-if="needsReimbursementDepartment && !historyOrigin"
        v-model="generalDepartment"
        :general="isGeneral"
        :changing="changingDepartment"
        :departments="selectableDepartments"
        :busy="bindingApprovalDepartment"
        :confirm-disabled="generalDepartmentSelectionDisabled"
        :cancel-disabled="changingDepartment ? generalDepartmentUnconfirmed : Boolean(pendingDepartmentApproval)"
        :can-return="newEntryOpen && auth.status === 'authenticated'"
        :error="departmentGateError"
        :retry="firstTravelReadbackPending ? 'read' : retryDepartmentApproval ? 'approval' : initializationError ? 'initialize' : undefined"
        :initializing="initializingWorkspace"
        @confirm="confirmGeneralDepartment"
        @cancel="closeDepartmentPicker"
        @return="newEntryOpen = false"
        @read="readCurrentAfterFirstApproval"
        @approval="retryDepartmentApproval && resolveDepartmentForApproval(retryDepartmentApproval, auth.session?.selectedDepartment?.id)"
        @initialize="retryWorkspaceInitialization"
      >
        <TravelApprovalSelector
          v-if="departmentWorkspaceReady || drafts.currentDraft"
          :key="reimbursementSubject"
          :model-value="newEntryOpen && !bindingApprovalDepartment ? [] : selectedRelatedApprovals"
          :mobile="props.mobile"
          :busy="bindingApprovalDepartment || switchingReimbursement || firstTravelReadbackPending"
          :delegated="Boolean(auth.session?.operator)"
          single
          class="department-gate-approvals"
          @update:model-value="chooseTravelApprovalForDepartment"
        />
        <el-skeleton
          v-else-if="!departmentGateError"
          :rows="3"
          animated
          aria-label="正在恢复当前报销"
        />
      </ReimbursementDepartmentGate>
      <div
        v-show="!needsReimbursementDepartment || Boolean(historyOrigin)"
        class="workspace-content"
      >
        <el-card
          v-if="initializingWorkspace && !reloadingMaterialDraft && !showWorkspaceDuringRetry"
          shadow="never"
          class="content-card"
          aria-busy="true"
        >
          <el-skeleton
            :rows="6"
            animated
          />
        </el-card>
        <template v-else>
          <WorkspaceLoadNotices
            :initialization-error="initializationError"
            :department-error="departmentBindingError"
            :department-invalid="draftDepartmentInvalid && !operationState.verification.reloadRequired"
            :manual-department="isGeneral || travelDepartmentNeedsChoice"
            :can-choose-approval="canRecoverTravelDepartmentFromApproval"
            :activity="operationState.activity"
            :action-error="workspaceActionError"
            :retry="workspaceNewRetry ?? (workspaceConfirmationRequired ? 'confirm' : undefined)"
            :new-disabled="newReimbursementDisabled"
            :can-replace="canReplaceOutdatedForm"
            @approvals="returnToApprovalStep()"
            @correct="correctCurrentDepartment()"
            @reload="retryWorkspaceInitialization"
            @confirm="confirmCurrentWorkspace"
            @start="newReimbursement"
            @replace="replaceOutdatedForm"
          />
          <ReimbursementOptionNotices
            :unavailable="Boolean(drafts.currentDraft && reimbursementOptionsUnavailable && !historyOrigin)"
            :needs-admin="templateNeedsAdmin"
            :accounting-changed="Boolean(accountingOptionsChanged)"
            :needs-reconfirmation="needsApprovalReconfirmation"
            :saving="saving"
            :verifying="verifyingRelatedApprovals"
            @settings="openTemplateSettings"
            @refresh="refreshFormOptions"
            @recover="recoverAccountingOptions"
            @reconfirm="reconfirmRelatedApprovals"
          />
          <template v-if="drafts.currentDraft">
            <DraftRecoveryNotices
              :draft="operationState.draft"
              :verification="operationState.verification"
              :activity="operationState.activity"
              :history="Boolean(historyOrigin)"
              :recovery-pending="activeMaterialRecovery"
              :can-restart="canStartNewReimbursement && !reimbursementOptionsUnavailable"
              :can-replace="canReplaceOutdatedForm"
              :readonly="formReadOnly"
              :save-failed="Boolean(visibleSaveError)"
              :save-error="visibleSaveError"
              @current="openCurrentWorkspace"
              @recover="recoverFailedReimbursement"
              @restart="newReimbursement"
              @replace="replaceOutdatedForm"
              @reload="openSavedReimbursement(drafts.currentDraft.id)"
              @save="retrySave"
            />
            <SubmittedReimbursement
              v-if="submittedResult"
              :draft="drafts.currentDraft"
              :receipt="submittedReimbursement"
              :error="receiptLoadError"
              :mobile="props.mobile"
              :general="isGeneral"
              :history="Boolean(historyOrigin)"
              :pending-approval="Boolean(pendingNewApproval)"
              :attachment-names="attachmentNames"
              :preview-disabled-reason="previewDisabledReason"
              :preview-pending="outputAvailability.previewPending"
              :approvals="selectedSubsidyApprovals"
              @retry="loadSubmittedReceipt"
              @reload="openSavedReimbursement(drafts.currentDraft.id)"
            />
            <div
              v-else-if="drafts.currentDraft.status === 'LOCKED'
                || (submission.activeDraftId === drafts.currentDraft.id && (submission.progressLabel || submission.errorMessage))"
              data-attention-target="submission"
            >
              <OaSubmissionStatus
                :mobile="props.mobile"
                :can-start-new="showHeaderNewReimbursement && !newReimbursementDisabled"
                :pending-approval="Boolean(pendingNewApproval)"
                :refreshing="refreshingServiceStatus"
                :expired="draftExpired"
                :can-recover="!drafts.currentDraft.workspaceRetired && !draftExpired && !draftUnavailable"
                :recovery-disabled="workspaceConfirmationRequired || drafts.busy || reimbursementOptionsUnavailable"
                :recovering="recoveringReimbursement"
                @refresh="refreshSubmissionService(true)"
                @recover="recoverFailedReimbursement"
              />
            </div>
            <SubmissionServiceNotice
              v-if="!submittedResult && showSubmissionServiceInWorkspace && (displayedSubmissionServiceMessage || serviceRefreshError)"
              :message="displayedSubmissionServiceMessage"
              :refresh-error="serviceRefreshError"
              :loading="refreshingServiceStatus"
              :checking="submission.oaSubmissionEnabled === null"
              @refresh="refreshSubmissionService(false, $event)"
            />
            <MobileStepNavigation
              v-if="props.mobile && !submittedResult"
              :steps="mobileSteps"
              :current="mobileStepIndex"
              @select="selectStepAt"
            />
            <ReimbursementStepPanel
              v-if="!submittedResult"
              v-bind="stepPanel('basics')"
              data-testid="mobile-approval-step"
            >
              <ReimbursementBasicsCard
                v-model:company="companyValue"
                v-model:budget="budgetCodeValue"
                :mobile="props.mobile"
                :general="isGeneral"
                :readonly="formReadOnly"
                :editing="editingAvailability"
                :show-department-change="showDepartmentChange"
                :department-block="reimbursementOperationBlock || reimbursementSwitchRecheck"
                :company-error="generalCompanyError"
                :budget-error="generalBudgetError"
                @change-department="openDepartmentPicker"
              >
                <div
                  v-if="isGeneral"
                  id="general-approval-anchor"
                  role="group"
                  aria-label="关联审批单"
                  tabindex="-1"
                  :class="{ 'approval-anchor--expanded': generalApprovalOpen }"
                >
                  <GeneralApprovalPicker
                    :key="drafts.currentDraft.id"
                    v-model:expanded="generalApprovalOpen"
                    :draft-id="drafts.currentDraft.id"
                    :model-value="queuedGeneralApprovalIds ?? generalApprovalIds"
                    :saved-approvals="drafts.currentDraft.input.generalApprovalSummaries"
                    :mobile="props.mobile"
                    :active="!props.mobile || mobileStep === 'basics'"
                    :readonly="formReadOnly && !verifyingRelatedApprovals"
                    :busy="verifyingRelatedApprovals || drafts.processingFiles || drafts.busy"
                    :save-error="generalApprovalError"
                    @update:model-value="saveGeneralApprovalSelection"
                  />
                </div>
                <TravelApprovalSelector
                  v-else
                  :key="reimbursementSubject"
                  ref="approvalSelector"
                  :delegated="Boolean(auth.session?.operator)"
                  :model-value="selectedRelatedApprovals"
                  :mobile="props.mobile"
                  :linked-approvals="drafts.currentDraft.relatedApprovals"
                  :readonly="formReadOnly && !canRecoverTravelDepartmentFromApproval"
                  :busy="drafts.processingFiles || verifyingRelatedApprovals || bindingApprovalDepartment"
                  @update:model-value="updateRelatedApprovals"
                />
                <TravelAccountingSummary
                  v-if="!isGeneral"
                  :mobile="props.mobile"
                  :company="displayedCompanyLabel"
                  :budget="displayedBudgetLabel"
                  :travel-type="selectedTravelTypeLabel"
                  :periods="selectedTravelPeriods"
                />
              </ReimbursementBasicsCard>
            </ReimbursementStepPanel>
            <fieldset
              v-if="!submittedResult"
              v-show="!props.mobile || mobileStep === 'materials' || (!isGeneral && mobileStep === 'subsidy')"
              class="editor-fieldset"
              :disabled="formOperationBlocked"
            >
              <ReimbursementStepPanel
                v-if="!isGeneral"
                v-bind="stepPanel('subsidy')"
                data-testid="mobile-subsidy-step"
              >
                <TripSubsidyCard
                  :mobile="props.mobile"
                  :readonly="formReadOnly || drafts.processingFiles"
                  :approvals="selectedSubsidyApprovals"
                  :approval-trip-type="selectedSubsidyTripType"
                />
              </ReimbursementStepPanel>
              <ReimbursementStepPanel
                v-bind="stepPanel('materials')"
                data-testid="mobile-material-step"
              >
                <ExpenseItemsCard
                  ref="expenseItemsCard"
                  :has-valid-subsidy="hasValidSubsidy"
                  :mobile="props.mobile"
                  :readonly="formReadOnly"
                  :dialog-container="reimbursementPage"
                  :refreshing-material-status="refreshingMaterialStatus"
                  :material-status-error="materialStatusError"
                  :refreshing-draft="reloadingMaterialDraft"
                  :draft-refresh-error="materialDraftReloadError"
                  :save-error="visibleSaveError"
                  @refresh-draft="reloadMaterialDraft"
                  @refresh-material-status="refreshMaterialStatus"
                  @material-revision-changed="reconcileMaterialRevision"
                />
              </ReimbursementStepPanel>
            </fieldset>
            <ReimbursementStepPanel
              v-if="!submittedResult"
              v-bind="stepPanel('review')"
              data-testid="mobile-review-step"
              tabindex="-1"
            >
              <ReimbursementReview
                :mobile="props.mobile"
                :active="!props.mobile || mobileStep === 'review'"
                :readonly="formReadOnly"
                :session-scope="sessionScope"
                :overview="{
                  general: isGeneral, company: displayedCompanyLabel, budget: displayedBudgetLabel,
                  periods: selectedTravelPeriods, approvalCount: isGeneral ? generalApprovalIds.length : selectedRelatedApprovals.length,
                }"
                :materials="reviewMaterials"
                :failed-upload="Boolean(localUploadFailureReason)"
                :availability="outputAvailability"
                :submitting="submitFlowPending || submission.submitting"
                :prepare-preview="prepareExcelPreview"
                @approvals="focusReviewApprovals"
                @locate="focusMobileMaterial"
                @preview="showAttachmentPreview"
                @submit="confirmAndSubmit"
              >
                <SubmissionServiceNotice
                  v-if="!showSubmissionServiceInWorkspace && (displayedSubmissionServiceMessage || serviceRefreshError)"
                  class="submission-service-notice--review"
                  :message="displayedSubmissionServiceMessage"
                  :refresh-error="serviceRefreshError"
                  :loading="refreshingServiceStatus"
                  :checking="submission.oaSubmissionEnabled === null"
                  @refresh="refreshSubmissionService(false, $event)"
                />
              </ReimbursementReview>
            </ReimbursementStepPanel>
            <div
              v-if="props.mobile && !submittedResult"
              ref="mobileFooterDock"
              class="mobile-step-footer-dock"
            >
              <MobileStepFooter
                :steps="mobileSteps"
                :current="mobileStepIndex"
                :readonly="formReadOnly"
                :can-replace="canReplaceOutdatedForm"
                :replacing="replacingTemplate"
                :submitting="submitFlowPending || submission.submitting"
                :submit-reason="submissionButtonReason"
                @previous="selectStepAt(mobileStepIndex - 1)"
                @primary="handleMobilePrimaryAction"
              />
            </div>
          </template>
        </template>
      </div>
    </template>
    <ReimbursementLoginCard v-else />
    <span
      ref="workspaceEnd"
      class="visually-hidden"
      tabindex="-1"
    >报销内容</span>
    <ReviewAttachmentPreview
      v-if="attachmentPreview"
      v-model="attachmentPreviewVisible"
      :attachment="attachmentPreview"
      :mobile="props.mobile"
      @closed="finishAttachmentPreview"
    />
    <ReimbursementAttentionNotice
      :notice="pageAttention"
      :mobile="props.mobile"
      :footer-height="props.mobile && !submittedResult ? mobileFooterHeight || 116 : 0"
      :suspended="attentionSuspended || (props.mobile && employeePickerOpen)"
      :switch-failed="Boolean(mobileSwitchError)"
      :service-unavailable="health.available === false"
      @clearance="setNoticeClearance"
      @restore-focus="restoreWorkspaceFocus"
      @reveal="revealAttention(undefined, true)"
    >
      <template #switch-error>
        <ReimbursementSwitchError
          mobile
          :message="mobileSwitchError"
          @dismiss="reimbursementSwitchError = ''"
        />
      </template>
      <template #service-error>
        <ActionableAlert
          class="workspace-service-status"
          :class="props.mobile ? 'hero-service-status--mobile' : 'hero-service-status'"
          message="服务暂不可用"
          omit-retry-hint
          compact
        >
          <template #actions>
            <PendingActionButton
              link
              type="primary"
              :busy="health.loading"
              data-workspace-notice-action
              @click="health.check()"
            >
              重新检查服务
            </PendingActionButton>
          </template>
        </ActionableAlert>
      </template>
    </ReimbursementAttentionNotice>
    <component
      :is="historyDialog"
      v-if="historyDialog"
      v-model="historyVisible"
      :mobile="props.mobile"
      :scope="historyScope"
      :current-id="drafts.currentDraft?.id"
      :busy="drafts.busy || saving"
      :opening-id="historyOpeningId"
      :detail-error="historyDetailError"
      @select="chooseHistoryRecord"
    />
    <DepartmentChoiceDialog
      v-model="selectedDepartmentChoiceId"
      :mobile="props.mobile"
      :approval="pendingDepartmentApproval"
      :departments="selectableDepartments"
      :busy="bindingApprovalDepartment"
      @cancel="cancelDepartmentChoice"
      @confirm="confirmDepartmentChoice"
    />
    <ReimbursementEmployeePicker
      v-model="employeePickerOpen"
      :switching="switchingReimbursement"
      :switch-error="reimbursementSwitchError"
      :mobile="mobile"
      @choose="chooseReimbursementEmployee"
      @search-start="reimbursementSwitchError = ''"
    />
  </main>
</template>

<style scoped>
.workspace-content { display: contents; }
.hero-service-status {
  width: min(272px, 100%);
  box-shadow: var(--el-box-shadow-light);
}
:is(.hero-service-status, .hero-service-status--mobile) :deep(.el-button) { min-width: 108px; }
.submission-service-notice--review { margin-top: 12px; }
.reimbursement-page {
  --workspace-gap: 18px;
  --workspace-base-bottom: 48px;
  display: flex;
  flex-direction: column;
  gap: var(--workspace-gap);
  padding-top: 24px;
  padding-bottom: max(var(--workspace-base-bottom), var(--workspace-notice-clearance));
}
.reimbursement-page > .hero,
.reimbursement-page :is(.reimbursement-card, .summary-card) { margin-block: 0; }
.reimbursement-page > .hero { display: block; }
.reimbursement-page :deep(.el-alert) { border-radius: 10px; }
.content-card .department-gate-approvals { margin-top: 0; padding-top: 0; border-top: 0; }
.editor-fieldset { min-width: 0; padding: 0; margin: 0; border: 0; }
.editor-fieldset { display: flex; flex-direction: column; gap: var(--workspace-gap); }
.page-shell--mobile {
  --workspace-gap: 14px;
  --workspace-card-padding: 16px;
  --workspace-inline-padding: 12px;
  --workspace-max-width: 560px;
  --workspace-base-bottom: var(--mobile-footer-height, 116px);
  min-height: 100vh;
  min-height: 100dvh;
  width: min(100%, var(--workspace-max-width));
  padding: 16px var(--workspace-inline-padding) max(var(--workspace-base-bottom), var(--workspace-notice-clearance));
}
.page-shell--mobile.page-shell--submitted { --workspace-base-bottom: 24px; }
.page-shell--mobile :is(.mobile-step-panel, #general-approval-anchor) { scroll-margin-block-start: 80px; }
/* 预留展开审批的操作区，避免慢加载时滚到页底后只露出标题。 */
.page-shell--mobile .approval-anchor--expanded :deep(> p[role="status"]) { min-height: 160px; }
.page-shell--mobile :deep(.content-card) { border-radius: 16px; }
.page-shell--mobile :deep(.content-card > .el-card__header),
.page-shell--mobile :deep(.content-card:not(.summary-card--preview-only) > .el-card__body) { padding: var(--workspace-card-padding); }
.mobile-step-footer-dock {
  position: fixed;
  left: 50%;
  bottom: 0;
  z-index: 10;
  width: min(100%, 560px);
  padding-top: 18px;
  transform: translateX(-50%);
}
@media (max-width: 420px) {
  .page-shell--mobile { --workspace-inline-padding: 8px; }
}
</style>
