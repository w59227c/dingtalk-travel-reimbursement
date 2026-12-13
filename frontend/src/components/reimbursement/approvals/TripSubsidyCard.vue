<script setup lang="ts">
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { ElMessageBox } from 'element-plus'
import { computed, ref, useId } from 'vue'
import { vDescribeFieldInputs } from '@/components/describeFieldInputs'

import ActionableAlert from '@/components/ActionableAlert.vue'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ExcludedPeriodInput, SubsidyResult, TripInput, TripType } from '@/types/expenses'
import { dateRangePopperOptions } from '@/utils/dateRangePopper'
import { adjustmentType, INCOMPLETE_SUBSIDY_PERIOD, subsidyHalfDayIndex } from '@/utils/subsidyAdjustments'
import { resetSubsidyWindow, subsidyAbsenceIssue, subsidyWindow, updateSubsidyWindow, updateSubsidyWindowRange } from '@/utils/subsidyWindow'
import { groupOverlappingSubsidyTrips, type SubsidyTripGroup } from '@/utils/subsidyTripGroups'
import { TRIP_PERIOD_TIME, tripPeriodFromTime, type TripDayPeriod } from '@/utils/tripPeriod'
import { groupAttendanceDates, pendingWorkdays, setGroupAttendanceDates } from '@/utils/attendanceDates'
import { restoreFocusAfterRowRemoval } from '@/utils/visibleAction'
import AttendanceDatesPicker from './AttendanceDatesPicker.vue'

