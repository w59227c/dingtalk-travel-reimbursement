<script setup lang="ts">
import { tripTypeName } from '@/utils/travelTypes'
import { ArrowDown } from '@element-plus/icons-vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { ElMessageBox, type ButtonInstance } from 'element-plus'
import { computed, defineAsyncComponent, h, nextTick, ref, useId, watch } from 'vue'
import { vDescribeFieldInputs } from '@/components/describeFieldInputs'

import ActionableAlert from '@/components/ActionableAlert.vue'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ExcludedPeriodInput, TripInput, TripType } from '@/types/expenses'
import { dateRangePopperOptions } from '@/utils/dateRangePopper'
import { localCalendarDate as calendarDay } from '@/utils/calendarDate'
import { adjustmentType, INCOMPLETE_SUBSIDY_PERIOD, subsidyHalfDayIndex } from '@/utils/subsidyAdjustments'
import { resetSubsidyWindow, subsidyAbsenceIssue, subsidyWindow, updateSubsidyWindow, updateSubsidyWindowRange } from '@/utils/subsidyWindow'
import { findAdjustmentOwner, groupOverlappingSubsidyTrips, MAX_ADJUSTMENTS_PER_APPROVAL, subsidyGroupSignature, type SubsidyTripGroup } from '@/utils/subsidyTripGroups'
import { TRIP_PERIOD_TIME, tripPeriodFromTime as period, type TripDayPeriod } from '@/utils/tripPeriod'
import { attendanceDate, groupAttendanceDates, pendingWorkdays, setGroupAttendanceDates } from '@/utils/attendanceDates'
import { restoreFocusAfterRowRemoval } from '@/utils/visibleAction'
import AttendanceDatesPicker from './AttendanceDatesPicker.vue'
import SubsidyHelpRules from './SubsidyHelpRules.vue'

const SubsidyRecoveryDetails = defineAsyncComponent({
  loader: () => import('./SubsidyRecoveryDetails.vue'),
  timeout: 15_000,
  loadingComponent: () => h('p', { role: 'status' }, '正在加载原补助记录…'),
  errorComponent: () => h('p', { role: 'alert' }, '原补助记录加载失败。请等报销保存后刷新页面。'),
})

interface SubsidyApproval {
  processInstanceId: string
  startDate: string
  endDate: string
}

const props = withDefaults(defineProps<{
  mobile?: boolean
  readonly?: boolean
  approvals?: readonly SubsidyApproval[]
  approvalTripType?: TripType | null
}>(), {
  mobile: false,
  readonly: false,
  approvals: () => [],
  approvalTripType: null,
})

const subsidyEndpoints = [
  { key: 'start', label: '补助开始', timeField: 'startTime', periodLabel: '出发时段' },
  { key: 'end', label: '补助结束', timeField: 'endTime', periodLabel: '返回时段' },
] as const

const excludedEndpoints = [
  { key: 'start', label: '离开', dateField: 'startDate', timeField: 'startTime' },
  { key: 'end', label: '返回', dateField: 'endDate', timeField: 'endTime' },
] as const

const expense = useExpenseStore()
const drafts = useReimbursementDraftStore()
const absenceErrorId = useId()
const subsidyTitleId = useId()
const subsidyStatusId = useId()
const calculationHelpId = useId()
const calculationHelpOpen = ref(false)
const calculationHelpTrigger = ref<ButtonInstance>()
const calculationHelpPanel = ref<HTMLElement>()
const removalClearance = ref(0)

function remainingScroll(): number {
  const page = document.documentElement
  return Math.max(0, page.scrollHeight - page.clientHeight - page.scrollTop)
}

watch(() => removalClearance.value > 0, (holding, _, cleanup) => {
  if (!holding) return
  const releaseUnusedSpace = () => {
    removalClearance.value = Math.max(0, removalClearance.value - Math.floor(remainingScroll()))
  }
  window.addEventListener('scroll', releaseUnusedSpace, { passive: true })
  cleanup(() => window.removeEventListener('scroll', releaseUnusedSpace))
})

watch(() => expense.includeSubsidy, (included) => {
  if (!included) {
    calculationHelpOpen.value = false
    removalClearance.value = 0
  }
})

function closeCalculationHelp(event: KeyboardEvent): void {
  if (!calculationHelpOpen.value || event.defaultPrevented) return
  event.stopPropagation()
  calculationHelpOpen.value = false
  calculationHelpTrigger.value?.ref?.focus({ preventScroll: true })
}
const subsidyStatus = computed(() => {
  if (!props.approvals.length) return expense.includeSubsidy
    ? '补助待关联审批，重新关联后请核对'
    : '关联出差审批后可申请补助'
  return expense.includeSubsidy ? '' : '本单不申请出差补助'
})
const showSubsidyBody = computed(() => props.approvals.length > 0
  && (expense.includeSubsidy || !props.approvalTripType))
type AbsenceField = 'dates' | 'startTime' | 'endTime'

function absenceFieldErrorId(groupIndex: number, rowIndex: number, field: AbsenceField | 'range'): string {
  return `${absenceErrorId}-${groupIndex}-${rowIndex}-${field}`
}

