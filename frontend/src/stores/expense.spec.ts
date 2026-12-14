import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { calculateTotals, getExpenseCategories } from '@/api/expenses'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { reimbursementDraftFixture, reimbursementFileFixture, type CalculatedDraftFixture } from '@/tests/fixtures/reimbursements'
import { expenseReviewWarnings } from '@/utils/expenseReview'
import { inputSignature } from '@/utils/reimbursementInput'
import type { OcrReceiptCandidate } from '@/types/receipts'
import type {
  ReimbursementDraft,
  ReimbursementDraftFile,
} from '@/types/reimbursements'

const MANUAL_CATEGORIES = [
  { id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true },
  { id: 'rail_fare', name: '火车票', order: 2, manualSelectable: true },
]

function durableDraft(
  items: ReimbursementDraft['input']['items'],
  dismissedOcrFileIds: string[] = [],
): CalculatedDraftFixture {
  return {
    id: 'draft-1',
    status: 'DRAFT',
    revision: 7,
    department: { id: '100', name: '测试部门' },
    templateConfigVersion: 3,
    relatedApprovalCount: 0,
    expiresAt: '2026-10-04T00:00:00Z',
    createdAt: '2026-09-04T00:00:00Z',
    updatedAt: '2026-09-04T00:01:00Z',
    lockedAt: null,
    template: {
      processCode: 'PROC-REIMBURSEMENT',
      configVersion: 3,
      schemaFingerprint: 'a'.repeat(64),
    },
    input: {
      ocrDispositionVersion: 1,
      companyValue: '北京',
      budgetCodeValue: 'DEMO-001',
      project: { mode: 'manual', text: '测试项目' },
      trip: {
        tripType: 'business',
        startDate: '2026-09-01',
        startTime: '09:00',
        endDate: '2026-09-02',
        endTime: '18:00',
      },
      items,
      dismissedOcrFileIds,
    },
    totals: {
      expenseTotal: '474.00',
      subsidyTotal: '200.00',
      totalAmount: '674.00',
      receiptCount: 2,
      uppercaseAmount: '陆佰柒拾肆元整',
      subsidy: {
        tripType: 'business',
        calendarDays: 2,
        effectiveDays: '2.0',
        dailyRate: '100.00',
        total: '200.00',
      },
    },
    relatedApprovals: [],
    relatedApprovalSummary: null,
  }
}

function durableFile(
  id: string,
  overrides: Partial<ReimbursementDraftFile & { ocrResult: OcrReceiptCandidate }> = {},
): ReimbursementDraftFile & { ocrResult: OcrReceiptCandidate } {
  return {
    id,
    name: `${id}.pdf`,
    role: 'EXPENSE_SOURCE',
    attachmentKind: 'other',
    sortOrder: 0,
    status: 'ACTIVE',
    mediaType: 'application/pdf',
    sizeBytes: 1024,
    ocrStatus: 'COMPLETE',
    ocrResult: {
      fileId: id,
      type: 'train',
      categoryId: 'rail_fare',
      categoryName: '火车票',
      date: '2026-09-01',
      description: '北京南-合肥南',
      amount: '454.00',
      receiptCount: 1,
      source: 'ocr',
      confidence: '0.93',
      warnings: [],
      status: 'recognized',
      error: null,
    },
    ...overrides,
  }
}

vi.mock('@/api/expenses', () => ({
  calculateTotals: vi.fn(),
  getExpenseCategories: vi.fn(),
}))

