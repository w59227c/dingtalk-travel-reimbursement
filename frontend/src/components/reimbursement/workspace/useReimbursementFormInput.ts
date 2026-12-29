import { inputSignature } from '@/utils/reimbursementInput'
import { computed, nextTick, ref, watch } from 'vue'
import { useExpenseStore } from '@/stores/expense'
import { inputAfterRemovingFiles, useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type {
  ReimbursementDraft, ReimbursementDraftInput, ReimbursementRelatedApproval,
  ReimbursementRelatedApprovalSelection,
} from '@/types/reimbursements'
import type { ReimbursementSession } from './useReimbursementSession'

export function relatedSignature(selections: ReimbursementRelatedApprovalSelection[]): string { return JSON.stringify(selections) }

function shanghaiDate(milliseconds: number): string {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(milliseconds))
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${values.year}-${values.month}-${values.day}`
}
export function approvalSelection(approval: ReimbursementRelatedApproval): ReimbursementRelatedApprovalSelection {
  return {
    processInstanceId: approval.processInstanceId, profileKey: approval.profileKey,
    queryWindow: { from: shanghaiDate(approval.queryWindow.startTimeMs), to: shanghaiDate(approval.queryWindow.endTimeMs) },
  }
}
export function cloneRelatedApprovalSelections(
  selections: ReimbursementRelatedApprovalSelection[],
): ReimbursementRelatedApprovalSelection[] {
  return JSON.parse(JSON.stringify(selections)) as ReimbursementRelatedApprovalSelection[]
}

/** Own the saved snapshot separately from the editable baseline and unacknowledged writes. */
export function useReimbursementFormInput(session: ReimbursementSession) {
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const { sessionScope, isCurrentDraft, isGeneral } = session

  const companyValue = ref('')
  const budgetCodeValue = ref('')
  const generalApprovalIds = computed(() => drafts.currentDraft?.input.generalApprovalIds ?? [])
  // Only the dedicated approval write may change the saved IDs in currentFormInput.
  const queuedGeneralApprovalIds = ref<string[] | null>(null)
  const selectedRelatedApprovals = ref<ReimbursementRelatedApprovalSelection[]>([])
  const editableInputBaseline = ref('')
  const savedInputSignature = ref('')
  // Returning to the last acknowledged input cannot undo a write whose response was lost.
  const unverifiedSave = ref<'normalization' | 'edit' | null>(null)
  const savedRelatedSignature = ref('')

  // Approval verification can run before autosave. Carry only confirmed file
  // detachments into both baselines, without acknowledging unrelated live edits.
  watch(() => drafts.lastDetachedFileIds, ids => {
    if (!ids) return
    for (const baseline of [savedInputSignature, editableInputBaseline]) {
      if (baseline.value) baseline.value = inputSignature(inputAfterRemovingFiles(JSON.parse(baseline.value), ids))
    }
  }, { flush: 'sync' })

  const currentFormInput = computed<ReimbursementDraftInput>(() => {
    if (isGeneral.value) return {
      ocrDispositionVersion: 1,
      companyValue: companyValue.value,
      budgetCodeValue: budgetCodeValue.value,
      generalApprovalIds: generalApprovalIds.value,
      trip: null,
      items: expense.buildDraftExpenseItems(),
      dismissedOcrFileIds: [...expense.dismissedOcrFileIds],
    }
    const trips = expense.tripPayloads()
    return {
      ocrDispositionVersion: 1,
      companyValue: companyValue.value,
      budgetCodeValue: budgetCodeValue.value,
      trip: expense.legacySubsidyReviewRequired && expense.includeSubsidy
        ? drafts.currentDraft?.input.trip ?? null
        : expense.subsidyTrips.length ? null : trips[0] ?? null,
      trips: expense.subsidyTrips.length ? trips : [],
      editingState: {
        includeSubsidy: expense.includeSubsidy,
        ...(expense.legacySubsidyReviewRequired ? { legacySubsidyReviewRequired: true } : {}),
        trip: {
          ...expense.trip,
          // Persist the same half-day encoding checked by the backend at submission.
          startTime: trips[0]?.startTime ?? expense.trip.startTime,
          endTime: trips.at(-1)?.endTime ?? expense.trip.endTime,
        },
        trips: expense.subsidyTrips.map((item) => {
          const payload = trips.find((trip) => trip.relatedApprovalId === item.relatedApprovalId)
          return {
            ...item,
            startTime: payload?.startTime ?? item.startTime,
            endTime: payload?.endTime ?? item.endTime,
          }
        }),
      },
      items: expense.buildDraftExpenseItems(),
      dismissedOcrFileIds: [...expense.dismissedOcrFileIds],
    }
  })
  const inputDirty = computed(() => unverifiedSave.value !== null || inputSignature(currentFormInput.value) !== savedInputSignature.value)
  const relatedDirty = computed(() => relatedSignature(selectedRelatedApprovals.value) !== savedRelatedSignature.value)
  const approvalDirty = computed(() => relatedDirty.value || queuedGeneralApprovalIds.value !== null)
  const formDirty = computed(() => inputDirty.value || approvalDirty.value)
  // Saved legacy input may gain defaults or half-day time encoding on hydration.
  // It still needs canonical saving when editable, but is not an employee edit.
  const hasUnsavedUserChanges = computed(() => approvalDirty.value || unverifiedSave.value === 'edit'
    || (inputDirty.value && inputSignature(currentFormInput.value) !== editableInputBaseline.value))

  function withoutActiveSubsidy(
    saved: ReimbursementDraftInput, acknowledged: ReimbursementDraftInput['editingState'],
  ): ReimbursementDraftInput {
    const trip = saved.trip ?? saved.trips?.[0]
    const state: ReimbursementDraftInput['editingState'] = saved.editingState
      ?? (trip && { trip, trips: saved.trips ?? [], includeSubsidy: false })
    const originalId = state?.trip.relatedApprovalId ?? saved.trip?.relatedApprovalId
      ?? (acknowledged?.legacySubsidyReviewRequired ? acknowledged.trip.relatedApprovalId : undefined)
    const reviewRequired = !state?.trips?.length && (originalId || acknowledged?.legacySubsidyReviewRequired)
    return { ...saved, trip: null, trips: [],
      editingState: state ? {
        ...state, includeSubsidy: false,
        ...(reviewRequired ? {
          legacySubsidyReviewRequired: true, trip: { ...state.trip, relatedApprovalId: originalId },
        } : {}),
      } : undefined }
  }

  function acceptDerivedAccounting(subsidyCleared = false, firstApprovalLinked = false): void {
    if (isGeneral.value) return
    const input = drafts.currentDraft?.input
    if (!input) return
    companyValue.value = input.companyValue
    budgetCodeValue.value = input.budgetCodeValue
    // Merge only server-owned values; expense edits made during the request stay live.
    if (savedInputSignature.value) {
      const saved = JSON.parse(savedInputSignature.value) as ReimbursementDraftInput
      // Changing approvals can persist the pending legacy review in the same
      // transaction. Only allow that marker and the original, unmodified trip.
      const linkingSingleTrip = firstApprovalLinked && (saved.trip || saved.editingState)
        && !saved.trips?.length && !saved.editingState?.trips?.length
      if ((expense.legacySubsidyReviewRequired || linkingSingleTrip)
        && input.editingState?.legacySubsidyReviewRequired) {
        if (!saved.editingState && saved.trip) saved.editingState = { includeSubsidy: true, trip: saved.trip }
        if (saved.editingState) saved.editingState.legacySubsidyReviewRequired = true
      }
      const updated = subsidyCleared ? withoutActiveSubsidy(saved, input.editingState) : saved
      savedInputSignature.value = inputSignature({ ...updated, companyValue: input.companyValue, budgetCodeValue: input.budgetCodeValue })
    }
    if (editableInputBaseline.value) {
      const baseline = JSON.parse(editableInputBaseline.value) as ReimbursementDraftInput
      const updated = subsidyCleared ? withoutActiveSubsidy(baseline, input.editingState) : baseline
      editableInputBaseline.value = inputSignature({ ...updated, companyValue: input.companyValue, budgetCodeValue: input.budgetCodeValue })
    }
  }

  function acceptAuthoritativeRelatedApprovals(): void {
    const authoritativeSelections = drafts.currentDraft?.relatedApprovals.map(approvalSelection) ?? []
    const subsidyCleared = Boolean(drafts.currentDraft && savedRelatedSignature.value
      && !authoritativeSelections.length && savedRelatedSignature.value !== relatedSignature([]))
    const firstApprovalLinked = authoritativeSelections.length > 0 && savedRelatedSignature.value === relatedSignature([])
    if (subsidyCleared && expense.includeSubsidy) expense.setSubsidyIncluded(false)
    selectedRelatedApprovals.value = authoritativeSelections
    savedRelatedSignature.value = relatedSignature(authoritativeSelections)
    acceptDerivedAccounting(subsidyCleared, firstApprovalLinked)
    const input = drafts.currentDraft?.input
    if ((subsidyCleared || firstApprovalLinked) && input?.editingState?.legacySubsidyReviewRequired && matchesSavedInput(input)) {
      expense.legacySubsidyReviewRequired = true
      expense.trip.relatedApprovalId = input.editingState.trip.relatedApprovalId ?? undefined
      expense.subsidyTrips = []
    }
  }

  function hasSavedInput(): boolean { return Boolean(savedInputSignature.value) }

  function matchesSavedInput(input: ReimbursementDraftInput): boolean {
    return inputSignature(input) === savedInputSignature.value
  }

  function matchesSavedApprovals(approvals: ReimbursementRelatedApproval[]): boolean {
    return relatedSignature(approvals.map(approvalSelection)) === savedRelatedSignature.value
  }

  function beginSave(): ReimbursementDraftInput {
    const snapshot = JSON.parse(JSON.stringify(currentFormInput.value)) as ReimbursementDraftInput
    // Returning to the baseline cannot confirm an earlier write whose response was lost.
    if (unverifiedSave.value !== 'edit') {
      unverifiedSave.value = inputSignature(snapshot) === editableInputBaseline.value ? 'normalization' : 'edit'
    }
    return snapshot
  }

  function acknowledgeSave(snapshot: ReimbursementDraftInput): void {
    unverifiedSave.value = null
    savedInputSignature.value = inputSignature(snapshot)
    editableInputBaseline.value = savedInputSignature.value
    acceptDerivedAccounting()
  }

  function applyInput(draft: ReimbursementDraft): void {
    companyValue.value = draft.input.companyValue
    budgetCodeValue.value = draft.input.budgetCodeValue
    expense.hydrateFromDraft(draft, drafts.files)
    drafts.acknowledgeDraftInput(draft.id, draft.revision)
    selectedRelatedApprovals.value = draft.relatedApprovals.map(approvalSelection)
    savedInputSignature.value = inputSignature(draft.input)
    unverifiedSave.value = null
    savedRelatedSignature.value = relatedSignature(selectedRelatedApprovals.value)
    const scope = sessionScope()
    void nextTick(() => {
      if (isCurrentDraft(scope, draft.id)) {
        editableInputBaseline.value = inputSignature(currentFormInput.value)
      }
    })
  }

  function clearInput(): void {
    companyValue.value = ''
    budgetCodeValue.value = ''
    selectedRelatedApprovals.value = []
    savedInputSignature.value = ''
    unverifiedSave.value = null
    savedRelatedSignature.value = ''
    editableInputBaseline.value = ''
  }

  return {
    companyValue, budgetCodeValue, generalApprovalIds, queuedGeneralApprovalIds, selectedRelatedApprovals, currentFormInput,
    inputDirty, relatedDirty, formDirty, hasUnsavedUserChanges, acceptAuthoritativeRelatedApprovals,
    hasSavedInput, matchesSavedInput, matchesSavedApprovals, applyInput, clearInput, beginSave,
    acknowledgeSave,
  }
}

export type ReimbursementFormInput = ReturnType<typeof useReimbursementFormInput>