async function refreshCalendar(): Promise<void> {
  await drafts.loadReimbursementOptions()
}
const subsidyGroups = computed(() => groupOverlappingSubsidyTrips(expense.subsidyTrips).map((group, index) => ({
  ...group, preview: subsidyPreview(group, index), window: subsidyWindow(group),
  adjustmentLimitReached: !findAdjustmentOwner(group),
  absences: group.excludedPeriods.filter((item) => adjustmentType(item) === 'temporary_absence'),
})))
// Keep the same row and calendar reference while editing or removing its neighbors.
const absenceCalendars = computed((previous: Map<ExcludedPeriodInput, { key: symbol; date?: Date }> | undefined) => {
  const calendars = new Map<ExcludedPeriodInput, { key: symbol; date?: Date }>()
  for (const group of subsidyGroups.value) {
    const window = group.window
    for (const absence of group.absences) {
      const departureDay = absence.startDate ?? ''
      const day = attendanceDate(window.startDate) && attendanceDate(window.endDate)
        && attendanceDate(departureDay) && departureDay >= window.startDate && departureDay <= window.endDate
        ? departureDay : window.startDate
      const existing = previous?.get(absence)
      calendars.set(absence, {
        key: existing?.key ?? Symbol(),
        date: existing?.date && calendarDay(existing.date) === day ? existing.date
          : attendanceDate(day) ? new Date(`${day}T00:00:00`) : undefined,
      })
    }
  }
  return calendars
})
const absenceFeedback = computed(() => {
  const issues = new Map<ExcludedPeriodInput, Partial<Record<AbsenceField | 'range', string>>>()
  if (props.readonly) return issues
  for (const group of subsidyGroups.value) {
    for (const absence of group.absences) {
      if (attendanceMode(group)) {
        issues.set(absence, { range: '旧时段，请核对后删除' })
        continue
      }
      const range = subsidyAbsenceIssue(group, absence)
      issues.set(absence, {
        dates: subsidyHalfDayIndex(absence.startDate, '09:00') === null || subsidyHalfDayIndex(absence.endDate, '09:00') === null
          ? '请选择离开和返回日期' : undefined,
        startTime: period(absence.startTime) ? undefined : '请选择离开时段',
        endTime: period(absence.endTime) ? undefined : '请选择返回时段',
        range: range === '日期或时段无效' ? undefined : range,
      })
    }
  }
  return issues
})

function absenceFieldDescription(absence: ExcludedPeriodInput, groupIndex: number, rowIndex: number, field: AbsenceField): string | undefined {
  const issue = absenceFeedback.value.get(absence)
  if (issue?.[field]) return absenceFieldErrorId(groupIndex, rowIndex, field)
  if (issue?.range && props.approvalTripType !== 'same_city_project') return absenceFieldErrorId(groupIndex, rowIndex, 'range')
}

const subsidyInputNotice = computed(() => {
  const error = expense.policyInputError
  if (error !== INCOMPLETE_SUBSIDY_PERIOD) return error
  const hasLocalFieldError = [...absenceFeedback.value.values()].some(issue => issue.dates || issue.startTime || issue.endTime)
  const hasIncompleteBoundary = subsidyGroups.value.some(({ window }) =>
    subsidyHalfDayIndex(window.startDate, window.startTime) === null
    || subsidyHalfDayIndex(window.endDate, window.endTime) === null)
  if (hasLocalFieldError && !hasIncompleteBoundary) return ''
  return error
})

function attendanceMode(group: SubsidyTripGroup): boolean {
  return props.approvalTripType === 'same_city_project'
    && (!props.readonly || group.trips.every((trip) => trip.attendanceDates !== undefined))
}

async function restartSubsidy(): Promise<void> {
  const draft = drafts.currentDraft
  const approvals = props.approvals
  const type = props.approvalTripType
  const pending = expense.pendingAdjustmentGroups
  if (props.readonly || !type || (!expense.legacySubsidyReviewRequired && !pending.length)) return
  try {
    await ElMessageBox.confirm(
      pending.length
        ? '将清除下列原行程的补助日期调整和非补助时段。请按当前审批重新核对并填写。'
        : '将清除旧稿中的补助日期、出发与返回时段、出勤日期和非补助时段。请按当前审批逐项核对并填写补助。',
      '重新填写补助？',
      { confirmButtonText: '重新填写', cancelButtonText: '取消', type: 'warning' },
    )
  } catch { return }
  if (props.readonly || draft !== drafts.currentDraft || type !== props.approvalTripType
    || approvals !== props.approvals || !expense.includeSubsidy || pending !== expense.pendingAdjustmentGroups) return
  if (pending.length) expense.resetPendingAdjustments(approvals)
  else expense.restartLegacySubsidy(approvals, type)
}

function updateAttendance(group: SubsidyTripGroup, dates: string[]): void {
  if (!props.readonly) setGroupAttendanceDates(group, dates)
}
const subsidyCalculationError = computed(() => {
  if (expense.subsidyPreviewFailures.size) return '部分补助金额计算失败，请重试'
  if (!expense.includeSubsidy || expense.policyInputError || expense.itemReadinessError) return ''
  return expense.calculationError
})

