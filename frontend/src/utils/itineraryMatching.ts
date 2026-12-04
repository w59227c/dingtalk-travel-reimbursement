import { isTaxiExpense, type ExpenseItem } from '@/types/expenses'
import { isCurrentItineraryOcrResult, type ItineraryOcrResult } from '@/types/receipts'
import { receiptOcrResult, type ReimbursementDraftFile } from '@/types/reimbursements'
import { isActiveProof, needsMaterialConfirmation } from '@/utils/expenseProofs'
import { moneyToCents } from '@/utils/money'
import { expenseReviewWarnings } from './expenseReview'

interface NumberedEvidence { invoiceNumbers?: string[]; orderNumbers?: string[] }
interface SourceInvoice { item: ExpenseItem; tokens: Set<string> }
interface ItineraryEvidence { fileId: string; result: ItineraryOcrResult; tokens: Set<string> }
type ItineraryTrip = ItineraryOcrResult['trips'][number]
export interface ItineraryMatch {
  sourceFileId: string
  itineraryFileId: string
  basis: 'identifier' | 'amount_date_route'
}
export interface ItinerarySuggestion {
  sourceFileId: string
  itineraryFileId: string
  basis: 'amount_date_route' | 'amount_only'
  transportType: 'ride_hailing'
  trip?: ItineraryOcrResult['trips'][number]
  documentSummary?: { amount: string; tripCount: number; startDate: string; endDate: string }
  /** Only applied after employee confirmation, and recomputed at click time. */
  fill?: Partial<Pick<ExpenseItem, 'date' | 'displayDate' | 'description'>>
}

function identifiers(evidence: NumberedEvidence): Set<string> {
  const tokens = new Set<string>()
  for (const [kind, numbers] of [['invoice', evidence.invoiceNumbers], ['order', evidence.orderNumbers]] as const) {
    for (const number of numbers ?? []) {
      const normalized = number.trim().toUpperCase()
      if (normalized) tokens.add(`${kind}:${normalized}`)
    }
  }
  return tokens
}

function conflictingIdentifiers(left: Set<string>, right: Set<string>): boolean {
  return ['invoice:', 'order:'].some((prefix) => {
    const leftNumbers = [...left].filter((token) => token.startsWith(prefix))
    const rightNumbers = [...right].filter((token) => token.startsWith(prefix))
    return leftNumbers.length > 0 && rightNumbers.length > 0
      && !leftNumbers.some((token) => right.has(token))
  })
}

function tripDirection(descriptionText: string, trip: ItineraryTrip): 'forward' | 'unknown' | 'conflict' {
  const normalize = (value: string) => value.replace(/[\s\p{P}|｜]/gu, '').toUpperCase()
  const origin = normalize(trip.origin ?? '')
  const destination = normalize(trip.destination ?? '')
  const description = normalize(descriptionText)
  if (origin.length < 2 || destination.length < 2) return 'unknown'
  const start = description.indexOf(origin)
  const end = description.indexOf(destination)
  if (start < 0 || end < 0) return 'unknown'
  return !origin.includes(destination) && !destination.includes(origin) && end >= start + origin.length
    && start === description.lastIndexOf(origin) && end === description.lastIndexOf(destination)
    ? 'forward' : 'conflict'
}

function matchingTrip(invoice: SourceInvoice, trip: ItineraryTrip): boolean {
  const amount = moneyToCents(invoice.item.amount)
  return amount !== null && amount > 0 && moneyToCents(trip.amount ?? '') === amount
    && Boolean(invoice.item.date) && invoice.item.date === trip.date
    && !conflictingIdentifiers(invoice.tokens, identifiers(trip))
    && tripDirection(invoice.item.description, trip) === 'forward'
}

function tripsForIdentifier(source: SourceInvoice, proof: ItineraryEvidence): ItineraryTrip[] {
  const trips = proof.result.trips
  const numbered = trips.filter(trip => [...identifiers(trip)].some(token => source.tokens.has(token)))
  const candidates = numbered.length ? numbered : trips.filter(trip =>
    trips.length === 1 || matchingTrip(source, trip))
  if (candidates.length !== 1) return []
  return candidates.filter(trip => !conflictingIdentifiers(source.tokens, identifiers(trip))
    && tripDirection(source.item.description, trip) !== 'conflict')
}

