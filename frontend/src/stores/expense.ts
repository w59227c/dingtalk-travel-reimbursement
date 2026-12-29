import { expenseProofFields } from '@/utils/materialKinds'
import axios from 'axios'
import { defineStore } from 'pinia'
import { computed, reactive, ref, shallowRef } from 'vue'

import { calculateTotals, getExpenseCategories } from '@/api/expenses'
import { apiErrorCode, withApiErrorRequestId } from '@/api/errors'
import type {
  ExpenseCategoryMetadata,
  ExpenseItem,
  ExpenseTotals,
  ExcludedPeriodInput,
  SubsidyResult,
  TripInput,
  TripType,
} from '@/types/expenses'
import type { ReceiptUploadLimits } from '@/types/auth'
import type { AttendanceCalendar } from '@/types/attendance'
import type {
  ReimbursementDraft,
  ReimbursementDraftExpenseItemInput,
  ReimbursementDraftFile,
} from '@/types/reimbursements'
import { receiptOcrResult } from '@/types/reimbursements'
import { evidenceRailType, isCourierExpense, isRailExpense, linkedExpenseProofs } from '@/utils/expenseProofs'
import { itineraryConfirmationWarnings, matchItineraries } from '@/utils/itineraryMatching'
import { MAX_REIMBURSEMENT_CENTS, centsToMoney, moneyToCents } from '@/utils/money'
import { DEFAULT_RECEIPT_LIMITS } from '@/utils/receiptFiles'
import { inputSignature } from '@/utils/reimbursementInput'
import { TRIP_PERIOD_TIME, tripPeriodFromTime } from '@/utils/tripPeriod'
import { carrySubsidyAdjustments, groupOverlappingSubsidyTrips, subsidyGroupSignature, type SubsidyTripGroup } from '@/utils/subsidyTripGroups'
import { adjustmentPayload, adjustmentValidationError } from '@/utils/subsidyAdjustments'
import { attendanceInputError, missingAttendanceYears, syncCityAttendance } from '@/utils/attendanceDates'
import { subsidyWindow } from '@/utils/subsidyWindow'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'

const CALENDAR_DATE_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/