const windowErrors = ref<Record<string, string>>({})

function restoreApprovalDates(group: SubsidyTripGroup): void {
  if (props.readonly) return
  resetSubsidyWindow(group)
  windowErrors.value[group.key] = ''
}

function setWindow(group: SubsidyTripGroup, field: 'startTime' | 'endTime', value: unknown): void {
  if (props.readonly || (value !== 'morning' && value !== 'afternoon')) return
  windowErrors.value[group.key] = updateSubsidyWindow(group, field, TRIP_PERIOD_TIME[value])
}

function dateRange(startDate?: string, endDate?: string): [string, string] | null {
  return startDate && endDate && attendanceDate(startDate) && attendanceDate(endDate) && startDate <= endDate
    ? [startDate, endDate] : null
}

function setWindowRange(group: SubsidyTripGroup, value: [string, string] | null): void {
  if (props.readonly || !value) return
  windowErrors.value[group.key] = updateSubsidyWindowRange(group, value)
}

function disabledDate(bounds: Pick<TripInput, 'startDate' | 'endDate'>, date: Date): boolean {
  const day = calendarDay(date)
  return !attendanceDate(bounds.startDate) || !attendanceDate(bounds.endDate)
    || day < bounds.startDate || day > bounds.endDate
}

function disabledExcludedPeriod(
  group: SubsidyTripGroup,
  absence: ExcludedPeriodInput,
  field: 'startTime' | 'endTime',
  day: string | undefined,
  part: TripDayPeriod,
): boolean {
  const candidate = subsidyHalfDayIndex(day, TRIP_PERIOD_TIME[part])
  if (candidate === null) return false
  const window = subsidyWindow(group)
  const bounds = [
    subsidyHalfDayIndex(group.startDate, group.startTime),
    subsidyHalfDayIndex(group.endDate, group.endTime),
    subsidyHalfDayIndex(window.startDate, window.startTime),
    subsidyHalfDayIndex(window.endDate, window.endTime),
  ]
  if (bounds.some((bound) => bound === null)) return true
  if (candidate < Math.max(bounds[0]!, bounds[2]!) || candidate > Math.min(bounds[1]!, bounds[3]!)) return true
  if (field === 'endTime') {
    const departureDay = absence.startDate ?? ''
    if (day && attendanceDate(departureDay) && day < departureDay) return true
    const departure = subsidyHalfDayIndex(absence.startDate, absence.startTime)
    if (departure !== null && candidate < departure) return true
  }
  return false
}

function disabledExcludedDate(group: SubsidyTripGroup, date: Date): boolean {
  return disabledDate(group, date) || disabledDate(subsidyWindow(group), date)
}

function addExcludedPeriod(group: SubsidyTripGroup): void {
  const owner = findAdjustmentOwner(group)
  if (props.readonly || !owner) return
  owner.excludedPeriods ??= []
  owner.excludedPeriods.push({ startDate: '', startTime: '09:00', endDate: '', endTime: '09:00' })
}

function removeExcludedPeriod(group: SubsidyTripGroup, excluded: ExcludedPeriodInput, index: number, event: MouseEvent): void {
  if (props.readonly) return
  const trigger = event.currentTarget as HTMLElement
  const list = trigger.closest<HTMLElement>('.subsidy-item')
  const page = document.documentElement
  const scrollTop = page.scrollTop
  for (const trip of group.trips) {
    const periods = trip.excludedPeriods
    if (!periods?.includes(excluded)) continue
    const remaining = periods.filter((item) => item !== excluded)
    trip.excludedPeriods = remaining.length ? remaining : undefined
  }
  expense.calculationError = ''
  // The deletion can also remove validation messages. Measure the actual layout before paint.
  if (event.detail && scrollTop) void nextTick(async () => {
    const missing = Math.ceil(scrollTop + page.clientHeight - page.scrollHeight)
    if (missing <= 0) return
    removalClearance.value += missing
    await nextTick()
    page.scrollTop = scrollTop
  })
  void restoreFocusAfterRowRemoval({
    trigger,
    list,
    rowHeading: '.excluded-period__title',
    removedIndex: index,
    fallback: attendanceMode(group) ? '.subsidy-item__heading > div' : '.excluded-periods__add',
    scroll: event.detail === 0 ? 'nearest' : false,
  })
}

function setExcludedPeriod(
  excluded: ExcludedPeriodInput,
  field: 'startTime' | 'endTime',
  value: string | number | boolean | undefined,
): void {
  if (!props.readonly && (value === 'morning' || value === 'afternoon')) {
    excluded[field] = TRIP_PERIOD_TIME[value]
  }
}

function setExcludedRange(group: SubsidyTripGroup, excluded: ExcludedPeriodInput, value: [string, string] | null): void {
  if (props.readonly || attendanceMode(group)) return
  const [startDate, endDate] = value ?? ['', '']
  Object.assign(excluded, { startDate, endDate })
}