export function recognizedItinerarySource(file: ReimbursementDraftFile | undefined) {
  if (file?.role !== 'EXPENSE_SOURCE' || file.status !== 'ACTIVE') return null
  const evidence = receiptOcrResult(file)
  return evidence?.status === 'recognized' && evidence.fileId === file.id ? evidence : null
}

export function matchItineraries(
  items: readonly ExpenseItem[], files: readonly ReimbursementDraftFile[],
  { includeManualAssociation = false }: { includeManualAssociation?: boolean } = {},
): ItineraryMatch[] {
  const sources: SourceInvoice[] = items.flatMap((item) => {
    const file = files.find((candidate) => candidate.id === item.sourceFileId)
    const evidence = recognizedItinerarySource(file)
    return item.sourceFileId && item.transportType === 'ride_hailing' && evidence
      ? [{ item, tokens: identifiers(evidence) }] : []
  })
  const itineraries: ItineraryEvidence[] = files.flatMap((file) => {
    const result = file.ocrResult
    if (!isActiveProof(file, 'itinerary') || (!includeManualAssociation && file.materialClassification?.manualAssociation)
      || !isCurrentItineraryOcrResult(result)
      || result.fileId !== file.id || result.status !== 'recognized' || !result.complete
      || result.processedPageCount !== result.pageCount || result.warnings.length || result.error) return []
    const tokens = identifiers(result.summary)
    for (const trip of result.trips) for (const token of identifiers(trip)) tokens.add(token)
    return [{ fileId: file.id, result, tokens }]
  })
  const matches: { match: ItineraryMatch; proof: ItineraryEvidence; trip: ItineraryTrip }[] = []
  for (const source of sources) {
    if (source.item.itineraryAutoMatchDisabled || source.item.itineraryFileIds?.length) continue
    const compatible = itineraries.filter((proof) => !conflictingIdentifiers(source.tokens, proof.tokens))
    const numbered = compatible.filter((proof) => [...source.tokens].some((token) => proof.tokens.has(token)))
    if (numbered.length) {
      const proof = numbered[0]!
      const [trip] = numbered.length === 1 ? tripsForIdentifier(source, proof) : []
      if (trip && [...source.tokens].some((token) => proof.tokens.has(token)
        && sources.filter((candidate) => candidate.tokens.has(token)).length === 1)) {
        matches.push({
          match: { sourceFileId: source.item.sourceFileId!, itineraryFileId: proof.fileId, basis: 'identifier' },
          proof, trip,
        })
      }
      continue
    }
    const routed = compatible.flatMap(proof => proof.result.trips
      .filter(trip => matchingTrip(source, trip)).map(trip => ({ proof, trip })))
    if (routed.length !== 1) continue
    const { proof, trip } = routed[0]!
    const unique = sources.filter(candidate => matchingTrip(candidate, trip)).length === 1
    if (unique) matches.push({
      match: { sourceFileId: source.item.sourceFileId!, itineraryFileId: proof.fileId, basis: 'amount_date_route' },
      proof, trip,
    })
  }
  return matches.filter(candidate => {
    const { proof, trip, match } = candidate
    const occupied = items.some(item => {
      if (!item.itineraryFileIds?.includes(proof.fileId)) return false
      const source = sources.find(entry => entry.item.id === item.id) ?? { item, tokens: new Set<string>() }
      const numbered = [...source.tokens].some(token => proof.tokens.has(token))
      const used = numbered ? tripsForIdentifier(source, proof)
        : proof.result.trips.filter(row => matchingTrip(source, row))
      return used.length !== 1 || used[0] === trip
    })
    if (occupied) return false
    // Trust a unique identifier match over a weaker route match. Equal claims
    // to the same trip must be resolved by the employee.
    return !matches.some(other => other !== candidate && other.proof === proof && other.trip === trip
      && (other.match.basis === 'identifier' || match.basis !== 'identifier'))
  }).map(candidate => candidate.match)
}

