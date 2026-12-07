import type { ExpenseItem } from '@/types/expenses'
import type { MaterialEdits } from '@/types/materialDetails'
import { isItineraryOcrResult } from '@/types/receipts'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { effectiveMaterialDetails, itineraryDateText, normalizeMaterialAmount } from '@/utils/materialDetails'
import type { ItinerarySuggestion } from '@/utils/itineraryMatching'
import { proofAmountText } from '@/utils/receiptFiles'

export type ItineraryFileOption = ReturnType<typeof itineraryOptionPresentation> & { file: ReimbursementDraftFile }
type TripDetails = NonNullable<Extract<MaterialEdits, { kind: 'itinerary' }>['trips']>[number]

interface TripRoute {
  text: string
  searchText: string
  origin?: string
  destination?: string
}

interface ItineraryPresentation {
  label: string
  summary: string
  route?: TripRoute
  tripRoutes: TripRoute[]
  association: string
  searchText: string
  matchedTripSummary?: string
}

function amountLabel(amount: string | null): string {
  return proofAmountText(normalizeMaterialAmount(amount?.trim() ?? '')) || '金额未识别'
}

function describeTrip(trip: TripDetails): TripRoute {
  const origin = trip.origin || '起点未识别'
  const destination = trip.destination || '终点未识别'
  const text = `${origin} → ${destination}`
  const formattedAmount = proofAmountText(normalizeMaterialAmount(trip.amount?.trim() ?? ''))
  const searchText = [text, trip.amount, formattedAmount, trip.date, trip.time].join(' ').toLowerCase()
  return { text, searchText, origin, destination }
}

export function itineraryOptionPresentation(
  file: ReimbursementDraftFile,
  items: readonly ExpenseItem[] = [],
  suggestion?: ItinerarySuggestion,
): ItineraryPresentation {
  const result = file.ocrResult
  const raw = isItineraryOcrResult(result) && result.fileId === file.id && result.status === 'recognized' ? result : null
  const details = effectiveMaterialDetails(file)
  const linked = items.filter((item) => item.itineraryFileIds?.includes(file.id))
  const association = linked.length ? `已关联 ${linked.length} 笔费用` : '尚未关联'
  if (details?.kind !== 'itinerary' || (!raw && file.materialEdits?.kind !== 'itinerary')) {
    return {
      label: file.name, summary: '行程信息待识别', association, searchText: file.name,
      tripRoutes: [],
    }
  }
  const dates = itineraryDateText(details.startDate, details.endDate) || '日期未识别'
  const total = amountLabel(details.amount ?? null)
  const partial = raw && (!raw.complete || raw.processedPageCount !== raw.pageCount || raw.warnings.length || raw.error)
    ? ' · 信息不完整，需核对' : ''
  const trips = details.trips ?? []
  const tripCount = trips.length ? `${trips.length} 段行程` : '行程明细未识别'
  const summary = `合计 ${total} · ${dates} · ${tripCount}${partial}`
  const matchingTrip = suggestion?.itineraryFileId === file.id ? suggestion.trip : undefined
  const tripRoutes = trips.map(describeTrip)
  const route = matchingTrip ? describeTrip(matchingTrip)
    : tripRoutes[0] ?? { text: '路线未识别', searchText: '' }
  const matchedTripSummary = matchingTrip
    ? `${suggestion?.basis === 'amount_only' ? '同金额候选（需核对）' : '推荐行程'} ${amountLabel(matchingTrip.amount)} · ${matchingTrip.date || '日期未识别'}`
    : undefined
  const label = `${file.name} · ${total} · ${tripCount}`
  const searchText = [file.name, summary, route.text, ...tripRoutes.map(trip => trip.searchText), association].join(' ')
  return { label, summary, route, tripRoutes, association, searchText, matchedTripSummary }
}