function subsidyPreview(group: SubsidyTripGroup, index: number) {
  const subsidies = expense.totals?.subsidies
  const previous = expense.subsidyPreviews.get(group.key)
  const changed = previous ? previous.signature !== subsidyGroupSignature(group) : !expense.calculationsCurrent
  const result = previous?.result ?? (props.readonly || !expense.subsidyPreviews.size
    ? subsidies?.find(row => group.trips.some(trip => trip.relatedApprovalId === row.relatedApprovalId))
      ?? subsidies?.[index]
      ?? (expense.subsidyTrips.length === 1 ? expense.totals?.subsidy : null)
    : null)
  if (props.readonly && !result) return null
  const attendance = attendanceMode(group)
  const needsReview = !props.readonly && expense.subsidyGroupInputError(group)
  const pending = !props.readonly && !needsReview && changed
  const failed = pending && (expense.subsidyPreviewFailures.has(group.key)
    || expense.calculationLimitError
    || (!expense.policyInputError && !expense.itemReadinessError && expense.calculationError))
  return {
    fields: {
      days: attendance ? `出勤 ${result ? Number(result.effectiveDays) : '—'} 天` : `审批自然日 ${result?.calendarDays ?? '—'} 天`,
      effective: attendance ? '' : `有效 ${result?.effectiveDays ?? '—'} 天`,
      deduction: !attendance && result?.excludedDays !== undefined
        ? `原补助 ${(Number(result.effectiveDays) + Number(result.excludedDays)).toFixed(1)} 天 · 扣除 ${result.excludedDays} 天` : '',
      rate: result ? `¥${result.dailyRate} / 天` : '—',
    },
    amount: needsReview ? '待核对' : result ? `补助 ¥${result.total}` : '待计算',
    loading: pending && expense.calculating && !failed,
    status: failed ? '未更新' : '',
  }
}
</script>