/** Proposals only: uncertain transport types still need the employee's confirmation. */
function suggestExactItineraries(items: readonly ExpenseItem[], files: readonly ReimbursementDraftFile[]): ItinerarySuggestion[] {
  const sources: SourceInvoice[] = items.flatMap((item) => {
    const file = files.find((candidate) => candidate.id === item.sourceFileId)
    const evidence = receiptOcrResult(file)
    if (!item.sourceFileId || item.category !== 'local_transport'
      || file?.role !== 'EXPENSE_SOURCE' || file.status !== 'ACTIVE' || file.ocrStatus !== 'COMPLETE'
      || evidence?.status !== 'recognized' || evidence.fileId !== file.id || evidence.error || evidence.warnings.length
      || evidence.categoryId !== 'local_transport') return []
    // Confirmed taxi lines participate in ambiguity checks, even when already linked.
    const uncertain = (!item.transportType || item.transportType === 'other')
      && (!evidence.transportType || evidence.transportType === 'other') && evidence.type === 'invoice'
    return isTaxiExpense(item) || uncertain ? [{ item, tokens: identifiers(evidence) }] : []
  })
  const proofs: ItineraryEvidence[] = files.flatMap((file) => {
    const result = file.ocrResult
    if (!isActiveProof(file, 'itinerary') || file.ocrStatus !== 'COMPLETE' || !isCurrentItineraryOcrResult(result)
      || result.fileId !== file.id || result.status !== 'recognized' || !result.complete
      || result.processedPageCount !== result.pageCount || result.pageCount < 1
      || result.warnings.length || result.error
      || (moneyToCents(result.summary.amount ?? '') ?? 0) <= 0) return []
    const tokens = identifiers(result.summary)
    for (const trip of result.trips) for (const token of identifiers(trip)) tokens.add(token)
    return [{ fileId: file.id, result, tokens }]
  })
  return sources.flatMap((source) => {
    if (isTaxiExpense(source.item) || source.item.itineraryAutoMatchDisabled || source.item.itineraryFileIds?.length) return []
    const candidates = proofs.flatMap((proof) => conflictingIdentifiers(source.tokens, proof.tokens) ? []
      : proof.result.trips.filter((trip) => matchingTrip(source, trip)).map((trip) => ({ proof, trip })))
    // One candidate trip, not just one PDF: duplicate rows in a PDF are ambiguous too.
    if (candidates.length !== 1) return []
    const { proof, trip } = candidates[0]!
    if (sources.filter((candidate) => matchingTrip(candidate, trip)
      && !conflictingIdentifiers(candidate.tokens, proof.tokens)).length !== 1) return []
    // Links are file-level today. Only reuse a linked multi-trip file when the
    // other expense can be located on exactly one different trip in that file.
    const occupied = items.some((item) => {
      if (item.id === source.item.id || !item.itineraryFileIds?.includes(proof.fileId)) return false
      const usedTrips = proof.result.trips.filter((candidate) => matchingTrip({ item, tokens: new Set() }, candidate))
      return usedTrips.length !== 1 || usedTrips[0] === trip
    })
    if (occupied) return []
    return [{
      sourceFileId: source.item.sourceFileId!, itineraryFileId: proof.fileId,
      basis: 'amount_date_route' as const, transportType: 'ride_hailing' as const,
      trip: { ...trip, invoiceNumbers: [...trip.invoiceNumbers], orderNumbers: [...trip.orderNumbers] },
    }]
  })
}

const MISSING_TRAVEL_WARNINGS = new Set([
  'INVOICE_DATE_USED_AS_OCCURRENCE', 'QR_ISSUE_DATE_USED', 'MISSING_DATE',
  'MISSING_DESCRIPTION', 'MISSING_ROUTE', 'MANUAL_REVIEW_REQUIRED',
])
const ISSUE_DATE_WARNINGS = ['INVOICE_DATE_USED_AS_OCCURRENCE', 'QR_ISSUE_DATE_USED']