describe('expense store', () => {
  it.each([
    ['itinerary', 'itineraryFileIds'], ['payment_proof', 'paymentProofFileIds'],
    ['hotel_bill', 'hotelBillFileIds'], ['waybill', 'waybillFileIds'], ['other', 'receiptAttachmentFileIds'],
  ] as const)('reconciles %s without reordering or deduplicating saved references', (kind, field) => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const id = store.upsertManualItem({ category: 'local_transport', date: '2026-09-01', displayDate: '2026-09-01',
      description: '合成费用', amount: '44.89', receiptCount: 2 })
    const item = store.items.find(item => item.id === id)!
    item[field] = ['second', 'first', 'second', 'purged', 'pending', 'wrong-role', 'wrong-kind', 'missing']
    const proof = (id: string, overrides: Partial<ReimbursementDraftFile> = {}) => reimbursementFileFixture({
      id, role: 'ATTACHMENT_ONLY', attachmentKind: kind, ...overrides,
    })
    const files = [proof('first'), proof('second'), proof('purged', { status: 'PURGED' }),
      proof('pending', { materialClassification: { status: 'pending', kind: 'unknown', reason: null, pageCount: 1 } }),
      proof('wrong-role', { role: 'EXPENSE_SOURCE' }),
      proof('wrong-kind', { attachmentKind: kind === 'other' ? 'payment_proof' : 'other' })]
    store.reconcileDraftProofs(files)
    expect(item[field]).toEqual(['second', 'first', 'second'])
    const validReferences = item[field]
    store.reconcileDraftProofs(files)
    expect(item[field]).toBe(validReferences)
    expect(store.buildDraftExpenseItems()[0]).toMatchObject({ amount: '44.89', receiptCount: 2, [field]: ['second', 'first', 'second'] })
    expect(files).toHaveLength(6)
  })

  it('does not initialize absent proof fields or replace empty references while reconciling', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const id = store.upsertManualItem({ category: 'local_transport', date: '2026-09-01', displayDate: '2026-09-01',
      description: '合成费用', amount: '44.89', receiptCount: 1 })
    const item = store.items.find(item => item.id === id)!
    delete item.paymentProofFileIds
    item.receiptAttachmentFileIds = []
    const emptyReferences = item.receiptAttachmentFileIds
    store.reconcileDraftProofs([])
    expect(item.paymentProofFileIds).toBeUndefined()
    expect(item.receiptAttachmentFileIds).toBe(emptyReferences)
  })

  it.each(['edit', 'category', 'remove', 'trip-type', 'subsidy', 'reset'] as const)(
    'invalidates previously calculated totals after %s without starting a request', async change => {
      const store = useExpenseStore()
      store.categories = MANUAL_CATEGORIES
      const input = { category: 'local_transport', date: '2026-09-01', displayDate: '2026-09-01',
        description: '合成市内交通', amount: '44.89', receiptCount: 1 }
      const id = store.upsertManualItem(input)
      vi.mocked(calculateTotals).mockResolvedValue(reimbursementDraftFixture().totals)
      await store.refreshCalculations()
      expect(store.calculationsCurrent).toBe(true)
      expect(store.totals?.totalAmount).toBe('44.89')
      const requests = vi.mocked(calculateTotals).mock.calls.length

      if (change === 'edit') store.upsertManualItem({ ...input, id, amount: '50.00' })
      if (change === 'category') store.changeItemCategory(id, 'rail_fare')
      if (change === 'remove') store.removeItem(id)
      if (change === 'trip-type') store.setTripType('same_city_project')
      if (change === 'subsidy') store.setSubsidyIncluded(true)
      if (change === 'reset') store.reset()

      expect(store.totals).toBeNull()
      expect(store.calculationsCurrent).toBe(false)
      expect(calculateTotals).toHaveBeenCalledTimes(requests)
    },
  )

  it.each(['resolve', 'reject'] as const)(
    'keeps a newer calculation active when a superseded result later %s', async settlement => {
      const store = useExpenseStore()
      store.categories = MANUAL_CATEGORIES
      const input = { category: 'local_transport', date: '2026-09-01', displayDate: '2026-09-01',
        description: '合成市内交通', amount: '44.89', receiptCount: 1 }
      const id = store.upsertManualItem(input)
      const totals = reimbursementDraftFixture().totals
      let resolveOld!: (value: typeof totals) => void
      let rejectOld!: (reason: unknown) => void
      let resolveCurrent!: (value: typeof totals) => void
      const oldResult = new Promise<typeof totals>((resolve, reject) => { resolveOld = resolve; rejectOld = reject })
      const currentResult = new Promise<typeof totals>(resolve => { resolveCurrent = resolve })
      vi.mocked(calculateTotals).mockReturnValueOnce(oldResult).mockReturnValueOnce(currentResult)
      const old = store.refreshCalculations()
      store.upsertManualItem({ ...input, id, amount: '50.00' })
      const current = store.refreshCalculations()
      if (settlement === 'resolve') resolveOld(totals)
      else rejectOld(new Error('合成旧计算失败'))
      await old
      expect(store.totals).toBeNull()
      expect(store.calculating).toBe(true)
      expect(store.calculationError).toBe('')
      const updated = { ...totals, expenseTotal: '50.00', totalAmount: '50.00', uppercaseAmount: '伍拾元整' }
      resolveCurrent(updated)
      await current
      expect(store.totals).toEqual(updated)
      expect(store.calculationsCurrent).toBe(true)
      expect(store.calculating).toBe(false)
    },
  )

  it('retains valid totals when removing only a proof reference but invalidates source removal', async () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('synthetic-source')
    source.ocrResult.amount = '44.89'
    store.upsertDraftOcrItem(source)
    store.items[0]!.paymentProofFileIds = ['synthetic-proof']
    const totals = reimbursementDraftFixture().totals
    vi.mocked(calculateTotals).mockResolvedValue(totals)
    await store.refreshCalculations()
    expect(store.calculationsCurrent).toBe(true)

    store.removeDraftFileAssociation('synthetic-proof')
    expect(store.items[0]!.paymentProofFileIds).toEqual([])
    expect(store.totals).toEqual(totals)
    expect(store.calculationsCurrent).toBe(true)

    store.removeDraftFileAssociation(source.id)
    expect(store.items).toEqual([])
    expect(store.totals).toBeNull()
    expect(store.calculationsCurrent).toBe(false)
  })

  it('rejects unavailable quick categories and leaves locked snapshots unchanged', () => {
    const store = useExpenseStore()
    store.categories = [...MANUAL_CATEGORIES,
      { id: 'system-only', name: '系统生成', order: 3, manualSelectable: false }]
    const saved = durableDraft([{ category: 'rail_fare', date: null, displayDate: '', description: '待补全', amount: null, receiptCount: 1 }])
    store.hydrateFromDraft(saved, [])
    const original = store.buildDraftExpenseItems()
    for (const unavailable of ['missing', 'system-only', '']) {
      expect(() => store.changeItemCategory(store.items[0]!.id, unavailable)).toThrow('费用类别不可用')
      expect(store.buildDraftExpenseItems()).toEqual(original)
    }
    expect(store.changeItemCategory(store.items[0]!.id, 'rail_fare')).toBe(false)
    store.hydrateFromDraft({ ...saved, status: 'LOCKED' }, [])
    expect(store.changeItemCategory(store.items[0]!.id, 'local_transport')).toBe(false)
    expect(store.buildDraftExpenseItems()).toEqual(original)
  })

  it('rechecks category-dependent rail and transport state without deleting the uploaded evidence', () => {
    const store = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('synthetic-invoice')
    Object.assign(source.ocrResult, { categoryId: 'local_transport', transportType: 'ride_hailing',
      requiresItinerary: true, railType: 'unknown', warnings: ['MANUAL_REVIEW_REQUIRED'] })
    drafts.files = [source]
    store.upsertDraftOcrItem(source)
    Object.assign(store.items[0]!, { itineraryFileIds: ['synthetic-trip'], paymentProofFileIds: ['synthetic-payment'], railType: 'high_speed' })
    const id = store.items[0]!.id
    expect(store.changeItemCategory(id, 'rail_fare')).toBe(true)
    expect(store.items[0]).toMatchObject({ id, sourceFileId: source.id, source: 'ocr', category: 'rail_fare',
      transportType: 'other', requiresItinerary: false, itineraryFileIds: [], railType: 'unknown',
      paymentProofFileIds: ['synthetic-payment'], amount: '454.00', warnings: ['MANUAL_REVIEW_REQUIRED'] })
    expect(drafts.files).toEqual([source])
    expect(store.hasEmployeeEditsForOcrFile(source)).toBe(true)
  })

  it('retains observed traffic details on first subject selection and clears only inapplicable state when changed again', () => {
    const store = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = 'general'
    drafts.reimbursementOptions = {
      templateConfigVersion: 3, reimbursementProcessCode: 'PROC-EXPENSE',
      companyOptions: [], budgetCodeOptions: [], travelProfiles: [],
      subjectOptions: [
        { value: 'synthetic-traffic', label: '交通费', key: null, categoryId: 'local_transport' },
        { value: 'synthetic-hotel', label: '住宿费', key: null, categoryId: 'lodging' },
      ],
    }
    const source = durableFile('synthetic-invoice')
    Object.assign(source.ocrResult, { categoryId: 'local_transport', transportType: 'ride_hailing', requiresItinerary: true })
    drafts.files = [source]
    store.upsertDraftOcrItem(source)
    Object.assign(store.items[0]!, { itineraryFileIds: ['synthetic-trip'], paymentProofFileIds: ['synthetic-payment'] })
    const id = store.items[0]!.id
    expect(store.changeItemCategory(id, 'synthetic-traffic')).toBe(true)
    expect(store.items[0]).toMatchObject({ category: 'local_transport', subjectValue: 'synthetic-traffic',
      transportType: 'ride_hailing', requiresItinerary: true, itineraryFileIds: ['synthetic-trip'] })
    const before = store.buildDraftExpenseItems()
    expect(() => store.changeItemCategory(id, 'removed-subject')).toThrow('费用类别不可用')
    expect(store.buildDraftExpenseItems()).toEqual(before)
    expect(store.changeItemCategory(id, 'synthetic-hotel')).toBe(true)
    expect(store.items[0]).toMatchObject({ category: 'lodging', subjectValue: 'synthetic-hotel',
      transportType: 'other', requiresItinerary: false, itineraryFileIds: [], paymentProofFileIds: ['synthetic-payment'] })
    expect(drafts.files).toEqual([source])
  })

  it.each(['project', 'internal', 'overseas', 'same_city_project'] as const)('keeps locked %s totals independent of editable policy checks', async (tripType) => {
    const store = useExpenseStore()
    const draft = durableDraft([{ sourceFileId: 'historical-file', category: 'other', date: '2026-09-01',
      displayDate: '2026-09-01', description: '历史合成费用', amount: '44.89', receiptCount: 2 }])
    draft.status = 'LOCKED'
    draft.input.trip = { tripType, startDate: '2026-09-01', startTime: '09:00', endDate: '2026-09-02', endTime: '18:00',
      ...(tripType === 'same_city_project' ? { attendanceDates: ['2026-09-01', '2026-09-02'] } : {}) }
    store.attendanceCalendar = { years: [], days: {} }
    store.hydrateFromDraft(draft, [])
    expect(store.calculationsCurrent).toBe(true)
    expect(store.pendingTotalLabel).toBe('')
    expect(store.displayExpenseTotal).toBe(draft.totals.expenseTotal)
    expect(store.displayTotal).toBe(draft.totals.totalAmount)
    expect(store.displayReceiptCount).toBe(draft.totals.receiptCount)
    await store.refreshCalculations()
    expect(calculateTotals).not.toHaveBeenCalled()
    expect(store.totals).toEqual(expect.objectContaining(draft.totals))
    store.hydrateFromDraft({ ...draft, status: 'DRAFT' }, [])
    expect(store.calculationsCurrent).toBe(false)
    expect(store.pendingTotalLabel).not.toBe('')
  })

  it.each(['amount', 'receiptCount'])('does not accept old totals after editing %s while a calculation is running', async (field) => {
    const store = useExpenseStore()
    const draft = durableDraft([{ category: 'other', date: '2026-09-01', displayDate: '2026-09-01',
      description: '合成费用', amount: '44.89', receiptCount: 1 }])
    store.hydrateFromDraft(draft, [])
    let finish!: (value: typeof draft.totals) => void
    vi.mocked(calculateTotals).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const pending = store.refreshCalculations()
    if (field === 'amount') store.items[0]!.amount = '50.00'
    else store.items[0]!.receiptCount = 2
    finish(draft.totals)
    await pending
    expect(store.calculationsCurrent).toBe(false)
    expect(store.displayExpenseTotal).toBe(field === 'amount' ? '50.00' : '44.89')
    expect(store.displayReceiptCount).toBe(field === 'receiptCount' ? 2 : 1)
  })

  it('requires all effective city-subsidy years while preserving attendance and exempting locked snapshots', () => {
    const store = useExpenseStore()
    const draft = durableDraft([])
    draft.input.trip = { tripType: 'same_city_project', startDate: '2026-12-31', endDate: '2027-01-03', startTime: '09:00', endTime: '18:00', attendanceDates: ['2027-01-02'] }
    store.attendanceCalendar = { years: [2026], days: {} }
    store.hydrateFromDraft(draft, [])
    expect(store.legacySubsidyReviewRequired).toBe(true)
    expect(store.tripPayload()).toBeNull()
    draft.relatedApprovalCount = 1
    draft.relatedApprovals = [{ processInstanceId: 'city', profileKey: 'city', sourceProcessCode: 'city',
      title: '合成跨年出差', businessId: 'cross-year', startDate: draft.input.trip.startDate, endDate: draft.input.trip.endDate,
      queryWindow: { startTimeMs: 1, endTimeMs: 2 }, verifiedAt: draft.updatedAt }]
    store.hydrateFromDraft(draft, [])
    expect(store.missingCalendarYears).toEqual([2027])
    expect(store.policyInputError).toContain('2027 年')
    expect(store.tripPayload()).toBeNull()
    store.attendanceCalendar = { years: [2026, 2027], days: {} }
    expect(store.missingCalendarYears).toEqual([])
    expect(store.trip.attendanceDates).toEqual(['2027-01-02'])
    expect(store.tripPayload()?.attendanceDates).toEqual(['2027-01-02'])
    store.attendanceCalendar = { years: [], days: {} }
    store.hydrateFromDraft({ ...draft, status: 'LOCKED' }, [])
    expect(store.missingCalendarYears).toEqual([])
    store.reset(); store.hydrateFromDraft(draft, [])
    expect(store.missingCalendarYears).toEqual([2026, 2027])
    store.setSubsidyIncluded(false)
    expect(store.missingCalendarYears).toEqual([])
  })
  it('restores excluded periods independently, retains them when toggled off, and blocks incomplete calculation', async () => {
    setActivePinia(createPinia())
    const store = useExpenseStore()
    const draft = durableDraft([])
    Object.assign(draft.input.trip!, { startDate: '2026-06-30', endDate: '2026-07-07' })
    const excluded = {
      startDate: '2026-06-30', startTime: '09:00', endDate: '2026-07-02', endTime: '18:00',
    }
    draft.input.trip!.excludedPeriods = [excluded]
    store.hydrateFromDraft(draft, [])
    expect(store.tripPayload()?.excludedPeriods).toEqual([excluded])
    store.trip.excludedPeriods[0]!.startDate = '2026-07-01'
    expect(draft.input.trip!.excludedPeriods![0]!.startDate).toBe('2026-06-30')
    store.setSubsidyIncluded(false)
    expect(store.tripPayload()).toBeNull()
    store.setSubsidyIncluded(true)
    expect(store.tripPayload()?.excludedPeriods?.[0]?.startDate).toBe('2026-07-01')
    store.trip.excludedPeriods[0]!.endDate = ''
    await store.refreshCalculations()
    expect(store.calculationError).toBe('')
    expect(store.subsidyCalculationReason).toContain('请补齐每个非补助时段')
    expect(calculateTotals).not.toHaveBeenCalled()
    store.reset()
    expect(store.trip.excludedPeriods).toEqual([])
  })
  it('restores typed and legacy adjustments, including unfinished edits while subsidy is off', () => {
    setActivePinia(createPinia())
    const store = useExpenseStore()
    const draft = durableDraft([])
    const trip = { ...draft.input.trip!, startDate: '2026-07-01', endDate: '2026-07-10', excludedPeriods: [
      { type: 'late_departure' as const, endDate: '2026-07-02', endTime: '18:00' },
      { type: 'early_end' as const, startDate: '2026-07-09', startTime: '09:00' },
      { startDate: '2026-07-04', startTime: '09:00', endDate: '2026-07-06', endTime: '18:00' },
    ] }
    draft.input.trip = trip
    store.hydrateFromDraft(draft, [])
    expect(store.tripPayload()?.excludedPeriods).toEqual(trip.excludedPeriods)
    store.trip.excludedPeriods[0]!.endDate = '2026-07-03'
    expect(trip.excludedPeriods[0]!.endDate).toBe('2026-07-02')
    draft.input.trip = null
    trip.excludedPeriods[0]!.endDate = ''
    draft.input.editingState = { includeSubsidy: false, trip }
    store.hydrateFromDraft(draft, [])
    expect(store.includeSubsidy).toBe(false)
    expect(store.trip.excludedPeriods).toEqual(trip.excludedPeriods)
    store.setSubsidyIncluded(true)
    expect(store.policyInputError).toContain('请补齐')
    expect(store.tripPayload()).toBeNull()
  })

  it('creates a subsidy payload for the configured overseas category', () => {
    setActivePinia(createPinia())
    const store = useExpenseStore()
    store.setSubsidyIncluded(true)
    store.setTripType('short_term_overseas')
    store.trip.startDate = '2026-09-01'
    store.trip.endDate = '2026-09-03'
    expect(store.tripPayload()?.tripType).toBe('short_term_overseas')
    expect(store.policyInputError).toBe('')
    store.setSubsidyIncluded(false)
    expect(store.tripPayload()).toBeNull()
    expect(store.displaySubsidyTotal).toBe('0.00')
  })

  it('hydrates and resets an overseas trip without a manual total', () => {
    setActivePinia(createPinia())
    const store = useExpenseStore()
    const draft = durableDraft([])
    const trip = { ...draft.input.trip!, tripType: 'short_term_overseas' as const }
    draft.input.trip = trip
    store.hydrateFromDraft(draft, [])
    expect(store.trip.tripType).toBe('short_term_overseas')
    expect(store.tripPayload()?.tripType).toBe('short_term_overseas')
    draft.input.trip = null
    draft.input.editingState = { includeSubsidy: false, trip }
    store.hydrateFromDraft(draft, [])
    expect(store.includeSubsidy).toBe(false)
    expect(store.displaySubsidyTotal).toBe('0.00')
    store.reset()
    expect(store.trip.tripType).toBe('business')
  })
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(calculateTotals).mockReset()
    vi.mocked(getExpenseCategories).mockReset()
  })

  it('preserves a new manual row identity after a normalized same-draft department readback', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    store.hydrateFromDraft(durableDraft([]), [])
    store.upsertManualItem({ category: 'local_transport', date: '2026-09-01', displayDate: '2026-09-01',
      description: '合成手工费用', amount: '600.00', receiptCount: 1,
      originalCurrency: 'USD', originalAmount: '9007199254740993.10' })
    const originalId = store.items[0]!.id
    const saved = durableDraft(store.buildDraftExpenseItems())
    saved.department = { id: '200', name: '第二部门' }
    saved.revision += 1
    saved.input.items[0]!.amount = '600'
    saved.input.items[0]!.originalAmount = '9007199254740993.1'
    delete saved.input.items[0]!.paymentProofFileIds
    store.hydrateFromDraft(saved, [])
    expect(store.items[0]!.id).toBe(originalId)
    expect(inputSignature({ ...saved.input, items: store.buildDraftExpenseItems() })).toBe(inputSignature(saved.input))
  })

  it.each(['content', 'order', 'new-draft', 'reset'] as const)(
    'does not carry a manual upload target across %s changes', change => {
      const store = useExpenseStore()
      store.categories = MANUAL_CATEGORIES
      store.hydrateFromDraft(durableDraft([]), [])
      for (const description of ['第一笔合成费用', '第二笔合成费用']) {
        store.upsertManualItem({ category: 'local_transport', date: '2026-09-01', displayDate: '2026-09-01',
          description, amount: '600.00', receiptCount: 1 })
      }
      const originalIds = store.items.map(item => item.id)
      const saved = durableDraft(store.buildDraftExpenseItems())
      if (change === 'content') saved.input.items[0]!.amount = '601.00'
      if (change === 'order') saved.input.items.reverse()
      if (change === 'new-draft') saved.id = 'draft-2'
      if (change === 'reset') store.reset()
      store.hydrateFromDraft(saved, [])
      expect(store.items.map(item => item.id).some(id => originalIds.includes(id))).toBe(false)
    },
  )

  it('round-trips payment associations and rail evidence, clears invalid purpose links, and removes deleted proofs', () => {
    const store = useExpenseStore()
    const source = durableFile('source', { ocrResult: { ...durableFile('source').ocrResult, railType: 'regular' } })
    const itinerary = durableFile('itinerary', { role: 'ATTACHMENT_ONLY', attachmentKind: 'itinerary' })
    const payment = durableFile('payment', { role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof' })
    const row = { category: 'rail_fare', date: '2026-09-01', displayDate: '2026-09-01', description: '员工确认费用', amount: '600.00', receiptCount: 4, sourceFileId: 'source', railType: 'high_speed' as const, itineraryFileIds: ['itinerary'], paymentProofFileIds: ['payment'] }
    store.hydrateFromDraft(durableDraft([row]), [source, itinerary, payment])
    expect(store.items[0]).toMatchObject({ railType: 'regular', receiptCount: 1, itineraryFileIds: ['itinerary'], paymentProofFileIds: ['payment'] })
    expect(store.buildDraftExpenseItems()[0]).toMatchObject({ railType: 'regular', paymentProofFileIds: ['payment'] })
    store.reconcileDraftProofs([source, { ...itinerary, attachmentKind: 'payment_proof' }, payment])
    expect(store.items[0]?.itineraryFileIds).toEqual([])
    expect(store.items[0]?.paymentProofFileIds).toEqual(['payment'])
    store.removeDraftFileAssociation('payment')
    expect(store.buildDraftExpenseItems()[0]?.paymentProofFileIds).toEqual([])
  })

  it('hydrates persisted OCR lines by source file id without overwriting user edits', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const files = [
      durableFile('file-exact'),
      durableFile('file-edited', {
        sortOrder: 1,
        ocrResult: {
          ...durableFile('file-edited').ocrResult!,
          fileId: 'file-edited',
          description: 'OCR 原说明',
          amount: '20.00',
        },
      }),
    ]
    const draft = durableDraft([
      {
        sourceFileId: 'file-exact',
        category: 'rail_fare',
        date: '2026-09-01',
        displayDate: '2026-09-01',
        description: '北京南-合肥南',
        amount: '454.00',
        receiptCount: 1,
      },
      {
        sourceFileId: 'file-edited',
        category: 'rail_fare',
        date: '2026-09-02',
        displayDate: '2026-09-02',
        description: '用户修改后的说明',
        amount: '20.00',
        receiptCount: 1,
      },
    ])

    store.hydrateFromDraft(draft, files)
    store.hydrateFromDraft(draft, files)

    expect(store.manualProjectText).toBe('测试项目')
    expect(store.includeSubsidy).toBe(true)
    expect(store.trip.startDate).toBe('2026-09-01')
    expect(store.items).toHaveLength(2)
    expect(store.items[0]).toMatchObject({
      id: 'ocr-file-exact',
      source: 'ocr',
      description: '北京南-合肥南',
      confidence: '0.93',
    })
    expect(store.items[1]).toMatchObject({
      id: 'ocr-file-edited',
      source: 'ocr',
      sourceFileId: 'file-edited',
      description: '用户修改后的说明',
    })
    expect(store.items).toHaveLength(2)
    expect(store.totals?.totalAmount).toBe('674.00')
  })

  it('recovers a persisted OCR candidate that never reached the draft input', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('file-response-lost')

    store.hydrateFromDraft(durableDraft([]), [source])

    expect(store.items).toEqual([
      expect.objectContaining({
        id: 'ocr-file-response-lost',
        sourceFileId: 'file-response-lost',
        description: '北京南-合肥南',
        amount: '454.00',
      }),
    ])
    expect(store.totals).toBeNull()
    expect(store.calculationsCurrent).toBe(false)
  })


  it('does not recover a non-terminal OCR candidate', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const running = durableFile('file-running', { ocrStatus: 'RUNNING' })

    store.hydrateFromDraft(durableDraft([]), [running])

    expect(store.items).toEqual([])
  })

  it('persists an OCR-line dismissal and only revives it after explicit adoption', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('file-dismissed')
    store.upsertDraftOcrItem(source)

    store.removeItem('ocr-file-dismissed')

    expect(store.items).toEqual([])
    expect(store.dismissedOcrFileIds).toEqual(['file-dismissed'])

    store.hydrateFromDraft(durableDraft([], ['file-dismissed']), [source])
    store.hydrateFromDraft(durableDraft([], ['file-dismissed']), [source])
    expect(store.items).toEqual([])

    expect(store.upsertDraftOcrItem(source)).toBe(true)
    expect(store.items).toEqual([
      expect.objectContaining({ sourceFileId: 'file-dismissed' }),
    ])
    expect(store.dismissedOcrFileIds).toEqual([])
  })

  it('clears both an OCR item and its disposition when the source file is deleted', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const deleted = durableFile('file-deleted')
    const kept = durableFile('file-kept')
    store.upsertDraftOcrItem(deleted)
    store.upsertDraftOcrItem(kept)
    store.removeItem('ocr-file-deleted')

    store.removeDraftFileAssociation('file-deleted')

    expect(store.dismissedOcrFileIds).toEqual([])
    expect(store.items).toEqual([
      expect.objectContaining({ sourceFileId: 'file-kept' }),
    ])
  })

  it('keeps source-file provenance when an OCR line is edited and builds draft-only items', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    store.upsertDraftOcrItem(durableFile('file-edited'))

    store.upsertManualItem({
      id: 'ocr-file-edited',
      category: 'rail_fare',
      date: '2026-09-02',
      displayDate: '2026-09-02',
      description: '人工修改后的行程',
      amount: '455.00',
      receiptCount: 2,
    })

    expect(store.items[0]).toMatchObject({
      id: 'ocr-file-edited',
      source: 'ocr',
      sourceFileId: 'file-edited',
      description: '人工修改后的行程',
      amount: '455.00',
    })
    expect(store.buildDraftExpenseItems()).toEqual([expect.objectContaining({
      sourceFileId: 'file-edited',
      category: 'rail_fare',
      date: '2026-09-02',
      displayDate: '2026-09-02',
      description: '人工修改后的行程',
      amount: '455.00',
      receiptCount: 1,
      dateEdited: true,
      descriptionEdited: true,
    })])
  })

  it('preserves explicit field edits through API serialization and ignores newer OCR differences as edit evidence', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('review-date')
    source.ocrResult.warnings = ['INVOICE_DATE_USED_AS_OCCURRENCE', 'MISSING_ROUTE']
    store.upsertDraftOcrItem(source)
    store.upsertManualItem({ ...store.items[0]!, description: '人工补充用途' })
    expect(store.buildDraftExpenseItems()[0]).not.toHaveProperty('dateEdited')
    const saved = durableDraft(store.buildDraftExpenseItems())
    // The API omits false edit markers and writes explicit null optional values.
    const serialized = { ...saved.input, items: saved.input.items.map(item => ({ ...item,
      dateEdited: item.dateEdited ?? false, descriptionEdited: item.descriptionEdited ?? false,
      originalCurrency: item.originalCurrency, originalAmount: item.originalAmount })) }
    expect(inputSignature(serialized)).toBe(inputSignature(saved.input))
    const newer = structuredClone(source)
    newer.ocrResult.date = '2026-09-03'
    store.hydrateFromDraft({ ...saved, input: serialized }, [newer])
    expect(expenseReviewWarnings(store.items[0]!, [newer])).toEqual(['INVOICE_DATE_USED_AS_OCCURRENCE'])
    store.upsertManualItem({ ...store.items[0]!, date: '2026-09-02', displayDate: '2026-09-02' })
    const corrected = durableDraft(store.buildDraftExpenseItems())
    store.hydrateFromDraft(corrected, [newer])
    expect(expenseReviewWarnings(store.items[0]!, [newer])).toEqual([])
    expect(store.buildDraftExpenseItems()).toEqual(corrected.input.items)
    expect(store.hasEmployeeEditsForOcrFile(newer)).toBe(true)
  })

  it('preserves legacy receipt edits without requiring another amount confirmation', () => {
    const store = useExpenseStore()
    const source = durableFile('review-foreign')
    store.upsertDraftOcrItem(source)
    store.items[0]!.description = '人工补充用途'
    expect(store.hasEmployeeEditsForOcrFile(source)).toBe(true)
    const saved = durableDraft(store.buildDraftExpenseItems())
    const newer = structuredClone(source)
    Object.assign(newer.ocrResult, { type: 'foreign_receipt', originalCurrency: 'USD', warnings: ['FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT'] })
    const before = expenseReviewWarnings(store.items[0]!, [newer])
    expect(before).not.toContain('FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT')
    store.hydrateFromDraft(saved, [newer])
    expect(expenseReviewWarnings(store.items[0]!, [newer])).toEqual(before)
    store.items[0]!.originalCurrency = undefined
    store.items[0]!.originalDetailsEdited = true
    store.items[0]!.cnyAmountConfirmed = true
    expect(expenseReviewWarnings(store.items[0]!, [newer])).not.toContain('FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT')
    const confirmed = durableDraft(store.buildDraftExpenseItems())
    store.hydrateFromDraft(confirmed, [newer])
    expect(expenseReviewWarnings(store.items[0]!, [newer])).not.toContain('FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT')
    expect(store.items[0]!.originalCurrency).toBeUndefined()
  })

  it('does not count a normalized display-date range as an explicit occurrence-date edit', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('review-range')
    source.ocrResult.warnings = ['INVOICE_DATE_USED_AS_OCCURRENCE']
    store.upsertDraftOcrItem(source)
    const previous = store.items[0]!
    previous.displayDate = '2026-09-01 至 2026-09-02'
    store.upsertManualItem({ ...previous, displayDate: previous.date!, description: '只修正说明' })
    expect(store.items[0]!.dateEdited).toBe(false)
    expect(expenseReviewWarnings(store.items[0]!, [source])).toContain('INVOICE_DATE_USED_AS_OCCURRENCE')
  })

  it('keeps id and source for totals and draft persistence', async () => {
    vi.mocked(calculateTotals).mockResolvedValue({
      expenseTotal: '454.00',
      subsidyTotal: '0.00',
      totalAmount: '454.00',
      receiptCount: 1,
      uppercaseAmount: '肆佰伍拾肆元整',
      subsidy: null,
    })
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    store.manualProjectText = '测试项目'
    store.upsertDraftOcrItem(durableFile('file-calculation'))

    await store.refreshCalculations()

    expect(calculateTotals).toHaveBeenCalledWith(null, [expect.objectContaining({
      id: 'ocr-file-calculation',
      source: 'ocr',
      category: 'rail_fare',
      date: '2026-09-01',
      displayDate: '2026-09-01',
      description: '北京南-合肥南',
      amount: '454.00',
      receiptCount: 1,
    })])
    expect(store.buildDraftExpenseItems()[0]).toHaveProperty(
      'sourceFileId',
      'file-calculation',
    )
  })

  it('upserts durable OCR by file id so a retry never duplicates the item', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const first = durableFile('file-1')

    expect(store.upsertDraftOcrItem(first)).toBe(true)
    expect(store.upsertDraftOcrItem({
      ...first,
      ocrResult: {
        ...first.ocrResult!,
        amount: '455.00',
        confidence: '0.96',
      },
    })).toBe(true)

    expect(store.items).toEqual([
      expect.objectContaining({
        id: 'ocr-file-1',
        source: 'ocr',
        amount: '455.00',
        confidence: '0.96',
      }),
    ])
  })

  it('normalizes source invoices to one receipt while preserving manual aggregate counts', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('file-1')
    store.upsertDraftOcrItem(source)
    store.upsertManualItem({ ...store.items[0]!, receiptCount: 8 })
    expect(store.items[0]?.receiptCount).toBe(1)
    const input = store.buildDraftExpenseItems()
    input[0]!.receiptCount = 8
    store.hydrateFromDraft(durableDraft(input), [source])
    expect(store.items[0]?.receiptCount).toBe(1)
    expect(store.buildDraftExpenseItems()[0]?.receiptCount).toBe(1)
    store.upsertManualItem({
      category: 'rail_fare', date: '2026-09-01', displayDate: '2026-09-01',
      description: '手工汇总', amount: '100.00', receiptCount: 3,
    })
    expect(store.items[1]?.receiptCount).toBe(3)
    expect(store.localReceiptCount).toBe(4)
    const locked = durableDraft(input)
    locked.status = 'LOCKED'
    store.hydrateFromDraft(locked, [source])
    expect(store.items[0]?.receiptCount).toBe(8)
  })

  it('preserves manual itinerary intent across manual edits, re-recognition and draft hydration', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const file = durableFile('file-1')
    store.upsertDraftOcrItem(file)
    expect(store.items[0]?.itineraryAutoMatchDisabled).toBe(false)
    store.items[0]!.itineraryAutoMatchDisabled = true
    const item = store.items[0]!
    store.upsertManualItem({ id: item.id, category: item.category, date: item.date, displayDate: item.displayDate, description: '人工确认', amount: item.amount, receiptCount: 1 })
    expect(store.items[0]?.itineraryAutoMatchDisabled).toBe(true)
    store.upsertDraftOcrItem(file)
    expect(store.items[0]?.itineraryAutoMatchDisabled).toBe(true)
    const items = store.buildDraftExpenseItems()
    store.hydrateFromDraft(durableDraft(items), [file])
    expect(store.buildDraftExpenseItems()[0]?.itineraryAutoMatchDisabled).toBe(true)
  })

  it('keeps foreign original amounts separate from RMB and preserves explicit confirmation after reload', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('foreign-file')
    source.ocrResult = {
      ...source.ocrResult!, type: 'foreign_receipt', amount: '97600000.00',
      originalAmount: '97600000.00', originalCurrency: 'VND',
      warnings: ['FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT'],
    }
    store.upsertDraftOcrItem(source)
    expect(store.items[0]).toMatchObject({ amount: '97600000.00', originalAmount: '97600000.00', originalCurrency: 'VND', cnyAmountConfirmed: false })
    store.items[0]!.amount = '27800.00'
    store.items[0]!.originalCurrency = 'USD'
    store.items[0]!.originalAmount = undefined
    store.items[0]!.originalDetailsEdited = true
    store.items[0]!.cnyAmountConfirmed = true
    const input = store.buildDraftExpenseItems()
    store.hydrateFromDraft(durableDraft(input), [source])
    expect(store.items[0]).toMatchObject({
      amount: '27800.00',
      originalCurrency: 'USD',
      originalDetailsEdited: true,
      cnyAmountConfirmed: true,
    })
    expect(store.items[0]?.originalAmount).toBeUndefined()
  })

  it('preserves corrected foreign details from a legacy draft without an edit marker', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('legacy-foreign-file')
    source.ocrResult = {
      ...source.ocrResult!, type: 'foreign_receipt', amount: '97600000.00',
      originalAmount: '97600000.00', originalCurrency: 'VND',
      warnings: ['FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT'],
    }
    store.upsertDraftOcrItem(source)
    const legacyItem = store.buildDraftExpenseItems()[0]!
    delete legacyItem.originalDetailsEdited
    legacyItem.originalCurrency = 'USD'
    legacyItem.originalAmount = '123.45'

    store.hydrateFromDraft(durableDraft([legacyItem]), [source])

    expect(store.items[0]).toMatchObject({
      originalCurrency: 'USD',
      originalAmount: '123.45',
      originalDetailsEdited: true,
    })
    expect(store.buildDraftExpenseItems()[0]?.originalDetailsEdited).toBe(true)
  })

  it('uses the stored OCR amount without relying on its currency metadata', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('unknown-currency')
    source.ocrResult = { ...source.ocrResult!, type: 'foreign_receipt', originalCurrency: null, amount: '100.00' }
    store.upsertDraftOcrItem(source)
    expect(store.items[0]).toMatchObject({ amount: '100.00', cnyAmountConfirmed: false })
    expect(store.items[0]?.warnings).not.toContain('FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT')
  })

  it('uses the category name as a valid description when OCR has no description', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('local-transport-fallback')
    source.ocrResult = {
      ...source.ocrResult!,
      type: 'taxi',
      categoryId: 'local_transport',
      categoryName: '市内交通费',
      description: null,
      transportType: 'taxi',
      requiresItinerary: false,
    }

    store.upsertDraftOcrItem(source)

    expect(store.items[0]).toMatchObject({
      category: 'local_transport',
      description: '市内交通费',
    })
    expect(store.items[0]?.warnings).not.toContain('MISSING_DESCRIPTION')
  })

  it('preserves an employee transport-type correction when OCR evidence is hydrated', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('corrected-transport')
    source.ocrResult = {
      ...source.ocrResult!,
      type: 'taxi',
      categoryId: 'local_transport',
      categoryName: '市内交通费',
      transportType: 'ride_hailing',
      requiresItinerary: true,
    }
    const draft = durableDraft([{
      sourceFileId: source.id,
      category: 'local_transport',
      date: '2026-09-01',
      displayDate: '2026-09-01',
      description: '市内交通费',
      amount: '44.89',
      receiptCount: 1,
      transportType: 'taxi',
      requiresItinerary: false,
    }])

    store.hydrateFromDraft(draft, [source])

    expect(store.items[0]).toMatchObject({
      transportType: 'taxi',
      requiresItinerary: false,
    })
  })

  it.each([
    { transportType: 'other' as const, requiresItinerary: true, expectedType: 'other', expectedRequired: false },
    { transportType: undefined, requiresItinerary: true, expectedType: 'ride_hailing', expectedRequired: true },
  ])('normalizes legacy itinerary state at hydration (%j)', ({ transportType, requiresItinerary, expectedType, expectedRequired }) => {
    const store = useExpenseStore()
    const current = durableDraft([{
      category: 'local_transport',
      date: '2026-09-01',
      displayDate: '2026-09-01',
      description: '市内交通费',
      amount: '20.00',
      receiptCount: 1,
      transportType,
      requiresItinerary,
    }])

    store.hydrateFromDraft(current, [])

    expect(store.items[0]).toMatchObject({
      transportType: expectedType,
      requiresItinerary: expectedRequired,
    })
    expect(store.buildDraftExpenseItems()[0]).toMatchObject({
      transportType: expectedType,
      requiresItinerary: expectedRequired,
    })
  })

  it('repairs a blank persisted description from the recognized category fallback', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('blank-persisted-description')
    source.ocrResult = {
      ...source.ocrResult!,
      categoryId: 'local_transport',
      categoryName: '市内交通费',
      description: null,
      transportType: 'taxi',
      requiresItinerary: false,
    }
    const draft = durableDraft([{
      sourceFileId: source.id,
      category: 'local_transport',
      date: '2026-09-01',
      displayDate: '2026-09-01',
      description: '   ',
      amount: '44.89',
      receiptCount: 1,
      transportType: 'taxi',
      requiresItinerary: false,
    }])

    store.hydrateFromDraft(draft, [source])

    expect(store.items[0]).toMatchObject({ description: '市内交通费' })
    expect(store.items[0]?.warnings).not.toContain('MISSING_DESCRIPTION')
  })

  it('preserves proof links through OCR retry and clears them when the proof file is deleted', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const source = durableFile('ride-source')
    source.ocrResult = { ...source.ocrResult!, transportType: 'ride_hailing', requiresItinerary: true }
    store.upsertDraftOcrItem(source)
    store.items[0]!.itineraryFileIds = ['itinerary-file']
    store.upsertDraftOcrItem(source)
    expect(store.buildDraftExpenseItems()[0]).toMatchObject({ requiresItinerary: true, itineraryFileIds: ['itinerary-file'] })
    store.removeDraftFileAssociation('itinerary-file')
    expect(store.items[0]?.itineraryFileIds).toEqual([])
    expect(store.items[0]?.requiresItinerary).toBe(true)
  })

  it('keeps integer-cent totals exact and supports item CRUD', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const firstId = store.upsertManualItem({
      category: 'local_transport',
      date: '2026-07-01',
      displayDate: '2026-07-01',
      description: '市内交通',
      amount: '44.89',
      receiptCount: 4,
    })
    store.upsertManualItem({
      category: 'rail_fare',
      date: '2026-06-30',
      displayDate: '2026-06-30',
      description: '北京南-合肥南',
      amount: '454',
      receiptCount: 1,
    })
    store.upsertManualItem({
      id: firstId,
      category: 'local_transport',
      date: '2026-07-01',
      displayDate: '2026-07-01',
      description: '修改后的市内交通',
      amount: '44.89',
      receiptCount: 5,
    })

    expect(store.items).toHaveLength(2)
    expect(store.displayExpenseTotal).toBe('498.89')
    expect(store.localReceiptCount).toBe(6)
    store.removeItem(firstId)
    expect(store.displayExpenseTotal).toBe('454.00')
    expect(store.localReceiptCount).toBe(1)
  })

  it('uses the server-provided technical item limit', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    store.setExpenseItemLimit(2)
    for (let index = 0; index < 2; index += 1) {
      store.upsertManualItem({
        category: 'local_transport',
        date: '2026-07-01',
        displayDate: '2026-07-01',
        description: `费用 ${index}`,
        amount: '1.00',
        receiptCount: 1,
      })
    }

    expect(store.maxExpenseItems).toBe(2)
    expect(() => store.upsertManualItem({
      category: 'local_transport',
      date: '2026-07-01',
      displayDate: '2026-07-01',
      description: '超限费用',
      amount: '1.00',
      receiptCount: 1,
    })).toThrow('当前最多添加 2 条票据费用明细')
  })

  it('exposes items in stable occurrence-date order without changing entry order', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    const entered = [
      ['2026-07-08', '同日先录入'],
      ['2026-06-30', '最早发生'],
      ['2026-07-08', '同日后录入'],
      ['2026-07-07', '中间发生'],
    ] as const
    for (const [date, description] of entered) {
      store.upsertManualItem({
        category: 'rail_fare',
        date,
        displayDate: date,
        description,
        amount: '1.00',
        receiptCount: 1,
      })
    }

    expect(store.items.map((item) => item.description)).toEqual(entered.map((item) => item[1]))
    expect(store.sortedItems.map((item) => item.description)).toEqual([
      '最早发生',
      '中间发生',
      '同日先录入',
      '同日后录入',
    ])
  })

  it('automatically calculates normal trips and only requires same-city confirmation', () => {
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    store.setSubsidyIncluded(true)
    Object.assign(store.trip, {
      startDate: '2026-06-30',
      startTime: '09:00',
      endDate: '2026-07-07',
      endTime: '18:00',
    })
    expect(store.tripPayload()).toEqual({
      tripType: 'business',
      startDate: '2026-06-30',
      startTime: '09:00',
      endDate: '2026-07-07',
      endTime: '18:00',
    })

    store.setTripType('long_term_project')
    Object.assign(store.trip, {
      startDate: '2026-06-01',
      endDate: '2026-07-01',
    })
    expect(store.projectCalendarDays).toBe(31)
    expect(store.projectPolicyType).toBe('long_term_project')
    expect(store.tripPayload()).toMatchObject({
      tripType: 'long_term_project',
    })

    Object.assign(store.trip, {
      startDate: '2026-06-01',
      endDate: '2026-06-30',
    })
    expect(store.projectCalendarDays).toBe(30)
    expect(store.projectPolicyType).toBe('long_term_project')

    store.setTripType('long_term_internal')
    expect(store.tripPayload()).toMatchObject({
      tripType: 'long_term_internal',
    })

    store.attendanceCalendar = { years: [2026], days: {} }
    store.setTripType('same_city_project')
    expect(store.tripPayload()).toBeNull()
    expect(store.policyInputError).toContain('出勤日期')
    store.trip.attendanceDates = ['2026-06-01']
    expect(store.tripPayload()).toMatchObject({ tripType: 'same_city_project', policyConfirmed: false })
    expect(store.policyInputError).toBe('')
    store.trip.policyConfirmed = true
    expect(store.tripPayload()).toMatchObject({ tripType: 'same_city_project', policyConfirmed: true })
    expect(store.policyInputError).toBe('')
  })

  it.each([
    ['11:59', '09:00', '09:00', '09:00'],
    ['18:00', '12:00', '18:00', '18:00'],
    ['11:59', '12:00', '09:00', '18:00'],
    ['12:00', '11:59', '18:00', '09:00'],
  ])('normalizes exact %s–%s to half-day times without changing editing values', (start, end, expectedStart, expectedEnd) => {
    const store = useExpenseStore()
    store.setSubsidyIncluded(true)
    Object.assign(store.trip, {
      startDate: '2026-06-30', endDate: '2026-06-30', startTime: start, endTime: end,
    })
    expect(store.tripPayload()).toMatchObject({ startTime: expectedStart, endTime: expectedEnd })
    expect(store.trip.startTime).toBe(start)
    expect(store.trip.endTime).toBe(end)
  })

  it('does not build a payload from non-exact time strings', () => {
    const store = useExpenseStore()
    store.setSubsidyIncluded(true)
    Object.assign(store.trip, {
      startDate: '2026-06-30',
      endDate: '2026-07-07',
      startTime: '9:00',
      endTime: '18:00',
    })
    expect(store.tripPayload()).toBeNull()
    store.trip.startTime = '09:00:00'
    expect(store.tripPayload()).toBeNull()
  })

  it('reconciles the summary with server values and reset removes current form data', async () => {
    vi.mocked(calculateTotals).mockResolvedValue({
      expenseTotal: '44.89',
      subsidyTotal: '800.00',
      totalAmount: '844.89',
      receiptCount: 4,
      uppercaseAmount: '捌佰肆拾肆元捌角玖分',
      subsidy: {
        tripType: 'business',
        calendarDays: 8,
        effectiveDays: '8.0',
        dailyRate: '100.00',
        total: '800.00',
      },
    })
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    store.setSubsidyIncluded(true)
    Object.assign(store.trip, {
      startDate: '2026-06-30',
      endDate: '2026-07-07',
    })
    store.manualProjectText = '临时项目'
    store.upsertManualItem({
      category: 'local_transport',
      date: '2026-07-01',
      displayDate: '2026-07-01',
      description: '市内交通',
      amount: '44.89',
      receiptCount: 4,
    })
    await store.refreshCalculations()
    expect(store.displayTotal).toBe('844.89')
    expect(store.displayReceiptCount).toBe(4)
    expect(store.totals?.uppercaseAmount).toBe('捌佰肆拾肆元捌角玖分')

    store.reset()
    expect(store.items).toEqual([])
    expect(store.includeSubsidy).toBe(false)
    expect(store.manualProjectText).toBe('')
    expect(store.trip.startDate).toBe('')
    expect(store.totals).toBeNull()
  })

  it('surfaces category loading failure and blocks manual items until retry succeeds', async () => {
    vi.mocked(getExpenseCategories).mockRejectedValueOnce(new Error('network failed'))
    const store = useExpenseStore()

    await expect(store.loadCategories()).resolves.toBe(false)
    expect(store.categoryLoadError).toContain('费用类别加载失败')
    expect(store.manualCategories).toEqual([])
    expect(() => store.upsertManualItem({
      category: 'local_transport',
      date: '2026-07-01',
      displayDate: '2026-07-01',
      description: '市内交通',
      amount: '44.89',
      receiptCount: 1,
    })).toThrow('费用类别不可用')

    vi.mocked(getExpenseCategories).mockResolvedValueOnce(MANUAL_CATEGORIES)
    await expect(store.loadCategories(true)).resolves.toBe(true)
    expect(store.categoryLoadError).toBe('')
    expect(store.manualCategories).toHaveLength(2)
  })


  it('keeps a completed subsidy calculation when unchanged approvals are synchronized again', async () => {
    vi.mocked(calculateTotals).mockResolvedValue({
      expenseTotal: '44.89',
      subsidyTotal: '800.00',
      totalAmount: '844.89',
      receiptCount: 1,
      uppercaseAmount: '捌佰肆拾肆元捌角玖分',
      subsidy: null,
      subsidies: [
        {
          relatedApprovalId: 'approval-1',
          tripType: 'business',
          calendarDays: 4,
          effectiveDays: '4.0',
          dailyRate: '100.00',
          total: '400.00',
        },
        {
          relatedApprovalId: 'approval-2',
          tripType: 'business',
          calendarDays: 4,
          effectiveDays: '4.0',
          dailyRate: '100.00',
          total: '400.00',
        },
      ],
    })
    const approvals = [
      { processInstanceId: 'approval-1', startDate: '2026-06-30', endDate: '2026-07-03' },
      { processInstanceId: 'approval-2', startDate: '2026-07-04', endDate: '2026-07-07' },
    ]
    const store = useExpenseStore()
    store.categories = MANUAL_CATEGORIES
    store.manualProjectText = 'P-007 测试项目'
    store.syncSubsidyApprovals(approvals)
    store.setSubsidyIncluded(true)
    store.upsertManualItem({
      category: 'local_transport',
      date: '2026-07-01',
      displayDate: '2026-07-01',
      description: '市内交通',
      amount: '44.89',
      receiptCount: 1,
    })
    await store.refreshCalculations()

    expect(store.calculationsCurrent).toBe(true)
    store.syncSubsidyApprovals(approvals.map((approval) => ({ ...approval })))

    expect(store.calculationsCurrent).toBe(true)
    expect(store.displaySubsidyTotal).toBe('800.00')
  })

})