<template>
  <el-card
    shadow="never"
    class="content-card reimbursement-card"
    :class="{ 'subsidy-card--compact': !showSubsidyBody }"
    :style="{ marginBlockEnd: removalClearance ? `${removalClearance}px` : '' }"
    @keydown.esc="props.mobile && closeCalculationHelp($event)"
  >
    <template #header>
      <div
        class="subsidy-card-header"
        role="group"
        :aria-labelledby="subsidyTitleId"
        :aria-describedby="subsidyStatus ? subsidyStatusId : undefined"
      >
        <div>
          <strong :id="subsidyTitleId">出差补助（可选）</strong>
          <p
            v-if="subsidyStatus"
            :id="subsidyStatusId"
            class="subsidy-card-status"
          >
            {{ subsidyStatus }}
          </p>
        </div>
        <el-switch
          :model-value="expense.includeSubsidy"
          :disabled="props.readonly || (!expense.includeSubsidy
            && (!props.approvals.length || !props.approvalTripType))"
          aria-label="申请出差补助"
          @update:model-value="expense.setSubsidyIncluded"
        />
      </div>
    </template>
    <el-form
      v-if="showSubsidyBody"
      label-position="top"
      :disabled="props.readonly"
    >
      <el-alert
        v-if="!props.approvalTripType"
        title="未能识别关联审批的出差类别"
        description="请让管理员检查出差审批模板的类别映射后再申请补助。"
        type="warning"
        :closable="false"
      />
      <div v-else-if="expense.pendingAdjustmentGroups.length || expense.legacySubsidyReviewRequired">
        <el-alert
          :title="expense.pendingAdjustmentGroups.length ? '请核对原补助调整' : '请先核对旧稿补助'"
          :description="expense.pendingAdjustmentGroups.length
            ? '原行程已分段或剩余审批可保存的调整数量不足。请重新勾选原审批，或核对后重新填写下列行程的调整。'
            : '旧行程无法对应到一张审批。请核对原记录后，按当前审批重新填写。'"
          type="warning"
          :closable="false"
        />
        <SubsidyRecoveryDetails
          :pending-groups="expense.pendingAdjustmentGroups"
          :legacy-trip="expense.trip"
        >
          <el-button
            type="primary"
            plain
            :data-testid="expense.pendingAdjustmentGroups.length ? 'reset-split-adjustments' : 'restart-legacy-subsidy'"
            @click="restartSubsidy"
          >
            {{ expense.pendingAdjustmentGroups.length ? '按当前审批重新填写调整' : '按当前审批重新填写' }}
          </el-button>
        </SubsidyRecoveryDetails>
      </div>

      <template v-else>
        <div class="subsidy-periods-intro">
          <div class="subsidy-periods-heading">
            <h3>补助时段</h3>
            <el-popover
              v-if="subsidyGroups.length && !props.mobile"
              v-model:visible="calculationHelpOpen"
              trigger="click"
              role="dialog"
              title="补助计算说明"
              placement="bottom-end"
              width="min(440px, calc(100vw - 24px))"
              :persistent="false"
              :hide-after="0"
              @after-enter="calculationHelpPanel?.focus({ preventScroll: true })"
            >
              <template #reference>
                <el-button
                  ref="calculationHelpTrigger"
                  link
                  type="primary"
                  class="subsidy-help-toggle"
                  @keydown.esc="closeCalculationHelp"
                >
                  补助计算说明
                  <el-icon
                    aria-hidden="true"
                    :class="{ 'subsidy-help-arrow--open': calculationHelpOpen }"
                  >
                    <ArrowDown />
                  </el-icon>
                </el-button>
              </template>
              <div
                ref="calculationHelpPanel"
                class="subsidy-help-panel"
                tabindex="-1"
                @keydown.esc="closeCalculationHelp"
              >
                <SubsidyHelpRules
                  v-if="calculationHelpOpen"
                  :attendance="subsidyGroups.some(attendanceMode)"
                />
              </div>
            </el-popover>
            <el-button
              v-else-if="subsidyGroups.length"
              ref="calculationHelpTrigger"
              link
              type="primary"
              class="subsidy-help-toggle subsidy-help-toggle--mobile"
              :aria-controls="calculationHelpOpen ? calculationHelpId : undefined"
              :aria-expanded="calculationHelpOpen"
              @click="calculationHelpOpen = !calculationHelpOpen"
            >
              {{ calculationHelpOpen ? '收起计算说明' : '补助计算说明' }}
              <el-icon
                aria-hidden="true"
                :class="{ 'subsidy-help-arrow--open': calculationHelpOpen }"
              >
                <ArrowDown />
              </el-icon>
            </el-button>
          </div>
          <p class="subsidy-category">
            {{ tripTypeName(props.approvalTripType) }}
          </p>
          <SubsidyHelpRules
            v-if="props.mobile && subsidyGroups.length && calculationHelpOpen"
            :id="calculationHelpId"
            :attendance="subsidyGroups.some(attendanceMode)"
          />
        </div>

        <article
          v-for="(group, index) in subsidyGroups"
          :key="group.key"
          class="subsidy-item"
          :class="{ 'subsidy-item--mobile': props.mobile, 'subsidy-item--attendance': attendanceMode(group) }"
        >
          <div
            class="subsidy-item__heading"
            :class="{ 'subsidy-item__heading--mobile': props.mobile }"
          >
            <div tabindex="-1">
              <span class="subsidy-item__title">
                <strong>补助 {{ index + 1 }}</strong>
                <span
                  class="subsidy-item__status"
                  role="status"
                >{{ group.preview?.status }}</span>
              </span>
              <small v-if="group.trips.length > 1">由 {{ group.trips.length }} 张审批合并</small>
            </div>
            <span class="subsidy-approval-dates">{{ group.trips.length > 1 ? '合并审批日期' : '审批日期' }}：<time>{{ group.startDate }}</time> 至 <time>{{ group.endDate }}</time></span>
          </div>

          <div class="subsidy-date-editor">
            <el-form-item label="补助日期范围">
              <el-date-picker
                :model-value="dateRange(group.window.startDate, group.window.endDate)"
                type="daterange"
                :single-panel="props.mobile"
                popper-class="subsidy-range-popper date-range-popper"
                :popper-options="dateRangePopperOptions"
                :fallback-placements="['top']"
                value-format="YYYY-MM-DD"
                range-separator="至"
                start-placeholder="开始日期"
                end-placeholder="结束日期"
                :editable="false"
                :clearable="false"
                :disabled-date="(date: Date) => disabledDate(group, date)"
                :aria-label="`补助 ${index + 1} 日期范围`"
                @update:model-value="setWindowRange(group, $event)"
              />
              <small v-if="!dateRange(group.window.startDate, group.window.endDate)">
                {{ group.window.startDate || '开始待选' }} 至 {{ group.window.endDate || '结束待选' }}
              </small>
            </el-form-item>
            <el-form-item
              v-for="endpoint in attendanceMode(group) ? [] : subsidyEndpoints"
              :key="endpoint.key"
              :label="endpoint.periodLabel"
            >
              <el-radio-group
                :model-value="period(group.window[endpoint.timeField])"
                :aria-label="`补助 ${index + 1} ${endpoint.periodLabel}`"
                @update:model-value="setWindow(group, endpoint.timeField, $event)"
              >
                <el-radio-button value="morning">
                  上午
                </el-radio-button>
                <el-radio-button value="afternoon">
                  下午
                </el-radio-button>
              </el-radio-group>
            </el-form-item>
            <div
              v-if="group.absences.length < group.excludedPeriods.length"
              class="subsidy-window-actions"
            >
              <el-button
                link
                type="primary"
                :aria-label="`补助 ${index + 1} 恢复审批日期`"
                @click="restoreApprovalDates(group)"
              >
                恢复审批日期
              </el-button>
            </div>
            <small
              v-if="windowErrors[group.key]"
              class="subsidy-window-error"
              role="alert"
            >{{ windowErrors[group.key] }}</small>
          </div>

          <AttendanceDatesPicker
            v-if="attendanceMode(group)"
            :model-value="groupAttendanceDates(group)"
            :pending-workdays="props.readonly ? undefined : pendingWorkdays(group, expense.attendanceCalendar)"
            :calendar="props.readonly ? undefined : expense.attendanceCalendar"
            :start-date="group.window.startDate"
            :end-date="group.window.endDate"
            :readonly="props.readonly"
            :refreshing="drafts.loadingReimbursementOptions"
            :label="`补助 ${index + 1} 出勤日期`"
            @update:model-value="updateAttendance(group, $event)"
            @refresh="refreshCalendar"
          />
          <p
            v-if="!props.readonly && attendanceMode(group) && drafts.reimbursementOptionsError"
            class="subsidy-window-error"
            role="alert"
          >
            <RequestErrorMessage
              :message="drafts.reimbursementOptionsError"
              inline
            />
          </p>

          <section
            v-if="!attendanceMode(group) || group.absences.length"
            class="excluded-periods"
            :class="{ 'excluded-periods--mobile': props.mobile }"
            :aria-label="`补助 ${index + 1} 非补助时段`"
          >
            <div class="excluded-periods__heading">
              <strong>{{ attendanceMode(group) ? '原非补助时段（核对后逐项删除）' : '非补助时段' }}</strong>
              <el-button
                v-if="!attendanceMode(group)"
                class="excluded-periods__add"
                :aria-label="`补助 ${index + 1} 添加非补助时段`"
                :aria-describedby="group.adjustmentLimitReached && !props.readonly ? `${absenceErrorId}-limit-${index}` : undefined"
                :disabled="props.readonly || group.adjustmentLimitReached"
                @click="addExcludedPeriod(group)"
              >
                添加非补助时段
              </el-button>
            </div>
            <p
              v-if="group.adjustmentLimitReached && !props.readonly && !attendanceMode(group)"
              :id="`${absenceErrorId}-limit-${index}`"
              class="field-help"
            >
              每张审批最多调整 {{ MAX_ADJUSTMENTS_PER_APPROVAL }} 段，删除已有时段后可继续添加。
            </p>

            <div
              v-for="(excluded, excludedIndex) in group.absences"
              :key="absenceCalendars.get(excluded)?.key"
              class="excluded-period"
              :class="{ 'excluded-period--invalid': absenceFeedback.get(excluded)?.range }"
            >
              <div class="excluded-periods__heading">
                <div
                  class="excluded-period__title"
                  tabindex="-1"
                >
                  <span>时段 {{ excludedIndex + 1 }}</span>
                  <small
                    v-if="absenceFeedback.get(excluded)?.range"
                    :id="absenceFieldErrorId(index, excludedIndex, 'range')"
                    class="excluded-period__issue"
                    role="status"
                  >{{ absenceFeedback.get(excluded)?.range }}{{ attendanceMode(group) ? '' : '，请修改' }}</small>
                </div>
                <el-button
                  type="danger"
                  link
                  :aria-label="`补助 ${index + 1} 删除非补助时段 ${excludedIndex + 1}`"
                  @click="removeExcludedPeriod(group, excluded, excludedIndex, $event)"
                >
                  删除
                </el-button>
              </div>
              <div class="subsidy-date-editor excluded-period-editor">
                <el-form-item
                  v-describe-field-inputs="absenceFieldDescription(excluded, index, excludedIndex, 'dates')"
                  label="非补助日期范围"
                  :class="{ 'is-error': absenceFeedback.get(excluded)?.dates }"
                >
                  <el-date-picker
                    :disabled="props.readonly || attendanceMode(group)"
                    :model-value="dateRange(excluded.startDate, excluded.endDate)"
                    type="daterange"
                    :single-panel="props.mobile"
                    popper-class="subsidy-range-popper date-range-popper"
                    :popper-options="dateRangePopperOptions"
                    :fallback-placements="['top']"
                    value-format="YYYY-MM-DD"
                    range-separator="至"
                    start-placeholder="离开日期"
                    end-placeholder="返回日期"
                    :editable="false"
                    :default-value="absenceCalendars.get(excluded)?.date"
                    :disabled-date="(date: Date) => disabledExcludedDate(group, date)"
                    :aria-label="`补助 ${index + 1} 非补助时段 ${excludedIndex + 1} 日期范围`"
                    @update:model-value="setExcludedRange(group, excluded, $event)"
                  />
                  <small v-if="(excluded.startDate || excluded.endDate) && !dateRange(excluded.startDate, excluded.endDate)">
                    {{ excluded.startDate || '离开待选' }} 至 {{ excluded.endDate || '返回待选' }}
                  </small>
                  <small
                    v-if="absenceFeedback.get(excluded)?.dates"
                    :id="absenceFieldErrorId(index, excludedIndex, 'dates')"
                    class="excluded-period__field-error"
                  >{{ absenceFeedback.get(excluded)?.dates }}</small>
                </el-form-item>
                <div
                  v-for="endpoint in excludedEndpoints"
                  :key="endpoint.key"
                  class="subsidy-endpoint"
                  role="group"
                  :aria-label="`补助 ${index + 1} 非补助时段 ${excludedIndex + 1} ${endpoint.label}`"
                >
                  <el-form-item
                    v-describe-field-inputs="absenceFieldDescription(excluded, index, excludedIndex, endpoint.timeField)"
                    :label="`${endpoint.label}时段`"
                  >
                    <div class="subsidy-endpoint-controls">
                      <el-radio-group
                        :disabled="props.readonly || attendanceMode(group)"
                        :model-value="period(excluded[endpoint.timeField])"
                        :aria-label="`补助 ${index + 1} 非补助时段 ${excludedIndex + 1} ${endpoint.label}时段`"
                        @update:model-value="setExcludedPeriod(excluded, endpoint.timeField, $event)"
                      >
                        <el-radio-button
                          value="morning"
                          :disabled="props.readonly || attendanceMode(group) || disabledExcludedPeriod(group, excluded, endpoint.timeField, excluded[endpoint.dateField], 'morning')"
                        >
                          上午
                        </el-radio-button>
                        <el-radio-button
                          value="afternoon"
                          :disabled="props.readonly || attendanceMode(group) || disabledExcludedPeriod(group, excluded, endpoint.timeField, excluded[endpoint.dateField], 'afternoon')"
                        >
                          下午
                        </el-radio-button>
                      </el-radio-group>
                    </div>
                    <small
                      v-if="absenceFeedback.get(excluded)?.[endpoint.timeField]"
                      :id="absenceFieldErrorId(index, excludedIndex, endpoint.timeField)"
                      class="excluded-period__field-error"
                    >{{ absenceFeedback.get(excluded)?.[endpoint.timeField] }}</small>
                  </el-form-item>
                </div>
              </div>
            </div>
          </section>

          <div
            v-if="group.preview"
            v-loading="group.preview.loading"
            class="subsidy-preview"
            role="status"
            :aria-busy="group.preview.loading"
            element-loading-background="var(--el-color-primary-light-9)"
          >
            <span
              v-for="(value, field) in group.preview.fields"
              :key="field"
              :class="`subsidy-preview__${field}`"
            >{{ value }}</span>
            <strong>{{ group.preview.amount }}</strong>
          </div>
        </article>

        <p
          v-if="!props.readonly && subsidyInputNotice"
          class="field-error"
        >
          {{ subsidyInputNotice }}
        </p>
        <ActionableAlert
          v-if="subsidyCalculationError"
          :message="subsidyCalculationError"
          :omit-retry-hint="!props.readonly"
          class="subsidy-calculation-error"
        >
          <template #actions>
            <el-button
              type="primary"
              link
              :disabled="props.readonly"
              :loading="expense.calculating"
              @click="expense.refreshCalculations()"
            >
              重新计算
            </el-button>
          </template>
        </ActionableAlert>
      </template>
    </el-form>
  </el-card>
