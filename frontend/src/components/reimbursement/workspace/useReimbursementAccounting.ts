import { computed, onBeforeUnmount, watch } from 'vue'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { TripType } from '@/types/expenses'
import type {
  ReimbursementRelatedApproval, ReimbursementRelatedApprovalSelection, OaTravelApproval,
} from '@/types/reimbursements'
import { groupOverlappingSubsidyTrips } from '@/utils/subsidyTripGroups'
import {
  mappedTravelTypeOption, subsidyTripTypeForProfile, subsidyTripTypeForTravelLabel,
} from '@/utils/travelTypes'
import type { ReimbursementSession } from './useReimbursementSession'
import type { ReimbursementActivity } from './useReimbursementActivity'
import type { ReimbursementFormInput } from './useReimbursementFormInput'

/** Derive accounting labels and synchronize subsidies only after the approval selection is verified. */
export function useReimbursementAccounting(
  session: ReimbursementSession,
  activity: ReimbursementActivity,
  form: ReimbursementFormInput,
) {
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const { sessionScope, isDisposed, isGeneral } = session
  const {
    formReadOnly, bindingApprovalDepartment, saveRequiresReload, verifyingRelatedApprovals,
  } = activity
  const { companyValue, budgetCodeValue, selectedRelatedApprovals, relatedDirty } = form

  const companyOptions = computed(() => drafts.reimbursementOptions?.companyOptions ?? [])
  const budgetOptions = computed(() => drafts.reimbursementOptions?.budgetCodeOptions ?? [])
  const companyLabel = computed(() => companyOptions.value.find((option) => option.value === companyValue.value)?.label ?? companyValue.value)
  const budgetLabel = computed(() => budgetOptions.value.find((option) => option.value === budgetCodeValue.value)?.label ?? budgetCodeValue.value)

  function approvalForDisplay(
    selection: ReimbursementRelatedApprovalSelection,
  ): OaTravelApproval | ReimbursementRelatedApproval | undefined {
    const candidate = drafts.travelApprovals.find(
      (approval) => approval.processInstanceId === selection.processInstanceId,
    )
    const linked = drafts.currentDraft?.relatedApprovals.find(
      (approval) => approval.processInstanceId === selection.processInstanceId,
    )
    return relatedDirty.value ? candidate ?? linked : linked ?? candidate
  }
  const selectedTravelTypeLabel = computed(() => {
    const first = selectedRelatedApprovals.value[0]
    if (!first) return ''
    const approval = approvalForDisplay(first)
    if (approval && 'travelTypeOption' in approval) return approval.travelTypeOption.label
    const profile = drafts.reimbursementOptions?.travelProfiles.find(
      (item) => item.profileKey === first.profileKey,
    )
    return mappedTravelTypeOption(profile, approval?.sourceTravelTypeValue)?.label ?? ''
  })
  const selectedSubsidyApprovals = computed(() => selectedRelatedApprovals.value.flatMap((selection) => {
    const approval = approvalForDisplay(selection)
    return approval ? [{
      processInstanceId: approval.processInstanceId,
      title: approval.title,
      startDate: approval.startDate,
      endDate: approval.endDate,
    }] : []
  }))
  const selectedSubsidyTripType = computed<TripType | null>(() => {
    const first = selectedRelatedApprovals.value[0]
    if (!first) return null
    const approval = approvalForDisplay(first)
    if (approval && 'subsidyTripType' in approval && approval.subsidyTripType !== undefined) {
      return approval.subsidyTripType
    }
    const profile = drafts.reimbursementOptions?.travelProfiles.find(
      (item) => item.profileKey === first.profileKey,
    )
    return profile
      ? subsidyTripTypeForProfile(profile, approval?.sourceTravelTypeValue)
      : subsidyTripTypeForTravelLabel(selectedTravelTypeLabel.value)
  })
  const selectedTravelPeriods = computed(() => groupOverlappingSubsidyTrips(
    selectedSubsidyApprovals.value.length ? selectedSubsidyApprovals.value.map(({ processInstanceId, startDate, endDate }) => ({
      ...expense.trip, relatedApprovalId: processInstanceId, startDate, endDate,
    })) : expense.subsidyTrips,
  )
    .map((item) => ({ startDate: item.startDate, endDate: item.endDate })))
  const pendingApprovalAccounting = computed(() => {
    if (!relatedDirty.value || !selectedRelatedApprovals.value.length) return null
    const candidates = selectedRelatedApprovals.value.map((selection) => drafts.travelApprovals.find(
      (approval) => approval.processInstanceId === selection.processInstanceId,
    ))
    if (candidates.some((candidate) => !candidate)) return null
    const company = candidates[0]?.companyOption
    const budget = candidates[0]?.budgetCodeOption
    if (!company || !budget || candidates.some((candidate) => (
      candidate?.companyOption?.value !== company.value
      || candidate?.budgetCodeOption?.value !== budget.value
    ))) return null
    return {
      companyLabel: company.label || company.value,
      budgetLabel: budget.label || budget.value,
    }
  })
  const displayedCompanyLabel = computed(() => relatedDirty.value
    ? pendingApprovalAccounting.value?.companyLabel ?? ''
    : companyLabel.value)
  const displayedBudgetLabel = computed(() => relatedDirty.value
    ? pendingApprovalAccounting.value?.budgetLabel ?? ''
    : budgetLabel.value)
  const accountingOptionsChanged = computed(() => !formReadOnly.value && !relatedDirty.value
    && Boolean(drafts.reimbursementOptions) && selectedRelatedApprovals.value.length > 0
    && ((companyValue.value && !companyOptions.value.some((option) => option.value === companyValue.value))
      || (budgetCodeValue.value && !budgetOptions.value.some((option) => option.value === budgetCodeValue.value))))
  const checkGeneralAccounting = computed(() => isGeneral.value && !formReadOnly.value && Boolean(drafts.reimbursementOptions))
  const generalCompanyError = computed(() => checkGeneralAccounting.value && companyValue.value
    && !companyOptions.value.some((option) => option.value === companyValue.value) ? '原报销主体已停用，请重新选择' : '')
  const generalBudgetError = computed(() => checkGeneralAccounting.value && budgetCodeValue.value
    && !budgetOptions.value.some((option) => option.value === budgetCodeValue.value) ? '原预算代码已停用，请重新选择' : '')
  const needsApprovalReconfirmation = computed(() => Boolean(!formReadOnly.value && !accountingOptionsChanged.value
    && drafts.currentDraft?.relatedApprovals.length && !drafts.currentDraft.input.accountingSourceVerified))
  const relatedApprovalVerificationPending = computed(() => Boolean(
    verifyingRelatedApprovals.value || (selectedRelatedApprovals.value.length && relatedDirty.value),
  ))

  watch(budgetLabel, (label) => { expense.manualProjectText = label })
  watch(() => drafts.reimbursementOptions?.attendanceCalendar, (calendar) => {
    expense.attendanceCalendar = calendar
  }, { immediate: true, flush: 'sync' })
  const deferSubsidySync = computed(() => expense.legacySubsidyReviewRequired || verifyingRelatedApprovals.value || bindingApprovalDepartment.value
    || relatedDirty.value || saveRequiresReload.value
    || (drafts.currentDraft && !['DRAFT', 'REVIEW_READY'].includes(drafts.currentDraft.status)))
  watch([selectedSubsidyApprovals, deferSubsidySync], ([approvals, deferred]) => {
    if (deferred) return
    expense.syncSubsidyApprovals(approvals)
  }, {
    deep: true,
    immediate: true,
  })
  watch([selectedSubsidyTripType, deferSubsidySync], ([value, deferred]) => {
    if (deferred) return
    if (value && expense.trip.tripType !== value) expense.setTripType(value)
  }, { immediate: true })

  let calculationTimer: ReturnType<typeof setTimeout> | undefined
  watch(() => [
    sessionScope(),
    expense.includeSubsidy,
    expense.attendanceCalendar,
    expense.trip,
    expense.subsidyTrips,
    expense.items,
    drafts.processingFiles,
    formReadOnly.value,
  ], () => {
    if (calculationTimer) clearTimeout(calculationTimer)
    const scope = sessionScope()
    if (!scope || isDisposed() || drafts.processingFiles || formReadOnly.value) return
    calculationTimer = setTimeout(() => {
      if (!isDisposed() && sessionScope() === scope && !drafts.processingFiles && !formReadOnly.value) void expense.refreshCalculations()
    }, 250)
  }, { deep: true })

  onBeforeUnmount(() => {
    if (calculationTimer) clearTimeout(calculationTimer)
  })

  return {
    companyOptions, budgetOptions, companyLabel, budgetLabel, displayedCompanyLabel,
    displayedBudgetLabel, selectedTravelTypeLabel, selectedSubsidyApprovals, selectedSubsidyTripType,
    selectedTravelPeriods, accountingOptionsChanged, generalCompanyError, generalBudgetError,
    needsApprovalReconfirmation, relatedApprovalVerificationPending,
  }
}

export type ReimbursementAccounting = ReturnType<typeof useReimbursementAccounting>