interface SubsidyApproval {
  processInstanceId: string
  title: string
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
type AbsenceField = 'dates' | 'startTime' | 'endTime'

function absenceFieldErrorId(groupIndex: number, rowIndex: number, field: AbsenceField | 'range'): string {
  return `${absenceErrorId}-${groupIndex}-${rowIndex}-${field}`
}

async function refreshCalendar(): Promise<void> {
  await drafts.loadReimbursementOptions()
}
const subsidyGroups = computed(() => groupOverlappingSubsidyTrips(expense.subsidyTrips))
// Keep default Date references stable while the range picker is open.
const absenceCalendarStarts = computed<Map<ExcludedPeriodInput, Date | undefined>>((previous) => {
  const starts = new Map<ExcludedPeriodInput, Date | undefined>()
  for (const group of subsidyGroups.value) {
    const window = subsidyWindow(group)
    for (const absence of group.excludedPeriods.filter((item) => adjustmentType(item) === 'temporary_absence')) {
      const departureDay = absence.startDate ?? ''
      const day = parseCalendarDay(window.startDate) && parseCalendarDay(window.endDate)
        && parseCalendarDay(departureDay) && departureDay >= window.startDate && departureDay <= window.endDate
        ? departureDay : window.startDate
      const existing = previous?.get(absence)
      starts.set(absence, existing && calendarDay(existing) === day ? existing : parseCalendarDay(day))
    }
  }
  return starts
})
const absenceFeedback = computed(() => {
  const issues = new Map<ExcludedPeriodInput, Partial<Record<AbsenceField | 'range', string>>>()
  if (props.readonly) return issues
  for (const group of subsidyGroups.value) {
    for (const absence of group.excludedPeriods.filter((item) => adjustmentType(item) === 'temporary_absence')) {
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
  const hasIncompleteBoundary = subsidyGroups.value.some(group => {
    const window = subsidyWindow(group)
    return subsidyHalfDayIndex(window.startDate, window.startTime) === null
      || subsidyHalfDayIndex(window.endDate, window.endTime) === null
  })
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
        : '将清除旧稿中的出勤日期和非补助时段。请按当前审批逐项核对并填写补助。',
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
  if (!expense.includeSubsidy || !expense.calculationError || expense.itemReadinessError) return ''
  if (expense.calculationError === expense.policyInputError) return ''
  return expense.calculationError
})

const tripTypeNames: Record<TripType, string> = {
  business: '境内商务出差',
  project: '境内市外项目',
  same_city_project: '境内同市项目',
  internal: '公司内部出差',
  overseas: '境外出差',
  short_term_project: '境内市外项目出差（短期）',
  long_term_project: '境内市外项目出差（长期）',
  short_term_internal: '公司内部出差（短期）',
  long_term_internal: '公司内部出差（长期）',
  short_term_overseas: '境外商务出差（短期）',
  long_term_overseas: '境外商务出差（长期）',
}

function tripTypeName(type: TripType | null | undefined): string {
  return type ? tripTypeNames[type] : '未识别出差类别'
}

function approvalFor(item: TripInput): SubsidyApproval | undefined {
  return props.approvals.find((approval) => approval.processInstanceId === item.relatedApprovalId)
}

function period(time: string | undefined): TripDayPeriod | undefined {
  return tripPeriodFromTime(time)
}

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
  return startDate && endDate && parseCalendarDay(startDate) && parseCalendarDay(endDate) && startDate <= endDate
    ? [startDate, endDate] : null
}

function setWindowRange(group: SubsidyTripGroup, value: [string, string] | null): void {
  if (props.readonly || !value) return
  windowErrors.value[group.key] = updateSubsidyWindowRange(group, value)
}

function calendarDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function parseCalendarDay(value: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  const date = new Date(`${value}T00:00:00`)
  return Number.isFinite(date.getTime()) && calendarDay(date) === value ? date : undefined
}

function disabledDate(bounds: Pick<TripInput, 'startDate' | 'endDate'>, date: Date): boolean {
  const day = calendarDay(date)
  return !parseCalendarDay(bounds.startDate) || !parseCalendarDay(bounds.endDate)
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
    if (day && parseCalendarDay(departureDay) && day < departureDay) return true
    const departure = subsidyHalfDayIndex(absence.startDate, absence.startTime)
    if (departure !== null && candidate < departure) return true
  }
  return false
}

function disabledExcludedDate(group: SubsidyTripGroup, date: Date): boolean {
  return disabledDate(group, date) || disabledDate(subsidyWindow(group), date)
}

function addExcludedPeriod(group: SubsidyTripGroup): void {
  if (props.readonly || group.excludedPeriods.length >= 100) return
  const first = group.trips[0]!
  first.excludedPeriods ??= []
  first.excludedPeriods.push({ startDate: '', startTime: '09:00', endDate: '', endTime: '09:00' })
}

function removeExcludedPeriod(group: SubsidyTripGroup, excluded: ExcludedPeriodInput, index: number, event: MouseEvent): void {
  if (props.readonly) return
  for (const trip of group.trips) {
    trip.excludedPeriods = trip.excludedPeriods?.filter((item) => item !== excluded)
  }
  const trigger = event.currentTarget
  void restoreFocusAfterRowRemoval({
    trigger,
    list: trigger instanceof HTMLElement ? trigger.closest<HTMLElement>('.subsidy-item') : null,
    rowHeading: '.excluded-period__title',
    removedIndex: index,
    fallback: attendanceMode(group) ? '.subsidy-item__heading > div' : '.excluded-periods__add',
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

function subsidyFor(group: SubsidyTripGroup, index: number): SubsidyResult | null {
  const subsidies = expense.totals?.subsidies
  return subsidies?.find((result) => result.relatedApprovalId === group.primaryRelatedApprovalId)
    ?? subsidies?.[index]
    ?? (expense.subsidyTrips.length === 1 ? expense.totals?.subsidy ?? null : null)
}
</script>

<template>
  <el-card
    shadow="never"
    class="content-card reimbursement-card"
  >
    <template #header>
      <div class="subsidy-card-header">
        <strong>出差补助（可选）</strong>
        <el-switch
          :model-value="expense.includeSubsidy"
          :disabled="props.readonly || (!expense.includeSubsidy
            && (!props.approvals.length || !props.approvalTripType))"
          aria-label="申请出差补助"
          @update:model-value="expense.setSubsidyIncluded"
        />
      </div>
    </template>
    <details
      v-if="expense.includeSubsidy"
      class="subsidy-help"
    >
      <summary>补助计算说明</summary>
      <p v-if="subsidyGroups.some(attendanceMode)">
        市内出差按实际出勤日期计，每个选中日期计 1 天，不区分上午下午。首次按管理员维护的放假调休日历默认选择工作日，可补选加班日期或取消未出勤日期。
      </p>
      <p v-else>
        补助日期可在审批范围内调整；出发日上午计 1 天、下午计 0.5 天，返回日上午计 0.5 天、下午计 1 天，同日最多计 1 天。中途离开可添加非补助时段，各段不能重叠。
      </p>
    </details>
    <el-form
      label-position="top"
      :disabled="props.readonly"
    >
      <el-alert
        v-if="!props.approvals.length"
        title="请先关联已通过的出差审批"
        description="系统按审批日期生成补助时段；不连续时分别计算，日期重叠时自动合并。"
        type="info"
        :closable="false"
      />
      <el-alert
        v-else-if="!props.approvalTripType"
        title="未能识别关联审批的出差类别"
        description="请让管理员检查出差审批模板的类别映射后再申请补助。"
        type="warning"
        :closable="false"
      />
      <el-alert
        v-else-if="!expense.includeSubsidy"
        title="本单不申请出差补助"
        type="info"
        :closable="false"
      />

      <div v-else-if="expense.pendingAdjustmentGroups.length">
        <el-alert
          title="请核对原补助调整"
          description="原行程已分段或剩余审批可保存的调整数量不足。请重新勾选原审批，或核对后重新填写下列行程的调整。"
          type="warning"
          :closable="false"
        />
        <details
          v-for="group in expense.pendingAdjustmentGroups"
          :key="group.key"
        >
          <summary>
            原行程 {{ group.startDate }} {{ period(group.startTime) === 'afternoon' ? '下午' : '上午' }}
            至 {{ group.endDate }} {{ period(group.endTime) === 'morning' ? '上午' : '下午' }}
          </summary>
          <p
            v-for="(item, index) in group.excludedPeriods"
            :key="index"
          >
            <template v-if="item.type === 'late_departure'">
              延后出发 {{ item.endDate }} {{ item.endTime }}
            </template>
            <template v-else-if="item.type === 'early_end'">
              提前结束 {{ item.startDate }} {{ item.startTime }}
            </template>
            <template v-else>
              中途离开 {{ item.startDate }} {{ item.startTime }} 至 {{ item.endDate }} {{ item.endTime }}
            </template>
          </p>
        </details>
        <el-button
          type="primary"
          plain
          data-testid="reset-split-adjustments"
          @click="restartSubsidy"
        >
          按当前审批重新填写调整
        </el-button>
      </div>

      <div v-else-if="expense.legacySubsidyReviewRequired">
        <el-alert
          title="请先核对旧稿补助"
          description="旧行程无法对应到一张审批。请核对原记录后，按当前审批重新填写。"
          type="warning"
          :closable="false"
        />
        <p>原行程为 {{ expense.trip.startDate }} 至 {{ expense.trip.endDate }}</p>
        <details>
          <summary>查看原出勤日期和非补助时段</summary>
          <p>{{ expense.trip.attendanceDates?.join('、') ?? '尚未填写出勤日期' }}</p>
          <p v-if="expense.trip.attendanceDates?.length === 0">
            未选择任何出勤日
          </p>
          <p
            v-for="(absence, index) in expense.trip.excludedPeriods"
            :key="index"
          >
            {{ absence.startDate }} {{ absence.startTime }} 至 {{ absence.endDate }} {{ absence.endTime }}
          </p>
        </details>
        <el-button
          type="primary"
          plain
          data-testid="restart-legacy-subsidy"
          @click="restartSubsidy"
        >
          按当前审批重新填写
        </el-button>
      </div>

      <template v-else>
        <el-form-item label="补助规则">
          <el-input
            :model-value="tripTypeName(props.approvalTripType)"
            disabled
          />
        </el-form-item>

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
              <strong>补助 {{ index + 1 }}</strong>
              <p class="subsidy-approval-title">
                {{ group.trips.map((item) => approvalFor(item)?.title || '出差审批').join('、') }}
              </p>
              <small v-if="group.trips.length > 1">由 {{ group.trips.length }} 张审批合并</small>
            </div>
            <span class="subsidy-approval-dates">{{ group.trips.length > 1 ? '合并审批日期' : '审批日期' }}：<time>{{ group.startDate }}</time> 至 <time>{{ group.endDate }}</time></span>
          </div>

          <div class="subsidy-date-editor">
            <el-form-item label="补助日期范围">
              <el-date-picker
                :model-value="dateRange(subsidyWindow(group).startDate, subsidyWindow(group).endDate)"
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
              <small v-if="!dateRange(subsidyWindow(group).startDate, subsidyWindow(group).endDate)">
                {{ subsidyWindow(group).startDate || '开始待选' }} 至 {{ subsidyWindow(group).endDate || '结束待选' }}
              </small>
            </el-form-item>
            <el-form-item
              v-for="endpoint in attendanceMode(group) ? [] : subsidyEndpoints"
              :key="endpoint.key"
              :label="endpoint.periodLabel"
            >
              <el-radio-group
                :model-value="period(subsidyWindow(group)[endpoint.timeField])"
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
              v-if="group.excludedPeriods.some((item) => adjustmentType(item) !== 'temporary_absence')"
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
            :start-date="subsidyWindow(group).startDate"
            :end-date="subsidyWindow(group).endDate"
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
            v-if="!attendanceMode(group) || group.excludedPeriods.some((item) => adjustmentType(item) === 'temporary_absence')"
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
                :disabled="props.readonly || group.excludedPeriods.length >= 100"
                @click="addExcludedPeriod(group)"
              >
                添加非补助时段
              </el-button>
            </div>

            <div
              v-for="(excluded, excludedIndex) in group.excludedPeriods.filter((item) => adjustmentType(item) === 'temporary_absence')"
              :key="excludedIndex"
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
                    :default-value="absenceCalendarStarts.get(excluded)"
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
            v-if="subsidyFor(group, index) && (props.readonly || !expense.policyInputError)"
            class="subsidy-preview"
            role="status"
            aria-live="polite"
          >
            <span v-if="!props.readonly && !expense.calculationsCurrent">上次计算，待更新</span>
            <span v-if="attendanceMode(group)">出勤 {{ Number(subsidyFor(group, index)?.effectiveDays) }} 天</span>
            <span v-else>审批自然日 {{ subsidyFor(group, index)?.calendarDays }} 天</span>
            <span v-if="!attendanceMode(group) && subsidyFor(group, index)?.excludedDays !== undefined">
              原补助 {{ (Number(subsidyFor(group, index)?.effectiveDays) + Number(subsidyFor(group, index)?.excludedDays)).toFixed(1) }} 天
            </span>
            <span v-if="!attendanceMode(group) && subsidyFor(group, index)?.excludedDays !== undefined">扣除 {{ subsidyFor(group, index)?.excludedDays }} 天</span>
            <span v-if="!attendanceMode(group)">有效 {{ subsidyFor(group, index)?.effectiveDays }} 天</span>
            <span>¥{{ subsidyFor(group, index)?.dailyRate }} / 天</span>
            <strong>补助 ¥{{ subsidyFor(group, index)?.total }}</strong>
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
.subsidy-card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.subsidy-card-header :deep(.el-switch) {
  flex-shrink: 0;
}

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

.subsidy-item__heading.subsidy-item__heading--mobile {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
}

.subsidy-item__heading.subsidy-item__heading--mobile .subsidy-approval-title {
  display: -webkit-box;
  overflow: hidden;
  line-height: 1.55;
  overflow-wrap: break-word;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.subsidy-item__heading.subsidy-item__heading--mobile > span {
  margin-top: 0;
  text-align: left;
  white-space: normal;
}

.subsidy-item__heading p {
  margin: 6px 0 0;
  color: var(--el-text-color-secondary);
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

.subsidy-preview {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 20px;
  margin-top: 14px;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--el-color-primary-light-9);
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

  .subsidy-preview strong {
    width: 100%;
    margin-left: 0;
  }
}

</style>

<style scoped>
.subsidy-item--mobile .subsidy-preview { font-size: var(--expense-font-size-supporting); gap: 6px 10px; padding: 10px; }
.subsidy-item--mobile .subsidy-preview span { white-space: nowrap; }
.subsidy-item--mobile .subsidy-preview strong { width: auto; margin-left: auto; font-size: var(--expense-font-size-emphasis); }
.subsidy-help { margin-bottom: 12px; color: var(--el-text-color-secondary); font-size: var(--expense-font-size-supporting); }
.subsidy-approval-dates time { white-space: nowrap; }
.subsidy-approval-dates { color: var(--el-text-color-secondary); font-size: var(--expense-font-size-supporting); line-height: 1.5; }
</style>