</template>

<style scoped>
.reimbursement-card { transition: none; }
.subsidy-card-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.subsidy-card-header strong { display: block; line-height: 32px; }
.subsidy-card-status {
  margin: 0;
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
  line-height: 1.5;
}
.subsidy-card--compact :deep(.el-card__header) { border-bottom: 0; }
.subsidy-card--compact :deep(.el-card__body) { display: none; }

.subsidy-card-header :deep(.el-switch) {
  flex-shrink: 0;
}

.subsidy-periods-intro {
  display: grid;
  gap: 6px;
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
  line-height: 1.55;
}
.subsidy-periods-heading { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
.subsidy-periods-intro h3 {
  margin: 0;
  color: var(--el-text-color-primary);
  font-size: var(--expense-font-size-body);
}
.subsidy-category { margin: 0; }
.subsidy-help-toggle {
  flex: none;
  min-height: 32px;
  font-size: var(--expense-font-size-supporting);
}
.subsidy-help-toggle :deep(.el-icon) { margin-inline-start: 4px; }
.subsidy-help-arrow--open { transform: rotate(180deg); }
.subsidy-help-panel { max-block-size: min(55dvh, 320px); overflow-y: auto; outline: none; }
.subsidy-help-toggle--mobile { min-height: 44px; }

.subsidy-item {
  --expense-reference-color: var(--expense-reference-on-tint);
  margin-top: 16px;
  padding: 18px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 10px;
  background: var(--el-fill-color-lighter);
}

.subsidy-item__heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}

