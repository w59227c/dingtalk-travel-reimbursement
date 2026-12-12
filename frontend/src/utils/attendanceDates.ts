import type { SubsidyTripGroup } from '@/utils/subsidyTripGroups'
import type { AttendanceCalendar } from '@/types/attendance'
import type { TripInput } from '@/types/expenses'
import { adjustmentType } from '@/utils/subsidyAdjustments'
import { subsidyWindow } from '@/utils/subsidyWindow'

export const MAX_ATTENDANCE_DATES = 3660

export function attendanceDate(day: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
  const date = new Date(`${day}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day ? date : null
}

function attendanceRange(start: string, end: string, workdaysOnly?: AttendanceCalendar): string[] {
  const first = attendanceDate(start), last = attendanceDate(end)
  if (!first || !last || first > last || (last.getTime() - first.getTime()) / 86_400_000 >= MAX_ATTENDANCE_DATES) return []
  const dates: string[] = []
  for (let day = first.getTime(); day <= last.getTime(); day += 86_400_000) {
    const date = new Date(day)
    const key = date.toISOString().slice(0, 10)
    if (!workdaysOnly || (workdaysOnly.days[key]?.working ?? (date.getUTCDay() !== 0 && date.getUTCDay() !== 6))) dates.push(key)
  }
  return dates
}

export function defaultAttendanceDates(start: string, end: string, calendar?: AttendanceCalendar): string[] {
  if (!calendar || missingAttendanceYears(start, end, calendar).length) return []
  return attendanceRange(start, end, calendar)
}

export function missingAttendanceYears(start: string, end: string, calendar?: AttendanceCalendar): number[] {
  const first = attendanceDate(start), last = attendanceDate(end)
  if (!first || !last || first > last) return []
  return Array.from({ length: last.getUTCFullYear() - first.getUTCFullYear() + 1 }, (_, i) => first.getUTCFullYear() + i)
    .filter((year) => !calendar?.years.includes(year))
}

function covers(trip: TripInput, day: string): boolean {
  return trip.startDate <= day && day <= trip.endDate
}

function hasAttendanceChoice(trips: readonly TripInput[]) {
  const confirmed = trips.filter(trip => trip.attendanceDates !== undefined)
    .map(trip => ({ trip, pending: new Set(trip.pendingAttendanceDates) }))
  return (day: string) => confirmed.some(({ trip, pending }) => covers(trip, day) && !pending.has(day))
}

/** Initialize only newly covered days. An unchecked day inside an existing
 * approval is as much an employee choice as a checked day. */
export function syncCityAttendance(
  previous: readonly TripInput[],
  next: TripInput[],
  calendar?: AttendanceCalendar,
): void {
  const oldIds = new Set(previous.map(item => item.relatedApprovalId))
  const nextIds = new Set(next.map(item => item.relatedApprovalId))
  const retained = previous.filter(item => nextIds.has(item.relatedApprovalId))
  const alreadyCovered = (day: string) => retained.some(prior => covers(prior, day))
  const alreadyConfirmed = hasAttendanceChoice(retained)
  for (const item of next) {
    if (oldIds.has(item.relatedApprovalId)) continue
    if (missingAttendanceYears(item.startDate, item.endDate, calendar).length) continue
    // An approval with a complete calendar can overlap an earlier, unconfirmed
    // cross-year range. The overlap stays pending even if the first is removed.
    if (retained.some(needsAttendanceChoice)) {
      const days = attendanceRange(item.startDate, item.endDate)
      const pending = days.filter(day => alreadyCovered(day) && !alreadyConfirmed(day))
      if (pending.length === days.length) continue
      if (pending.length) item.pendingAttendanceDates = pending
    }
    item.attendanceDates = defaultAttendanceDates(item.startDate, item.endDate, calendar)
      .filter(day => !alreadyCovered(day))
  }
  const removed = previous.filter(item => !nextIds.has(item.relatedApprovalId))
  if (!removed.length) return
  // A retained approval can have a missing calendar. Carry over both checked
  // and unchecked shared days without treating the rest as zero attendance.
  const confirmed = hasAttendanceChoice(removed)
  for (const item of next) {
    if (!oldIds.has(item.relatedApprovalId)) continue
    const pending = item.attendanceDates === undefined
      ? attendanceRange(item.startDate, item.endDate) : item.pendingAttendanceDates
    if (!pending?.some(confirmed)) continue
    item.attendanceDates ??= []
    const remaining = pending.filter(day => !confirmed(day))
    if (remaining.length) item.pendingAttendanceDates = remaining
    else delete item.pendingAttendanceDates
  }
  const selected = new Set(next.flatMap(item => item.attendanceDates ?? []))
  for (const item of removed) {
    for (const day of item.attendanceDates ?? []) {
      if (selected.has(day)) continue
      const owner = next.find(row => oldIds.has(row.relatedApprovalId) && covers(row, day))
      if (!owner?.attendanceDates) continue
      owner.attendanceDates.push(day)
      selected.add(day)
    }
  }
}

export function groupAttendanceDates(group: SubsidyTripGroup): string[] | undefined {
  if (group.trips.every(trip => trip.attendanceDates === undefined)) return undefined
  return [...new Set(group.trips.flatMap((trip) => trip.attendanceDates ?? []))].sort()
}

function needsAttendanceChoice(trip: TripInput): boolean {
  return trip.attendanceDates === undefined || Boolean(trip.pendingAttendanceDates?.length)
}

export function pendingWorkdays(group: SubsidyTripGroup, calendar?: AttendanceCalendar): string[] | undefined {
  if (!group.trips.some(needsAttendanceChoice)) return undefined
  const { startDate, endDate } = subsidyWindow(group)
  const confirmed = hasAttendanceChoice(group.trips)
  return defaultAttendanceDates(startDate, endDate, calendar).filter(day => !confirmed(day))
}

export function setGroupAttendanceDates(group: SubsidyTripGroup, dates: readonly string[]): void {
  for (const trip of group.trips) {
    trip.attendanceDates = []
    delete trip.pendingAttendanceDates
    trip.confirmedEffectiveDays = undefined
    trip.noSubsidyException = false
  }
  for (const day of [...new Set(dates)].sort()) {
    const owner = group.trips.find((trip) => day >= trip.startDate && day <= trip.endDate) ?? group.trips[0]!
    owner.attendanceDates!.push(day)
  }
}

export function attendanceInputError(group: SubsidyTripGroup, calendar?: AttendanceCalendar): string {
  const window = subsidyWindow(group)
  const start = attendanceDate(window.startDate), end = attendanceDate(window.endDate)
  if (!start || !end || start > end) return '请填写有效的补助日期范围'
  const missing = missingAttendanceYears(window.startDate, window.endDate, calendar)
  if (missing.length) return `${missing.join('、')} 年节假日与调休安排尚未完整维护，请联系管理员维护后重新检查`
  if ((end.getTime() - start.getTime()) / 86_400_000 >= MAX_ATTENDANCE_DATES) return '出勤范围过长，请缩小补助日期范围'
  if (group.excludedPeriods.some((item) => adjustmentType(item) === 'temporary_absence')) return '请核对并逐项删除市内出差的旧非补助时段，改用出勤日期'
  const dates = groupAttendanceDates(group)
  if (dates === undefined || group.trips.some(needsAttendanceChoice)) return '请核对并选择市内出差的出勤日期'
  if (dates.length > MAX_ATTENDANCE_DATES) return '出勤日期数量超出限制'
  for (const trip of group.trips) {
    if (new Set(trip.attendanceDates).size !== trip.attendanceDates!.length) return '出勤日期重复，请重新勾选对应日期'
    if (trip.attendanceDates!.some((day) => !attendanceDate(day) || day < trip.startDate || day > trip.endDate)) return '出勤日期必须位于所属审批日期内，请取消标记日期'
  }
  if (dates.some((day) => day < window.startDate || day > window.endDate)) return '已选出勤日期超出当前补助范围，请逐项取消或调整范围'
  return ''
}