/** Equal amounts are a weak hint, never an automatic link or evidence of travel. */
function suggestAmountItineraries(items: readonly ExpenseItem[], files: readonly ReimbursementDraftFile[]): ItinerarySuggestion[] {
  return items.flatMap((item): ItinerarySuggestion[] => {
    const file = files.find((candidate) => candidate.id === item.sourceFileId)
    const evidence = receiptOcrResult(file)
    const amount = moneyToCents(item.amount)
    if (!file || file.role !== 'EXPENSE_SOURCE' || file.status !== 'ACTIVE' || file.ocrStatus !== 'COMPLETE'
      || needsMaterialConfirmation(file) || !evidence || evidence.fileId !== file.id || evidence.status !== 'recognized'
      || evidence.type !== 'invoice' || evidence.error || evidence.warnings.some((warning) => !MISSING_TRAVEL_WARNINGS.has(warning))
      || item.category !== 'local_transport' || evidence.categoryId !== 'local_transport'
      || [item.transportType, evidence.transportType].some((type) => type && !['ride_hailing', 'taxi', 'other'].includes(type))
      || item.transportType === 'taxi' || item.itineraryAutoMatchDisabled || item.itineraryFileIds?.length
      || amount === null || amount <= 0 || moneyToCents(evidence.amount ?? '') !== amount) return []
    const issueDate = ISSUE_DATE_WARNINGS.some((warning) => evidence.warnings.includes(warning))
    // Do not relax contradictory, fully read travel evidence to amount-only.
    if (evidence.date && evidence.description?.trim() && !issueDate) return []
    // Count all competing local expenses, including edited, linked and warned
    // ones. Their exclusion from recommendations must not create false uniqueness.
    if (items.filter((other) => other.category === 'local_transport'
      && moneyToCents(other.amount) === amount).length !== 1) return []
    const candidates = files.filter((proof) => {
      const result = proof.ocrResult
      if (!isActiveProof(proof, 'itinerary') || proof.ocrStatus !== 'COMPLETE' || !isCurrentItineraryOcrResult(result)
        || result.fileId !== proof.id || result.status !== 'recognized' || !result.complete || result.error
        || result.warnings.length || result.pageCount < 1 || result.processedPageCount !== result.pageCount
        || moneyToCents(result.summary.amount ?? '') !== amount
        || result.trips.length < 1) return false
      const sourceTokens = identifiers(evidence)
      const amounts = result.trips.map((trip) => moneyToCents(trip.amount ?? ''))
      return amounts.every((value) => value !== null && value > 0)
        && amounts.reduce<number>((sum, value) => sum + (value ?? 0), 0) === amount
        && result.trips.every((trip) => Boolean(trip.date && trip.origin?.trim() && trip.destination?.trim())
          && !conflictingIdentifiers(sourceTokens, identifiers(trip)))
        && !conflictingIdentifiers(sourceTokens, identifiers(result.summary))
    })
    if (candidates.length !== 1) return []
    const proof = candidates[0]!
    if (items.some((other) => other.itineraryFileIds?.includes(proof.id))) return []
    const result = proof.ocrResult as ItineraryOcrResult
    if (result.trips.length > 1) {
      const dates = result.trips.map((trip) => trip.date!).sort()
      return [{ sourceFileId: file.id, itineraryFileId: proof.id, basis: 'amount_only',
        transportType: 'ride_hailing', fill: {}, documentSummary: {
          amount: result.summary.amount!, tripCount: result.trips.length,
          startDate: dates[0]!, endDate: dates[dates.length - 1]!,
        } }]
    }
    const trip = result.trips[0]!
    const fill: NonNullable<ItinerarySuggestion['fill']> = {}
    // Preserve edits: replace only an untouched invoice-date fallback or an
    // empty date, and only an empty description or the original category label.
    if (!item.dateEdited && ((!item.date && !item.displayDate) || (issueDate && item.date === evidence.date
      && (!item.displayDate || item.displayDate === evidence.date)))) {
      fill.date = trip.date!
      fill.displayDate = trip.date!
    }
    if (!item.descriptionEdited && (!item.description.trim() || (!evidence.description?.trim() && item.description.trim() === evidence.categoryName.trim()))) {
      fill.description = `${trip.origin} → ${trip.destination}`
    }
    return [{ sourceFileId: file.id, itineraryFileId: proof.id, basis: 'amount_only', transportType: 'ride_hailing', fill,
      trip: { ...trip, invoiceNumbers: [...trip.invoiceNumbers], orderNumbers: [...trip.orderNumbers] } }]
  })
}

export function suggestItineraries(items: readonly ExpenseItem[], files: readonly ReimbursementDraftFile[]): ItinerarySuggestion[] {
  const exact = suggestExactItineraries(items, files)
  return [...exact, ...suggestAmountItineraries(items, files)
    .filter((suggestion) => !exact.some((stronger) => stronger.sourceFileId === suggestion.sourceFileId))]
}

/** Kept for the hydration/confirmation call sites; OCR evidence stays immutable. */
export function itineraryConfirmationWarnings(item: ExpenseItem, files: readonly ReimbursementDraftFile[]): string[] {
  return expenseReviewWarnings(item, files)
}