.subsidy-item__heading > div {
  min-width: 0;
}

.subsidy-item__title { display: inline-flex; align-items: baseline; gap: 8px; white-space: nowrap; }
.subsidy-item__status {
  min-inline-size: 4em;
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-meta);
}

.subsidy-item__heading.subsidy-item__heading--mobile {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
}

.subsidy-item__heading.subsidy-item__heading--mobile > span {
  margin-top: 0;
  text-align: left;
  white-space: normal;
}

.subsidy-item__heading small {
  display: block;
  margin-top: 5px;
  color: var(--expense-info-text-color);
}

.subsidy-item__heading > span {
  min-width: 0;
  color: var(--el-text-color-secondary);
  text-align: right;
  white-space: normal;
}

.subsidy-date-editor {
  display: grid;
  grid-template-columns: minmax(232px, 2fr) minmax(146px, 1fr) minmax(146px, 1fr);
  gap: 0 12px;
}
.subsidy-date-editor :deep(.el-form-item__content) { min-width: 0; }
.subsidy-date-editor :deep(.el-date-editor) { width: 100%; min-width: 0; }
.subsidy-endpoint-controls { width: 100%; min-width: 0; }
.subsidy-date-editor :deep(.el-radio-group) { display: flex; width: 100%; }
.subsidy-date-editor :deep(.el-radio-button) { flex: 1 1 0; }
.subsidy-date-editor :deep(.el-radio-button__inner) { width: 100%; padding-inline: 8px; }
.subsidy-item { container-type: inline-size; }
.subsidy-item--mobile .subsidy-date-editor { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.subsidy-item--mobile .subsidy-date-editor > :first-child { grid-column: 1 / -1; }
@container (max-width: 555px) {
  .subsidy-date-editor { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .subsidy-date-editor > :first-child { grid-column: 1 / -1; }
}

.subsidy-window-actions,
.subsidy-window-error {
  grid-column: 1 / -1;
}

.subsidy-window-actions {
  margin-top: -8px;
}

.subsidy-window-error {
  color: var(--el-color-danger);
}

.excluded-periods { margin-top: 16px; }
.excluded-periods__heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.excluded-period { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--el-border-color-light); }
.excluded-period--invalid { border-top-color: var(--el-color-danger-light-5); }
.excluded-period__title { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; min-width: 0; }
.excluded-period__issue { color: var(--el-color-danger); font-size: var(--expense-font-size-meta); }
.excluded-period__field-error {
  width: 100%;
  margin-top: 4px;
  color: var(--expense-error-text-color);
  font-size: var(--expense-font-size-meta);
  line-height: 1.4;
}
.excluded-period-editor { margin-top: 12px; row-gap: 16px; }
.excluded-period-editor :deep(.el-form-item) { margin-bottom: 0; }
.excluded-periods--mobile .excluded-periods__heading { flex-wrap: wrap; }
.subsidy-item--mobile :is(.excluded-period__title, .excluded-periods__add, .subsidy-item__heading > div) {
  scroll-margin-block: 70px calc(var(--mobile-footer-height, 80px) + 8px);
}

.subsidy-preview {
  position: relative;
  isolation: isolate;
  display: grid;
  grid-template-columns: max-content max-content minmax(0, 1fr) max-content max-content;
  grid-template-areas: 'days effective deduction rate amount';
  align-items: baseline;
  gap: 10px 20px;
  margin-top: 14px;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--el-color-primary-light-9);
}
.subsidy-preview :deep(.el-loading-mask) { border-radius: inherit; }
.subsidy-preview__days { grid-area: days; }
.subsidy-preview__effective { grid-area: effective; }
.subsidy-preview__deduction { grid-area: deduction; font-size: var(--expense-font-size-supporting); }
.subsidy-preview__rate { grid-area: rate; }
.subsidy-preview strong { grid-area: amount; margin: 0; text-align: right; overflow-wrap: anywhere; }