function newItemId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `manual-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function isCalendarDate(value: string | null): value is string {
  if (!value || !CALENDAR_DATE_PATTERN.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const parsed = new Date(Date.UTC(year!, month! - 1, day!))
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month! - 1
    && parsed.getUTCDate() === day
}

function calendarDays(startDate: string, endDate: string): number | null {
  if (!isCalendarDate(startDate) || !isCalendarDate(endDate)) return null
  const start = Date.parse(`${startDate}T00:00:00Z`)
  const end = Date.parse(`${endDate}T00:00:00Z`)
  const days = Math.floor((end - start) / 86_400_000) + 1
  return days > 0 ? days : null
}

function normalizedTransportType(
  transportType: ExpenseItem['transportType'],
  requiresItinerary: boolean | undefined,
): ExpenseItem['transportType'] {
  return transportType ?? (requiresItinerary ? 'ride_hailing' : undefined)
}

function employeeEditableRecognitionSignature(item: ExpenseItem): string {
  return JSON.stringify({
    category: item.category,
    subjectValue: item.subjectValue,
    welfareType: item.welfareType,
    date: item.date ?? '',
    displayDate: item.displayDate,
    description: item.description,
    amount: item.amount,
    transportType: item.transportType,
    requiresItinerary: item.transportType === 'ride_hailing',
    railType: item.railType ?? 'unknown',
    originalCurrency: item.originalCurrency ?? '',
    originalAmount: item.originalAmount ?? '',
    originalDetailsEdited: item.originalDetailsEdited ?? false,
    cnyAmountConfirmed: item.cnyAmountConfirmed ?? false,
    requiresCnyConfirmation: item.requiresCnyConfirmation ?? false,
    dateEdited: item.dateEdited ?? false,
    descriptionEdited: item.descriptionEdited ?? false,
  })
}

function legacyOriginalDetailsEdited(
  persisted: ReimbursementDraftExpenseItemInput,
  candidate: ExpenseItem | undefined,
): boolean {
  if (persisted.originalDetailsEdited !== undefined) return persisted.originalDetailsEdited
  if (!candidate || (persisted.originalCurrency === undefined && persisted.originalAmount === undefined)) {
    return false
  }
  return (persisted.originalCurrency ?? '') !== (candidate.originalCurrency ?? '')
    || (persisted.originalAmount ?? '') !== (candidate.originalAmount ?? '')
}

function emptyTrip(tripType: TripType = 'business') {
  return {
    relatedApprovalId: undefined as string | undefined,
    tripType,
    startDate: '',
    startTime: '09:00',
    endDate: '',
    endTime: '18:00',
    policyConfirmed: false,
    attendanceDates: undefined as string[] | undefined,
    confirmedEffectiveDays: '',
    noSubsidyException: false,
    excludedPeriods: [] as ExcludedPeriodInput[],
  }
}

const TOTAL_LIMIT_ERROR = '报销金额合计不能超过 999999999999.99 元'

export const useExpenseStore = defineStore('expense', () => {
  const drafts = useReimbursementDraftStore()
  const generalMode = computed(() => (drafts.currentDraft?.status === 'LOCKED'
    ? drafts.currentDraft.kind : drafts.reimbursementKind) === 'general')
  const generalSubjects = computed(() => drafts.reimbursementOptions?.subjectOptions ?? [])
  const attendanceCalendar = ref<AttendanceCalendar>()
  const manualProjectText = ref('')
  const trip = reactive(emptyTrip())
  const subsidyTrips = ref<TripInput[]>([])
  const pendingAdjustmentKeys = ref<string[]>([])
  const pendingAdjustmentGroups = computed(() => pendingAdjustmentKeys.value.length
    ? groupOverlappingSubsidyTrips(subsidyTrips.value).filter(group => pendingAdjustmentKeys.value.includes(group.key))
    : [])
  const legacySubsidyReviewRequired = ref(false)
  const items = ref<ExpenseItem[]>([])
  const dismissedOcrFileIds = ref<string[]>([])
  const includeSubsidy = ref(false)
  const receiptUploadLimits = ref<ReceiptUploadLimits>({ ...DEFAULT_RECEIPT_LIMITS })
  const ocrUnavailable = ref(false)
  const categories = ref<ExpenseCategoryMetadata[]>([])
  const categoriesLoading = ref(false)
  const categoryLoadError = ref('')
  const totals = ref<ExpenseTotals | null>(null)
  const subsidyPreviews = shallowRef(new Map<string, { signature: string; result: SubsidyResult }>())
  const subsidyPreviewFailures = shallowRef(new Set<string>())
  const calculating = ref(false)
  const calculationError = ref('')
  let calculationVersion = 0
  let hydratedDraftId: string | null = null
  const calculatedSignature = ref('')
  const exceededTotal = ref<{ signature: string; message: string } | null>(null)

  const projectCalendarDays = computed(() =>
    ['short_term_project', 'long_term_project'].includes(trip.tripType)
      ? calendarDays(trip.startDate, trip.endDate) : null,
  )
  const projectPolicyType = computed(() => {
    return ['short_term_project', 'long_term_project'].includes(trip.tripType)
      ? trip.tripType : null
  })
  const maxExpenseItems = ref(200)
  const snapshotLocked = ref(false)
  const missingCalendarYears = computed(() => {
    if (snapshotLocked.value || !includeSubsidy.value || trip.tripType !== 'same_city_project') return []
    const groups = groupOverlappingSubsidyTrips(subsidyTrips.value.length ? subsidyTrips.value : [trip])
    return [...new Set(groups.flatMap((group) => {
      const window = subsidyWindow(group)
      return missingAttendanceYears(window.startDate, window.endDate, attendanceCalendar.value)
    }))].sort((a, b) => a - b)
  })
  const excludedPeriodInputError = computed(() => {
    if (!includeSubsidy.value) return ''
    if (legacySubsidyReviewRequired.value) return '请先核对旧稿补助，按当前审批重新填写'
    if (pendingAdjustmentGroups.value.length) return '审批变更后，请先核对原补助调整'
    const groups = groupOverlappingSubsidyTrips(subsidyTrips.value.length ? subsidyTrips.value : [trip])
    for (const [groupIndex, group] of groups.entries()) {
      const error = subsidyGroupInputError(group)
      if (error) return error.includes('重叠') ? `补助 ${groupIndex + 1} 的${error}` : error
    }
    return ''
  })
  const policyInputError = computed(() => {
    if (!includeSubsidy.value) return ''
    if (['project', 'internal', 'overseas'].includes(trip.tripType)) {
      return '请重新确认出差审批中的完整长短期类别'
    }
    if (excludedPeriodInputError.value) return excludedPeriodInputError.value
    if (!subsidyTrips.value.length) {
      if (!trip.startDate || !trip.endDate) return '请完整填写出发和返回日期、时段'
      return ''
    }
    return ''
  })
  const manualCategories = computed(() => categories.value.filter((item) => item.manualSelectable))
  const sortedItems = computed(() =>
    items.value
      .map((item, index) => ({ item, index }))
      .sort((left, right) => {
        const leftDate = isCalendarDate(left.item.date ?? null) ? left.item.date! : null
        const rightDate = isCalendarDate(right.item.date ?? null) ? right.item.date! : null
        if (leftDate && rightDate) {
          const dateOrder = leftDate.localeCompare(rightDate)
          return dateOrder || left.index - right.index
        }
        if (leftDate) return -1
        if (rightDate) return 1
        return left.index - right.index
      })
      .map(({ item }) => item),
  )
  const localExpenseCents = computed(() => {
    let sum = 0
    for (const item of items.value) {
      sum += moneyToCents(item.amount) ?? 0
      if (sum > MAX_REIMBURSEMENT_CENTS) return null
    }
    return sum
  })
  const localReceiptCount = computed(() =>
    items.value.reduce((sum, item) => sum + (item.sourceFileId ? 1 : item.receiptCount), 0),
  )
  const displayExpenseTotal = computed(
    () => calculationsCurrent.value ? totals.value!.expenseTotal
      : localExpenseCents.value === null ? null : centsToMoney(localExpenseCents.value),
  )
  const displaySubsidyTotal = computed(() => {
    if (!includeSubsidy.value) return '0.00'
    return totals.value?.subsidyTotal ?? '0.00'
  })
  const displayReceiptCount = computed(() => calculationsCurrent.value ? totals.value!.receiptCount : localReceiptCount.value)
  const calculationLimitError = computed(() => {
    if (snapshotLocked.value) return ''
    const exceeded = exceededTotal.value
    if (!exceeded) return ''
    const payload = subsidyTrips.value.length ? tripPayloads() : tripPayload()
    return exceeded.signature === calculationSignature(payload) ? exceeded.message : ''
  })
  const expenseLimitError = computed(() => snapshotLocked.value ? ''
    : localExpenseCents.value === null ? TOTAL_LIMIT_ERROR : calculationLimitError.value)
  const displayTotal = computed(() => {
    if (calculationsCurrent.value) return totals.value!.totalAmount
    if (localExpenseCents.value === null || expenseLimitError.value) return null
    const subsidyCents = moneyToCents(displaySubsidyTotal.value) ?? 0
    const sum = localExpenseCents.value + subsidyCents
    return sum > MAX_REIMBURSEMENT_CENTS ? null : centsToMoney(sum)
  })
  const itemInputError = computed(() => {
    const unavailable = items.value.find(generalSubjectUnavailable)
    if (unavailable) return `“${unavailable.description || '本笔费用'}”的费用科目已停用，请重新选择`
    if (generalMode.value && items.value.some(item => !item.subjectValue)) {
      return '请逐项选择费用科目'
    }
    if (generalMode.value && !snapshotLocked.value) {
      const changed = items.value.find(item => generalSubjects.value.some(
        option => option.value === item.subjectValue && option.categoryId !== item.category,
      ))
      if (changed) return `“${changed.description || '本笔费用'}”的科目类别已更新，请编辑核对`
    }
    if (items.value.some((item) => !item.date || !CALENDAR_DATE_PATTERN.test(item.date))) {
      return '请补全每条费用明细的发生日期'
    }
    if (items.value.some((item) => moneyToCents(item.amount) === null)) {
      return '请补全每条费用明细的金额，最多两位小数'
    }
    if (items.value.some((item) => !item.displayDate.trim() || !item.description.trim())) {
      return '请补全每条费用明细的日期说明和用途说明'
    }
    return ''
  })
  const itemReadinessError = computed(() => itemInputError.value || expenseLimitError.value)
  function generalSubjectUnavailable(item: Pick<ExpenseItem, 'subjectValue'>): boolean {
    return generalMode.value && !snapshotLocked.value && Boolean(drafts.reimbursementOptions)
      && Boolean(item.subjectValue) && !generalSubjects.value.some(option => option.value === item.subjectValue)
  }

  function invalidateCalculations(): void {
    totals.value = null
    // Approval sync can normalize editing defaults without changing the calculation input.
    if (!calculationLimitError.value) exceededTotal.value = null
    calculatedSignature.value = ''
  }

  function subsidyGroupInputError(group: SubsidyTripGroup): string {
    return (trip.tripType === 'same_city_project' && attendanceInputError(group, attendanceCalendar.value))
      || adjustmentValidationError(group)
  }

  function replaceSubsidyPreviews(calculation: ExpenseTotals | null, partialGroups?: SubsidyTripGroup[]): void {
    const previews = new Map(partialGroups ? subsidyPreviews.value : undefined)
    const groups = partialGroups ?? groupOverlappingSubsidyTrips(subsidyTrips.value)
    const results = calculation?.subsidies ?? (calculation?.subsidy ? [calculation.subsidy] : [])
    for (const group of groups) {
      const result = results.find(row => row.relatedApprovalId
        && group.trips.some(trip => trip.relatedApprovalId === row.relatedApprovalId))
        ?? (groups.length === 1 && !results[0]?.relatedApprovalId ? results[0] : undefined)
      if (result) previews.set(group.key, { signature: subsidyGroupSignature(group), result })
    }
    subsidyPreviews.value = previews
  }

  function calculationSignature(payload: TripInput | readonly TripInput[] | null): string {
    return JSON.stringify({
      trips: Array.isArray(payload) ? payload : payload ? [payload] : [],
      items: items.value.map((item) => ({
        category: item.category,
        date: item.date,
        displayDate: item.displayDate,
        description: item.description,
        amount: item.amount,
        receiptCount: item.receiptCount,
      })),
    })
  }

  function tripPayload(): TripInput | null {
    const values = tripPayloads()
    return values.length === 1 ? values[0]! : null
  }

  function tripPayloads(): TripInput[] {
    if (!includeSubsidy.value) return []
    if (['project', 'internal', 'overseas'].includes(trip.tripType)) return []
    if (excludedPeriodInputError.value) return []
    return subsidyTrips.value.length ? subsidyTrips.value.flatMap(approvalTripPayload) : subsidyPayload(trip)
  }

  function approvalTripPayload(item: TripInput): TripInput[] {
    return item.relatedApprovalId ? subsidyPayload(item, item.relatedApprovalId) : []
  }

  function subsidyPayload(item: TripInput, relatedApprovalId?: string): TripInput[] {
    const startPeriod = tripPeriodFromTime(item.startTime)
    const endPeriod = tripPeriodFromTime(item.endTime)
    if (!item.startDate || !item.endDate || !startPeriod || !endPeriod) return []
    // Normalize both ends so exact source times cannot conflict within the same half-day.
    const payload: TripInput = {
      ...(relatedApprovalId ? { relatedApprovalId } : {}),
      tripType: trip.tripType,
      startDate: item.startDate,
      startTime: TRIP_PERIOD_TIME[startPeriod],
      endDate: item.endDate,
      endTime: TRIP_PERIOD_TIME[endPeriod],
      ...(item.excludedPeriods?.length ? { excludedPeriods: item.excludedPeriods.map(adjustmentPayload) } : {}),
    }
    if (trip.tripType === 'same_city_project') {
      if (!item.attendanceDates) return []
      payload.policyConfirmed = Boolean(item.policyConfirmed)
      payload.attendanceDates = [...item.attendanceDates].sort()
      payload.startTime = '09:00'
      payload.endTime = '18:00'
    }
    return [payload]
  }

  type SubsidyApproval = { processInstanceId: string; startDate: string; endDate: string }

  function restartLegacySubsidy(approvals: readonly SubsidyApproval[], type: TripType): void {
    if (snapshotLocked.value || !legacySubsidyReviewRequired.value || !approvals.length) return
    legacySubsidyReviewRequired.value = false
    Object.assign(trip, {
      relatedApprovalId: undefined, startTime: '09:00', endTime: '18:00',
      attendanceDates: undefined, excludedPeriods: [],
    })
    setTripType(type)
    syncSubsidyApprovals(approvals, false)
  }

  function syncSubsidyApprovals(approvals: readonly SubsidyApproval[], defaultNewAttendance = true): void {
    if (legacySubsidyReviewRequired.value) return
    const previous = new Map(subsidyTrips.value.map((item) => [item.relatedApprovalId, item]))
    const ordered = [...approvals].sort((left, right) =>
      left.startDate.localeCompare(right.startDate)
      || left.endDate.localeCompare(right.endDate)
      || left.processInstanceId.localeCompare(right.processInstanceId))
    const nextTrips = ordered.map((approval) => {
      const current = previous.get(approval.processInstanceId)
      return {
        relatedApprovalId: approval.processInstanceId,
        tripType: trip.tripType,
        startDate: approval.startDate,
        startTime: current?.startDate === approval.startDate ? current.startTime : '09:00',
        endDate: approval.endDate,
        endTime: current?.endDate === approval.endDate ? current.endTime : '18:00',
        policyConfirmed: current?.policyConfirmed ?? false,
        ...(current?.attendanceDates !== undefined ? { attendanceDates: [...current.attendanceDates] } : {}),
        ...(current?.pendingAttendanceDates?.length ? { pendingAttendanceDates: [...current.pendingAttendanceDates] } : {}),
        ...(current?.excludedPeriods?.length
          ? { excludedPeriods: current.excludedPeriods.map((item) => ({ ...item })) } : {}),
      }
    })
    pendingAdjustmentKeys.value = carrySubsidyAdjustments(subsidyTrips.value, nextTrips)
    if (pendingAdjustmentKeys.value.length) {
      // Retain every original editing row. Reopening the draft derives the
      // same review from these rows and the current verified approvals.
      invalidateCalculations()
      return
    }
    if (defaultNewAttendance && trip.tripType === 'same_city_project') {
      syncCityAttendance(subsidyTrips.value, nextTrips, attendanceCalendar.value)
    }
    const changed = JSON.stringify(nextTrips) !== JSON.stringify(subsidyTrips.value)
    if (changed) subsidyTrips.value = nextTrips
    if (!nextTrips.length) {
      if (!changed) return
      // A summary left after removing all approval rows would read back as a legacy single trip.
      Object.assign(trip, emptyTrip(trip.tripType))
      invalidateCalculations()
      return
    }
    const first = nextTrips[0]
    const last = nextTrips.at(-1)
    trip.startDate = first?.startDate ?? ''
    trip.startTime = first?.startTime ?? '09:00'
    trip.endDate = last?.endDate ?? ''
    trip.endTime = last?.endTime ?? '18:00'
    if (!changed) return
    invalidateCalculations()
  }

  function resetPendingAdjustments(approvals: readonly SubsidyApproval[]): void {
    if (snapshotLocked.value || !approvals.length) return
    for (const group of pendingAdjustmentGroups.value) {
      for (const row of group.trips) {
        row.startTime = '09:00'
        row.endTime = '18:00'
        delete row.excludedPeriods
      }
    }
    syncSubsidyApprovals(approvals)
  }

  async function loadCategories(force = false): Promise<boolean> {
    if (categoriesLoading.value) return categories.value.length > 0
    if (categories.value.length && !force) return true
    categoriesLoading.value = true
    categoryLoadError.value = ''
    try {
      const loaded = await getExpenseCategories()
      if (!loaded.some((item) => item.manualSelectable)) {
        throw new Error('no manually selectable expense category')
      }
      categories.value = loaded
      return true
    } catch (error) {
      categories.value = []
      categoryLoadError.value = withApiErrorRequestId('费用类别加载失败，请重试后再添加费用明细', error)
      return false
    } finally {
      categoriesLoading.value = false
    }
  }

  function upsertManualItem(input: Omit<ExpenseItem, 'id' | 'source'> & { id?: string }): string {
    const validCategory = generalMode.value
      ? generalSubjects.value.some(option => option.value === input.subjectValue && option.categoryId === input.category)
      : manualCategories.value.some(category => category.id === input.category)
    if (!validCategory) {
      throw new Error('费用类别不可用，请重新加载类别后选择')
    }
    if (items.value.length >= maxExpenseItems.value && !input.id) {
      throw new Error(`当前最多添加 ${maxExpenseItems.value} 条票据费用明细`)
    }
    const amountCents = moneyToCents(input.amount)
    if (amountCents === null) throw new Error('金额必须为非负数，且最多两位小数')
    if (!Number.isInteger(input.receiptCount) || input.receiptCount < 1) {
      throw new Error('票据张数至少为 1')
    }
    const id = input.id ?? newItemId()
    const existing = items.value.find((item) => item.id === id)
    const source = existing?.source === 'ocr' ? 'ocr' : 'manual'
    const transportType = normalizedTransportType(input.transportType, input.requiresItinerary)
    const item: ExpenseItem = {
      ...input,
      receiptCount: existing?.source === 'ocr' || existing?.sourceFileId ? 1 : input.receiptCount,
      id,
      source,
      sourceFileId: existing?.sourceFileId,
      transportType,
      requiresItinerary: transportType === 'ride_hailing',
      itineraryAutoMatchDisabled: input.itineraryAutoMatchDisabled ?? existing?.itineraryAutoMatchDisabled ?? false,
      amount: centsToMoney(amountCents),
      displayDate: input.displayDate.trim(),
      description: input.description.trim(),
      dateEdited: existing?.dateEdited || Boolean(existing?.sourceFileId
        && (existing.date ?? '') !== (input.date ?? '')),
      descriptionEdited: existing?.descriptionEdited || Boolean(existing?.sourceFileId
        && existing.description !== input.description.trim()),
      confidence: existing?.confidence,
      warnings: input.warnings,
    }
    if (!item.displayDate || !item.description) throw new Error('日期和说明不能为空')
    const index = items.value.findIndex((existing) => existing.id === id)
    if (index >= 0) items.value[index] = item
    else items.value.push(item)
    invalidateCalculations()
    return id
  }

  function changeItemCategory(id: string, value: string): boolean {
    const item = items.value.find(item => item.id === id)
    if (!item || snapshotLocked.value) return false
    const category = generalMode.value
      ? generalSubjects.value.find(option => option.value === value)?.categoryId
      : manualCategories.value.find(option => option.id === value)?.id
    if (!category) throw new Error('费用类别不可用，请重新加载后选择')
    if (item.category === category && (!generalMode.value || item.subjectValue === value)) return false

    // A category correction must also work on unfinished OCR rows. Keep all
    // other entered fields intact rather than validating the whole editor.
    item.category = category
    item.subjectValue = generalMode.value ? value : undefined
    item.welfareType = !generalMode.value && category === 'employee_welfare'
      ? item.welfareType ?? 'other' : undefined
    if (!isCourierExpense(item)) item.waybillFileIds = []
    item.transportType = category === 'local_transport'
      ? normalizedTransportType(item.transportType, item.requiresItinerary) ?? 'other' : 'other'
    item.requiresItinerary = item.transportType === 'ride_hailing'
    if (category !== 'local_transport') item.itineraryFileIds = []
    const rail = isRailExpense(item, generalMode.value)
    item.railType = evidenceRailType(rail ? 'rail_fare' : category, item.railType,
      receiptOcrResult(drafts.files.find(file => file.id === item.sourceFileId)))
    invalidateCalculations()
    return true
  }

  function draftOcrExpenseItem(file: ReimbursementDraftFile): ExpenseItem | null {
    const candidate = receiptOcrResult(file)
    if (
      file.role !== 'EXPENSE_SOURCE'
      || file.status !== 'ACTIVE'
      || !['COMPLETE', 'FAILED'].includes(file.ocrStatus)
      || !candidate
      || candidate.fileId !== file.id
    ) return null

    const detectedCategory = typeof candidate.categoryId === 'string'
      ? candidate.categoryId.trim()
      : ''
    if (!detectedCategory) return null
    const categoryId = generalMode.value ? 'other' : detectedCategory
    const confidenceNumber = Number(candidate.confidence)
    const confidence = Number.isFinite(confidenceNumber)
      ? Math.min(1, Math.max(0, confidenceNumber)).toFixed(2)
      : '0.00'
    const warnings = new Set(
      (Array.isArray(candidate.warnings) ? candidate.warnings : [])
        .filter((warning): warning is string => typeof warning === 'string' && Boolean(warning.trim())),
    )
    const validDate = isCalendarDate(candidate.date) ? candidate.date : undefined
    if (!validDate) warnings.add('MISSING_DATE')
    warnings.delete('FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT')
    warnings.delete('FOREIGN_CURRENCY_REQUIRES_CONFIRMATION')
    const amountCents = candidate.amount === null ? null : moneyToCents(candidate.amount)
    if (amountCents === null) warnings.add('MISSING_AMOUNT')
    const description = candidate.description?.trim()
      || (candidate.status === 'failed' || generalMode.value ? file.name : candidate.categoryName.trim())
    // A category label is the accepted fallback when OCR cannot recover a more
    // specific description. Keep it visible and do not require a redundant edit.
    if (!candidate.description?.trim()) warnings.delete('MISSING_DESCRIPTION')
    if (warnings.size || candidate.status === 'failed') warnings.add('MANUAL_REVIEW_REQUIRED')
    const transportType = normalizedTransportType(candidate.transportType, candidate.requiresItinerary)
    return {
      id: `ocr-${file.id}`,
      sourceFileId: file.id,
      transportType,
      requiresItinerary: transportType === 'ride_hailing',
      itineraryFileIds: [],
      itineraryAutoMatchDisabled: false,
      paymentProofFileIds: [],
      hotelBillFileIds: [],
      receiptAttachmentFileIds: [],
      railType: evidenceRailType(categoryId, undefined, candidate),
      originalCurrency: candidate.originalCurrency ?? undefined,
      originalAmount: candidate.originalAmount ?? undefined,
      originalDetailsEdited: false,
      cnyAmountConfirmed: false,
      // Keep the old input shape stable on readback. These flags do not gate a new claim.
      requiresCnyConfirmation: candidate.type === 'foreign_receipt'
        || Boolean(candidate.originalCurrency && candidate.originalCurrency !== 'CNY')
        || candidate.warnings.includes('FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT'),
      category: categoryId,
      welfareType: !generalMode.value && categoryId === 'employee_welfare'
        ? candidate.welfareType ?? (warnings.has('WELFARE_TYPE_NEEDS_CONFIRMATION') ? 'express' : undefined)
        : undefined,
      date: validDate,
      displayDate: validDate ?? '',
      description,
      amount: amountCents === null ? '' : centsToMoney(amountCents),
      receiptCount: 1,
      source: 'ocr',
      confidence,
      warnings: [...warnings],
    }
  }

  function upsertDraftOcrItem(file: ReimbursementDraftFile): boolean {
    const item = draftOcrExpenseItem(file)
    if (!item) return false
    const index = items.value.findIndex((existing) => existing.id === item.id)
    if (index < 0 && items.value.length >= maxExpenseItems.value) return false
    if (index >= 0) {
      item.itineraryFileIds = items.value[index]?.itineraryFileIds ?? []
      item.itineraryAutoMatchDisabled = items.value[index]?.itineraryAutoMatchDisabled ?? false
      item.paymentProofFileIds = items.value[index]?.paymentProofFileIds ?? []
      item.hotelBillFileIds = items.value[index]?.hotelBillFileIds ?? []
      item.receiptAttachmentFileIds = items.value[index]?.receiptAttachmentFileIds ?? []
      item.waybillFileIds = items.value[index]?.waybillFileIds ?? []
      item.railType = evidenceRailType(item.category, items.value[index]?.railType, receiptOcrResult(file))
      items.value[index] = item
    }
    else items.value.push(item)
    dismissedOcrFileIds.value = dismissedOcrFileIds.value.filter((id) => id !== file.id)
    if (file.ocrResult?.error?.code === 'OCR_DISABLED') ocrUnavailable.value = true
    invalidateCalculations()
    return true
  }

  function hasEmployeeEditsForOcrFile(file: ReimbursementDraftFile): boolean {
    const recognized = draftOcrExpenseItem(file)
    const existing = items.value.find((item) => item.sourceFileId === file.id)
    if (!existing) return false
    // Without an earlier usable candidate there is no safe baseline for
    // deciding that an existing row is still machine-generated.
    if (!recognized) return true
    return employeeEditableRecognitionSignature(existing)
      !== employeeEditableRecognitionSignature(recognized)
  }

  function hydrateFromDraft(
    draft: ReimbursementDraft,
    draftFiles: readonly ReimbursementDraftFile[],
  ): void {
    // A same-record readback may update department/accounting data while local
    // failed uploads still target these rows. Retain identities only when the
    // entire ordered business content is unchanged under the save contract.
    const previousItemIds = hydratedDraftId === draft.id
      && inputSignature({ ...draft.input, items: buildDraftExpenseItems() }) === inputSignature(draft.input)
      ? items.value.map(item => item.id) : []
    hydratedDraftId = draft.id
    pendingAdjustmentKeys.value = []
    snapshotLocked.value = draft.status === 'LOCKED'
    ocrUnavailable.value = false

    const project = draft.input.project
    manualProjectText.value = project?.mode === 'manual' ? project.text : ''

    let persistedTrips = draft.input.editingState?.trips?.length
      ? draft.input.editingState.trips
      : (draft.input.trips?.length ? draft.input.trips : [])
    const persistedTrip = draft.input.editingState?.trip ?? draft.input.trip ?? persistedTrips[0]
    includeSubsidy.value = draft.input.editingState?.includeSubsidy
      ?? Boolean(draft.input.trip || draft.input.trips?.length)
    Object.assign(trip, {
      tripType: persistedTrip?.tripType ?? 'business',
      startDate: persistedTrip?.startDate ?? '',
      startTime: persistedTrip?.startTime ?? '09:00',
      endDate: persistedTrip?.endDate ?? '',
      endTime: persistedTrip?.endTime ?? '18:00',
      policyConfirmed: persistedTrip?.policyConfirmed ?? false,
      attendanceDates: persistedTrip?.attendanceDates !== undefined ? [...persistedTrip.attendanceDates] : undefined,
      confirmedEffectiveDays: persistedTrip?.confirmedEffectiveDays ?? '',
      noSubsidyException: persistedTrip?.noSubsidyException ?? false,
      excludedPeriods: (persistedTrip?.excludedPeriods ?? []).map((item) => ({ ...item })),
    })
    // Seed a matching saved approval before sync can treat it as a new selection.
    // In particular, no attendance, unconfirmed attendance and default workdays differ.
    const approval = draft.relatedApprovals?.length === 1 ? draft.relatedApprovals[0] : undefined
    const single = !snapshotLocked.value && !persistedTrips.length
    const matches = (item: TripInput) => approval
      && (!item.relatedApprovalId || item.relatedApprovalId === approval.processInstanceId)
      && item.startDate === approval.startDate && item.endDate === approval.endDate
    const hasOldInput = draft.input.trip || persistedTrip?.startDate || persistedTrip?.endDate
      || persistedTrip?.attendanceDates !== undefined || persistedTrip?.excludedPeriods?.length
    // Older saves could detach a single trip without recording its source.
    const pendingReview = draft.input.editingState?.legacySubsidyReviewRequired
      || (approval && draft.input.editingState?.includeSubsidy === false
        && !draft.input.trip && !persistedTrip?.relatedApprovalId && hasOldInput)
    if (single && !pendingReview && persistedTrip && approval && matches(persistedTrip)
      && (!draft.input.trip || matches(draft.input.trip))) {
      persistedTrips = [{ ...persistedTrip, relatedApprovalId: approval.processInstanceId }]
    }
    // An empty approval list can also be the result of clearing a legacy draft.
    // Re-linking a matching date range must not silently confirm the old input.
    legacySubsidyReviewRequired.value = Boolean(single && !persistedTrips.length && (pendingReview
      || persistedTrip?.relatedApprovalId || draft.input.trip?.relatedApprovalId
      || (hasOldInput && (draft.relatedApprovals?.length || persistedTrip?.tripType === 'same_city_project'))))
    // Keep the original link even if the old editing copy omitted it. Otherwise
    // the next read can silently assign these dates to a different approval.
    trip.relatedApprovalId = legacySubsidyReviewRequired.value
      ? persistedTrip?.relatedApprovalId ?? draft.input.trip?.relatedApprovalId ?? undefined : undefined
    subsidyTrips.value = persistedTrips.map((item) => ({
      ...item,
      ...(item.attendanceDates !== undefined ? { attendanceDates: [...item.attendanceDates] } : {}),
      ...(item.pendingAttendanceDates?.length ? { pendingAttendanceDates: [...item.pendingAttendanceDates] } : {}),
      ...(item.excludedPeriods?.length
        ? { excludedPeriods: item.excludedPeriods.map((excluded) => ({ ...excluded })) } : {}),
    }))

    const candidates = draftFiles
      .map((file) => ({ file, item: draftOcrExpenseItem(file) }))
      .filter((entry): entry is { file: ReimbursementDraftFile; item: ExpenseItem } =>
        entry.item !== null,
      )
      .sort((left, right) => left.file.sortOrder - right.file.sortOrder)
    const candidateByFileId = new Map(candidates.map((entry) => [entry.file.id, entry]))
    const dismissed = new Set(
      (Array.isArray(draft.input.dismissedOcrFileIds)
        ? draft.input.dismissedOcrFileIds
        : [])
        .filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
        .map((id) => id.trim()),
    )
    const linkedFileIds = new Set<string>()
    const persistedItems = Array.isArray(draft.input.items) ? draft.input.items : []
    items.value = persistedItems.map((persisted, index) => {
      const amountCents = moneyToCents(persisted.amount ?? '')
      const validDate = isCalendarDate(persisted.date) ? persisted.date : undefined
      const sourceFileId = typeof persisted.sourceFileId === 'string'
        ? persisted.sourceFileId.trim()
        : ''
      if (sourceFileId) linkedFileIds.add(sourceFileId)
      const candidate = sourceFileId ? candidateByFileId.get(sourceFileId)?.item : undefined
      const persistedDescription = typeof persisted.description === 'string'
        ? persisted.description.trim()
        : ''
      const transportType = normalizedTransportType(
        persisted.transportType ?? candidate?.transportType,
        persisted.requiresItinerary ?? candidate?.requiresItinerary,
      )
      const originalDetailsEdited = legacyOriginalDetailsEdited(persisted, candidate)
      return {
        id: previousItemIds[index] ?? (sourceFileId ? `ocr-${sourceFileId}` : `draft-${draft.id}-item-${index}`),
        ...(sourceFileId ? { sourceFileId } : {}),
        transportType,
        itineraryFileIds: [...(persisted.itineraryFileIds ?? [])],
        itineraryAutoMatchDisabled: persisted.itineraryAutoMatchDisabled ?? false,
        paymentProofFileIds: [...(persisted.paymentProofFileIds ?? [])],
        hotelBillFileIds: [...(persisted.hotelBillFileIds ?? [])],
        receiptAttachmentFileIds: [...(persisted.receiptAttachmentFileIds ?? [])],
        waybillFileIds: [...(persisted.waybillFileIds ?? [])],
        subjectValue: persisted.subjectValue,
        welfareType: persisted.welfareType ?? (draft.status !== 'LOCKED' && persisted.category === 'employee_welfare'
          && candidate?.warnings?.includes('WELFARE_TYPE_NEEDS_CONFIRMATION') ? candidate.welfareType : undefined),
        railType: evidenceRailType(persisted.subjectValue && transportType === 'rail' ? 'rail_fare' : persisted.category, persisted.railType, receiptOcrResult(
          draftFiles.find((file) => file.id === sourceFileId),
        )),
        requiresItinerary: transportType === 'ride_hailing',
        originalCurrency: originalDetailsEdited
          ? persisted.originalCurrency
          : persisted.originalCurrency ?? candidate?.originalCurrency,
        originalAmount: originalDetailsEdited
          ? persisted.originalAmount
          : persisted.originalAmount ?? candidate?.originalAmount,
        originalDetailsEdited,
        cnyAmountConfirmed: persisted.cnyAmountConfirmed ?? false,
        requiresCnyConfirmation: persisted.requiresCnyConfirmation ?? candidate?.requiresCnyConfirmation ?? false,
        category: typeof persisted.category === 'string' ? persisted.category : '',
        date: validDate,
        displayDate: typeof persisted.displayDate === 'string'
          ? persisted.displayDate.trim()
          : '',
        description: persistedDescription || candidate?.description || '',
        dateEdited: persisted.dateEdited ?? false,
        descriptionEdited: persisted.descriptionEdited ?? false,
        amount: amountCents === null ? '' : centsToMoney(amountCents),
        receiptCount: !(sourceFileId && ['DRAFT', 'REVIEW_READY'].includes(draft.status))
          && Number.isSafeInteger(persisted.receiptCount)
          && persisted.receiptCount > 0
          ? persisted.receiptCount
          : 1,
        source: sourceFileId ? 'ocr' : 'manual',
        confidence: candidate?.confidence,
        warnings: candidate?.warnings ?? [],
      }
    })
    dismissedOcrFileIds.value = [...dismissed]
    const available = Math.max(0, maxExpenseItems.value - persistedItems.length)
    const recovered = candidates
      .filter(({ file }) => !linkedFileIds.has(file.id) && !dismissed.has(file.id))
      .slice(0, available)
      .map(({ item }) => item)
    items.value.push(...recovered)
    for (const item of items.value) item.warnings = itineraryConfirmationWarnings(item, draftFiles)
    ocrUnavailable.value = draftFiles.some(
      (file) => file.ocrResult?.error?.code === 'OCR_DISABLED',
    )
    totals.value = recovered.length || draft.totals.totalExceeded
      ? null
      : {
          ...draft.totals,
          subsidy: draft.totals.subsidy ? { ...draft.totals.subsidy } : null,
          subsidies: (draft.totals.subsidies ?? (draft.totals.subsidy ? [draft.totals.subsidy] : []))
            .map((item) => ({ ...item })),
        }
    calculationError.value = ''
    calculating.value = false
    calculationVersion += 1
    const signature = calculationSignature(subsidyTrips.value.length ? tripPayloads() : tripPayload())
    calculatedSignature.value = totals.value ? signature : ''
    replaceSubsidyPreviews(policyInputError.value ? null : totals.value)
    subsidyPreviewFailures.value = new Set()
    exceededTotal.value = draft.totals.totalExceeded && !recovered.length
      ? { signature, message: TOTAL_LIMIT_ERROR } : null
  }

  function removeItem(id: string): void {
    const removed = items.value.find((item) => item.id === id)
    if (
      removed?.sourceFileId
      && !dismissedOcrFileIds.value.includes(removed.sourceFileId)
    ) {
      dismissedOcrFileIds.value = [
        ...dismissedOcrFileIds.value,
        removed.sourceFileId,
      ]
    }
    items.value = items.value.filter((item) => item.id !== id)
    invalidateCalculations()
  }

  function removeDraftFileAssociation(fileId: string): void {
    const previousLength = items.value.length
    items.value = items.value.filter((item) => item.sourceFileId !== fileId)
    for (const item of items.value) {
      item.itineraryFileIds = item.itineraryFileIds?.filter((id) => id !== fileId)
      item.paymentProofFileIds = item.paymentProofFileIds?.filter((id) => id !== fileId)
      item.hotelBillFileIds = item.hotelBillFileIds?.filter((id) => id !== fileId)
      item.waybillFileIds = item.waybillFileIds?.filter((id) => id !== fileId)
      item.receiptAttachmentFileIds = item.receiptAttachmentFileIds?.filter((id) => id !== fileId)
    }
    dismissedOcrFileIds.value = dismissedOcrFileIds.value.filter((id) => id !== fileId)
    if (items.value.length !== previousLength) {
      invalidateCalculations()
    }
  }

  function dismissDraftOcrFile(fileId: string): boolean {
    const normalized = fileId.trim()
    if (!normalized || items.value.some((item) => item.sourceFileId === normalized)) return false
    if (!dismissedOcrFileIds.value.includes(normalized)) {
      dismissedOcrFileIds.value = [...dismissedOcrFileIds.value, normalized]
    }
    return true
  }

  function reconcileDraftProofs(draftFiles: readonly ReimbursementDraftFile[]): void {
    for (const item of items.value) {
      for (const kind of Object.keys(expenseProofFields) as ReimbursementDraftFile['attachmentKind'][]) {
        const field = expenseProofFields[kind]
        const ids = item[field]
        if (!ids?.length) continue
        const validIds = new Set(linkedExpenseProofs(item, draftFiles, kind).map(file => file.id))
        const remaining = ids.filter(id => validIds.has(id))
        if (remaining.length !== ids.length) item[field] = remaining
      }
    }
  }

  function matchDraftItineraries(draftFiles: readonly ReimbursementDraftFile[]): number {
    const matches = matchItineraries(items.value, draftFiles)
    for (const match of matches) {
      const item = items.value.find((item) => item.sourceFileId === match.sourceFileId)
      if (item && !item.itineraryFileIds?.length) item.itineraryFileIds = [match.itineraryFileId]
    }
    return matches.length
  }

  async function refreshCalculations(): Promise<void> {
    if (snapshotLocked.value) return
    const payload = subsidyTrips.value.length ? tripPayloads() : tripPayload()
    const version = ++calculationVersion
    calculatedSignature.value = ''
    subsidyPreviewFailures.value = new Set()
    calculationError.value = ''
    if (includeSubsidy.value && (policyInputError.value || !payload || (Array.isArray(payload)
      && payload.length !== subsidyTrips.value.length))) {
      totals.value = null
      calculating.value = false
      if (!legacySubsidyReviewRequired.value && !pendingAdjustmentGroups.value.length
        && !['project', 'internal', 'overseas'].includes(trip.tripType)) await refreshSubsidyPreviews(version)
      return
    }
    if (itemInputError.value || localExpenseCents.value === null) {
      totals.value = null
      calculating.value = false
      return
    }
    // Keep the saved limit warning for unchanged input until we can actually recalculate.
    exceededTotal.value = null
    calculating.value = true
    const signature = calculationSignature(payload)
    const acceptsResult = () => version === calculationVersion && signature === calculationSignature(
      subsidyTrips.value.length ? tripPayloads() : tripPayload(),
    )
    try {
      const result = await calculateTotals(payload, items.value)
      if (acceptsResult()) {
        totals.value = result
        calculatedSignature.value = signature
        replaceSubsidyPreviews(result)
      }
    } catch (error) {
      if (!acceptsResult()) return
      totals.value = null
      const message = axios.isAxiosError(error)
        ? (error.response?.data as { error?: { message?: string } } | undefined)?.error?.message ??
          '金额计算失败，请检查填写内容'
        : '金额计算失败，请检查填写内容'
      const detail = withApiErrorRequestId(message, error)
      if (apiErrorCode(error) === 'REIMBURSEMENT_TOTAL_EXCEEDED') {
        exceededTotal.value = { signature, message: detail }
      } else {
        calculationError.value = detail
      }
    } finally {
      if (version === calculationVersion) calculating.value = false
    }
  }

  async function refreshSubsidyPreviews(version: number): Promise<void> {
    // This request fills only the editable cards. It can never make the whole draft current.
    const groups = () => groupOverlappingSubsidyTrips(subsidyTrips.value)
    const signatures = new Map<string, string>()
    const payload = groups().flatMap(group => {
      const signature = subsidyGroupSignature(group)
      if (subsidyPreviews.value.get(group.key)?.signature === signature || subsidyGroupInputError(group)) return []
      const rows = group.trips.flatMap(approvalTripPayload)
      if (rows.length !== group.trips.length) return []
      signatures.set(group.key, signature)
      return rows
    })
    if (!payload.length) return
    calculating.value = true
    const result = await calculateTotals(payload, []).catch(() => null)
    if (version === calculationVersion) {
      calculating.value = false
      const matching = groups().filter(group => signatures.get(group.key) === subsidyGroupSignature(group)
        && !subsidyGroupInputError(group))
      if (result) replaceSubsidyPreviews(result, matching)
      else subsidyPreviewFailures.value = new Set(matching.map(group => group.key))
    }
  }

  const calculationsCurrent = computed(() => {
    if (snapshotLocked.value) return totals.value !== null
    const payload = subsidyTrips.value.length ? tripPayloads() : tripPayload()
    if (includeSubsidy.value && (policyInputError.value || !payload || (Array.isArray(payload)
      && payload.length !== subsidyTrips.value.length))) return false
    return Boolean(
      totals.value && calculatedSignature.value === calculationSignature(payload),
    )
  })
  const pendingTotalLabel = computed(() => missingCalendarYears.value.length ? '待核对'
    : includeSubsidy.value && !calculationsCurrent.value
      ? calculating.value && !policyInputError.value ? '计算中…' : '待计算' : '')
  const displayTotalLabel = computed(() => {
    if (expenseLimitError.value) return '超出上限'
    return pendingTotalLabel.value || (displayTotal.value === null ? '超出上限' : `¥${displayTotal.value}`)
  })
  const subsidyCalculationReason = computed(() => !includeSubsidy.value || calculationsCurrent.value ? ''
    : policyInputError.value || itemReadinessError.value || (calculating.value ? '正在计算补助和合计，请稍候'
      : calculationError.value || '请先计算最新补助和合计'))

  function buildDraftExpenseItems(): ReimbursementDraftExpenseItemInput[] {
    return items.value.map((item) => ({
      ...(item.sourceFileId ? { sourceFileId: item.sourceFileId } : {}),
      transportType: item.transportType,
      itineraryFileIds: [...(item.itineraryFileIds ?? [])],
      itineraryAutoMatchDisabled: item.itineraryAutoMatchDisabled ?? false,
      paymentProofFileIds: [...(item.paymentProofFileIds ?? [])],
      hotelBillFileIds: [...(item.hotelBillFileIds ?? [])],
      ...(item.receiptAttachmentFileIds?.length ? { receiptAttachmentFileIds: [...item.receiptAttachmentFileIds] } : {}),
      ...(item.waybillFileIds?.length ? { waybillFileIds: [...item.waybillFileIds] } : {}),
      ...(item.subjectValue ? { subjectValue: item.subjectValue } : {}),
      ...(item.welfareType ? { welfareType: item.welfareType } : {}),
      railType: item.railType ?? 'unknown',
      requiresItinerary: item.transportType === 'ride_hailing',
      originalCurrency: item.originalCurrency,
      originalAmount: item.originalAmount,
      originalDetailsEdited: item.originalDetailsEdited ?? false,
      cnyAmountConfirmed: item.cnyAmountConfirmed ?? false,
      requiresCnyConfirmation: item.requiresCnyConfirmation ?? false,
      category: item.category,
      date: item.date || null,
      displayDate: item.displayDate,
      description: item.description,
      ...(item.dateEdited ? { dateEdited: true } : {}),
      ...(item.descriptionEdited ? { descriptionEdited: true } : {}),
      amount: item.amount || null,
      receiptCount: item.receiptCount,
    }))
  }

  function setTripType(value: TripType): void {
    const previousType = trip.tripType
    trip.tripType = value
    trip.policyConfirmed = false
    trip.confirmedEffectiveDays = ''
    trip.noSubsidyException = false
    if (value !== 'same_city_project') trip.attendanceDates = undefined
    subsidyTrips.value = subsidyTrips.value.map((item) => {
      const next = { ...item, tripType: value, policyConfirmed: false, confirmedEffectiveDays: undefined, noSubsidyException: undefined }
      if (value !== 'same_city_project' || previousType !== value) {
        delete next.attendanceDates
        delete next.pendingAttendanceDates
      }
      return next
    })
    if (value === 'same_city_project' && previousType !== value) {
      syncCityAttendance([], subsidyTrips.value, attendanceCalendar.value)
    }
    invalidateCalculations()
  }

  function setSubsidyIncluded(value: boolean): void {
    calculationVersion += 1
    calculating.value = false
    includeSubsidy.value = value
    if (!value) subsidyPreviews.value = new Map()
    subsidyPreviewFailures.value = new Set()
    invalidateCalculations()
    calculationError.value = ''
  }

  function setReceiptUploadLimits(limits: ReceiptUploadLimits): void {
    receiptUploadLimits.value = { ...limits }
  }

  function setExpenseItemLimit(maxItems: number): void {
    if (Number.isSafeInteger(maxItems) && maxItems > 0) {
      maxExpenseItems.value = maxItems
    }
  }

  function reset(): void {
    hydratedDraftId = null
    pendingAdjustmentKeys.value = []
    snapshotLocked.value = false
    legacySubsidyReviewRequired.value = false
    manualProjectText.value = ''
    Object.assign(trip, emptyTrip())
    subsidyTrips.value = []
    items.value = []
    dismissedOcrFileIds.value = []
    includeSubsidy.value = false
    subsidyPreviews.value = new Map()
    subsidyPreviewFailures.value = new Set()
    ocrUnavailable.value = false
    invalidateCalculations()
    calculating.value = false
    calculationError.value = ''
    calculationVersion += 1
  }

  return {
    generalMode,
    generalSubjects,
    generalSubjectUnavailable,
    attendanceCalendar,
    manualProjectText,
    trip,
    subsidyTrips,
    items,
    dismissedOcrFileIds,
    sortedItems,
    includeSubsidy,
    receiptUploadLimits,
    ocrUnavailable,
    categories,
    categoriesLoading,
    categoryLoadError,
    totals,
    subsidyPreviews,
    subsidyPreviewFailures,
    subsidyGroupInputError,
    calculating,
    calculationError,
    calculationLimitError,
    projectCalendarDays,
    projectPolicyType,
    maxExpenseItems,
    policyInputError,
    missingCalendarYears,
    itemReadinessError,
    manualCategories,
    localReceiptCount,
    displayExpenseTotal,
    expenseLimitError,
    displaySubsidyTotal,
    displayReceiptCount,
    displayTotal,
    displayTotalLabel,
    calculationsCurrent,
    pendingTotalLabel,
    subsidyCalculationReason,
    tripPayload,
    tripPayloads,
    syncSubsidyApprovals,
    pendingAdjustmentGroups,
    resetPendingAdjustments,
    legacySubsidyReviewRequired,
    restartLegacySubsidy,
    loadCategories,
    upsertManualItem,
    changeItemCategory,
    upsertDraftOcrItem,
    hasEmployeeEditsForOcrFile,
    hydrateFromDraft,
    removeItem,
    removeDraftFileAssociation,
    dismissDraftOcrFile,
    reconcileDraftProofs,
    matchDraftItineraries,
    refreshCalculations,
    buildDraftExpenseItems,
    setTripType,
    setSubsidyIncluded,
    setReceiptUploadLimits,
    setExpenseItemLimit,
    reset,
  }
})
