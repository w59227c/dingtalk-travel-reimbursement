import type { ExcludedPeriodInput, TripInput } from '@/types/expenses'
import { adjustmentPayload } from '@/utils/subsidyAdjustments'
import { tripPeriodFromTime } from '@/utils/tripPeriod'

export interface SubsidyTripGroup {
  key: string
  trips: TripInput[]
  startDate: string
  endDate: string
  startTime: string
  endTime: string
  excludedPeriods: ExcludedPeriodInput[]
}

export const MAX_ADJUSTMENTS_PER_APPROVAL = 100

export function findAdjustmentOwner(group: SubsidyTripGroup): TripInput | undefined {
  return group.trips.find(trip => (trip.excludedPeriods?.length ?? 0) < MAX_ADJUSTMENTS_PER_APPROVAL)
}

export function subsidyGroupSignature(group: SubsidyTripGroup): string {
  return JSON.stringify(group.trips.map(trip => [
    trip.relatedApprovalId, trip.tripType, trip.startDate, trip.endDate,
    tripPeriodFromTime(trip.startTime), tripPeriodFromTime(trip.endTime),
    trip.attendanceDates?.slice().sort(), trip.pendingAttendanceDates?.slice().sort(),
    trip.excludedPeriods?.map(adjustmentPayload) ?? [],
  ]))
}

/** When a single-day approval is one edge of a longer trip, the other
 * half-day is hidden. Keep that row within the newly chosen boundary. */
export function applyTripBoundary(row: TripInput, group: SubsidyTripGroup, field: 'startTime' | 'endTime', time: string): void {
  row[field] = time
  if (group.startDate === group.endDate || row.startDate !== row.endDate
    || tripPeriodFromTime(row.startTime) !== 'afternoon' || tripPeriodFromTime(row.endTime) !== 'morning') return
  if (field === 'startTime') row.endTime = time
  else row.startTime = time
}

/** Adjustments belong to the merged range. Their storage row may be removed
 * even when another approval still covers the employee's actual dates. */
export function carrySubsidyAdjustments(previous: readonly TripInput[], next: TripInput[]): string[] {
  const remaining = new Set(next.map(trip => trip.relatedApprovalId))
  const groups = groupOverlappingSubsidyTrips(next)
  const unresolved: string[] = []
  for (const source of groupOverlappingSubsidyTrips(previous)) {
    const halfDay = source.trips[0]?.tripType !== 'same_city_project'
      && (tripPeriodFromTime(source.startTime) === 'afternoon' || tripPeriodFromTime(source.endTime) === 'morning')
    if (!halfDay && !source.excludedPeriods.length) continue
    const originals = new Map(source.trips.map(trip => [trip.relatedApprovalId, trip]))
    const targets = groups.filter(group => group.trips.some(trip => originals.has(trip.relatedApprovalId)))
    // Removing every approval in a group removes the group itself.
    if (!targets.length) continue
    if (targets.length !== 1) {
      unresolved.push(source.key)
      continue
    }
    const target = targets[0]!
    // The UI writes half-days directly to matching boundary rows. A new or
    // reverified approval sharing that boundary must not widen the range.
    if (halfDay) {
      for (const row of target.trips) {
        const original = originals.get(row.relatedApprovalId)
        if (original?.startDate !== row.startDate && row.startDate === source.startDate && target.startDate === source.startDate) {
          applyTripBoundary(row, target, 'startTime', source.startTime)
        }
        if (original?.endDate !== row.endDate && row.endDate === source.endDate && target.endDate === source.endDate) {
          applyTripBoundary(row, target, 'endTime', source.endTime)
        }
      }
    }
    const detached = source.trips.filter(trip => !remaining.has(trip.relatedApprovalId))
      .flatMap(trip => trip.excludedPeriods ?? [])
    for (const adjustment of detached) {
      const owner = findAdjustmentOwner(target)
      if (!owner) {
        unresolved.push(source.key)
        break
      }
      owner.excludedPeriods ??= []
      owner.excludedPeriods.push({ ...adjustment })
    }
  }
  return unresolved
}

/** Group inclusive date ranges only when they overlap; adjacent ranges stay separate. */
export function groupOverlappingSubsidyTrips(
  trips: readonly TripInput[],
): SubsidyTripGroup[] {
  const ordered = [...trips].sort((left, right) =>
    left.startDate.localeCompare(right.startDate)
    || left.endDate.localeCompare(right.endDate)
    || (left.relatedApprovalId ?? '').localeCompare(right.relatedApprovalId ?? ''))
  const grouped: TripInput[][] = []
  let coveredEnd = ''
  for (const trip of ordered) {
    if (!grouped.length || trip.startDate > coveredEnd) {
      grouped.push([trip])
      coveredEnd = trip.endDate
      continue
    }
    grouped.at(-1)!.push(trip)
    if (trip.endDate > coveredEnd) coveredEnd = trip.endDate
  }
  return grouped.map((items) => {
    const startDate = items[0]!.startDate
    const endDate = items.reduce(
      (latest, item) => item.endDate > latest ? item.endDate : latest,
      items[0]!.endDate,
    )
    const startTime = items
      .filter((item) => item.startDate === startDate)
      .reduce((earliest, item) => item.startTime < earliest ? item.startTime : earliest, '23:59')
    const endTime = items
      .filter((item) => item.endDate === endDate)
      .reduce((latest, item) => item.endTime > latest ? item.endTime : latest, '00:00')
    const approvalIds = items.flatMap((item) => item.relatedApprovalId ? [item.relatedApprovalId] : [])
    return {
      key: approvalIds.join('|') || `${startDate}:${endDate}`,
      trips: items,
      startDate,
      endDate,
      startTime,
      endTime,
      excludedPeriods: items.flatMap((item) => item.excludedPeriods ?? []),
    }
  })
}