@container (max-width: 650px) {
  .subsidy-preview {
    grid-template-columns: minmax(0, 1fr) max-content;
    grid-template-areas: 'days rate' 'deduction deduction' 'effective amount';
    grid-auto-rows: minmax(20px, auto);
    gap: 4px 8px;
  }
  .subsidy-preview__rate { text-align: right; }
  .subsidy-item--attendance .subsidy-preview { grid-template-areas: 'days rate' 'deduction amount'; }
  .subsidy-item--attendance .subsidy-preview__effective { display: none; }
}

@container (max-width: 280px) {
  .subsidy-preview {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-auto-rows: minmax(36px, auto);
    align-items: center;
    line-height: 18px;
    overflow-wrap: anywhere;
  }
}

.field-error {
  margin: 12px 0 0;
  color: var(--el-color-danger);
}

.subsidy-calculation-error { margin-top: 16px; }

@media (min-width: 900px) {
  .subsidy-item--attendance:not(.subsidy-item--mobile) {
    display: grid;
    grid-template-columns: minmax(180px, .65fr) minmax(0, 1fr);
    column-gap: 32px;
  }

  .subsidy-item--attendance:not(.subsidy-item--mobile) > .subsidy-item__heading,
  .subsidy-item--attendance:not(.subsidy-item--mobile) > .excluded-periods,
  .subsidy-item--attendance:not(.subsidy-item--mobile) > .subsidy-preview {
    grid-column: 1 / -1;
  }

  .subsidy-item--attendance:not(.subsidy-item--mobile) > .subsidy-date-editor {
    display: block;
    align-self: start;
  }

  .subsidy-item--attendance:not(.subsidy-item--mobile) > .attendance-picker {
    margin-top: 0;
  }
}

@media (max-width: 720px) {
  .subsidy-item__heading {
    display: block;
  }

  .subsidy-item__heading > span {
    display: block;
    margin-top: 6px;
    text-align: left;
  }

}

</style>

<style scoped>
.subsidy-item--mobile .subsidy-preview { font-size: var(--expense-font-size-supporting); padding: 10px; }
.subsidy-item--mobile .subsidy-preview strong { font-size: var(--expense-font-size-emphasis); }
.subsidy-approval-dates time { white-space: nowrap; }
.subsidy-approval-dates { color: var(--el-text-color-secondary); font-size: var(--expense-font-size-supporting); line-height: 1.5; }
</style>
