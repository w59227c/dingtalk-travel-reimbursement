import {
  baseInput, linkedApproval, mountView, options, selection, server, setupReimburseViewTest,
  TravelApprovalSelectorStub, visibleButton,
} from './ReimburseView.test-support'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { ElMessageBox } from 'element-plus'
import { describe, expect, it, vi } from 'vitest'
import { getOaReimbursementOptions, replaceReimbursementRelatedApprovals, updateReimbursementDraft } from '@/api/reimbursements'
import { reimbursementDraftFixture } from '@/tests/fixtures/reimbursements'
import type { ReimbursementDraftInput, ReimbursementRelatedApproval } from '@/types/reimbursements'

function cityCalendar(years: number[]) {
  const catalog = { ...structuredClone(options), attendanceCalendar: { years, days: {} } }
  catalog.travelProfiles[0]!.travelTypeOption = { value: 'city', label: '境内市内项目出差（长/短期）', key: null }
  vi.mocked(getOaReimbursementOptions).mockResolvedValue(catalog)
}

async function open(mobile: boolean) {
  const view = await mountView(undefined, false, mobile, false, false, true)
  if (mobile) await view.wrapper.findAll('.mobile-step-nav button')[1]!.trigger('click')
  return view
}

async function autosave() {
  await flushPromises()
  await vi.advanceTimersByTimeAsync(1000)
  await flushPromises()
}

async function select(wrapper: VueWrapper, approvals: ReimbursementRelatedApproval[]) {
  vi.mocked(replaceReimbursementRelatedApprovals).mockImplementationOnce(async (_id, revision) => {
    server.draft = { ...server.draft, revision: revision + 1, relatedApprovalCount: approvals.length,
      relatedApprovals: approvals, input: { ...server.draft.input, companyValue: '北京',
        budgetCodeValue: 'DEMO-001', accountingSourceVerified: true } }
    return server.draft
  })
  wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue',
    approvals.map(row => ({ ...selection, processInstanceId: row.processInstanceId })))
  await autosave()
}

describe('subsidies across approval changes', () => {
  setupReimburseViewTest()

  it.each([false, true].flatMap(mobile => ['start', 'end'].map(edge => ({ mobile, edge }))))(
    'keeps a one-day approval valid when editing a merged $edge, mobile=$mobile',
    async ({ mobile, edge }) => {
      vi.useFakeTimers()
      const span = { ...linkedApproval, subsidyTripType: 'business' as const, startDate: '2026-09-01', endDate: '2026-09-03' }
      const first = edge === 'start'
      const date = first ? span.startDate : span.endDate
      const single = { ...span, processInstanceId: 'single', startDate: date, endDate: date }
      const { wrapper } = await open(mobile)
      try {
        await select(wrapper, [single])
        await wrapper.get('[aria-label="申请出差补助"]').trigger('click')
        const departure = '[aria-label="补助 1 出发时段"] input[value="afternoon"]'
        const arrival = '[aria-label="补助 1 返回时段"] input[value="morning"]'
        await wrapper.get(first ? arrival : departure).setValue()
        await autosave()
        await select(wrapper, [single, span])
        await wrapper.get(first ? departure : arrival).setValue()
        await autosave()
        const time = first ? '18:00' : '09:00'
        const trips = server.draft.input.trips
        expect(trips?.find(row => row.relatedApprovalId === 'single'))
          .toMatchObject({ startTime: time, endTime: time })
        expect(trips?.find(row => row.relatedApprovalId === span.processInstanceId))
          .toMatchObject({ startTime: time, endTime: time })
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['aa-first', 'zz-last'].map(id => ({ mobile, id }))))(
    'preserves both selected half-days through adding, removing and reopening identical dates, mobile=$mobile id=$id',
    async ({ mobile, id }) => {
      vi.useFakeTimers()
      const first = { ...linkedApproval, subsidyTripType: 'business' as const, startDate: '2026-09-01', endDate: '2026-09-03' }
      const second = { ...first, processInstanceId: id }
      const expected = { startTime: '18:00', endTime: '09:00' }
      const initial = await open(mobile)
      try {
        const { wrapper } = initial
        await select(wrapper, [first])
        await wrapper.get('[aria-label="申请出差补助"]').trigger('click')
        await autosave()
        await wrapper.get('[aria-label="补助 1 出发时段"] input[value="afternoon"]').setValue()
        await wrapper.get('[aria-label="补助 1 返回时段"] input[value="morning"]').setValue()
        await autosave()
        expect(server.draft.input.trips).toMatchObject([expected])
        await select(wrapper, [first, second])
        expect(server.draft.input.trips).toMatchObject([expected, expected])
        await select(wrapper, [second])
        expect(server.draft.input.trips).toMatchObject([{ ...expected, relatedApprovalId: id }])
      } finally { initial.wrapper.unmount() }
      const { wrapper, expense } = await open(mobile)
      try {
        expect(wrapper.find('[aria-label="补助 1 出发时段"] input[value="afternoon"]:checked').exists()).toBe(true)
        expect(wrapper.find('[aria-label="补助 1 返回时段"] input[value="morning"]:checked').exists()).toBe(true)
        expect(expense.tripPayloads()).toMatchObject([{ ...expected, relatedApprovalId: id }])
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => [false, true].map(split => ({ mobile, split }))))(
    'saves and restores an early end when removing an overlapping approval, mobile=$mobile split=$split',
    async ({ mobile, split }) => {
      vi.useFakeTimers()
      const first = { ...linkedApproval, subsidyTripType: 'business' as const, startDate: '2026-09-01', endDate: '2026-09-03' }
      const last = { ...first, processInstanceId: 'last', startDate: split ? '2026-09-07' : '2026-09-03', endDate: '2026-09-10' }
      const bridge = { ...first, processInstanceId: 'bridge', startDate: '2026-09-02', endDate: '2026-09-08' }
      const initial = await open(mobile)
      const adjusted = { type: 'early_end', startDate: '2026-09-05', startTime: '18:00' }
      try {
        await select(initial.wrapper, split ? [first, bridge, last] : [first, last])
        await initial.wrapper.get('[aria-label="申请出差补助"]').trigger('click')
        await autosave()
        initial.wrapper.getComponent({ name: 'ElDatePicker' }).vm.$emit('update:modelValue', [first.startDate, adjusted.startDate])
        await autosave()
        expect(server.draft.input.trips?.[0]?.excludedPeriods).toEqual([adjusted])
        await select(initial.wrapper, split ? [first, last] : [last])
        expect(server.draft.input.editingState?.trips?.flatMap(trip => trip.excludedPeriods ?? [])).toEqual([adjusted])
        if (split) expect(server.draft.input.trips).toEqual([])
        else expect(server.draft.input.trips).toMatchObject([{ relatedApprovalId: 'last', excludedPeriods: [adjusted] }])
      } finally { initial.wrapper.unmount() }
      const { wrapper, expense } = await open(mobile)
      try {
        if (split) {
          expect(expense.tripPayloads()).toEqual([])
          expect(wrapper.text()).toContain('请核对原补助调整')
          await select(wrapper, [last, bridge, first])
          expect(expense.policyInputError).toBe('')
        }
        expect(expense.tripPayloads().flatMap(trip => trip.excludedPeriods ?? [])).toEqual([adjusted])
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['refresh', 'remove', 'partial'].map(action => ({ mobile, action }))))(
    'keeps unconfirmed days when the cross-year approval is selected first, mobile=$mobile action=$action',
    async ({ mobile, action }) => {
      vi.useFakeTimers()
      cityCalendar([2026])
      const first = { ...linkedApproval, startDate: '2026-12-29', endDate: '2027-01-01' }
      const second = { ...linkedApproval, processInstanceId: 'new',
        startDate: action === 'partial' ? '2026-12-28' : first.startDate, endDate: '2026-12-31' }
      const shared = ['2026-12-29', '2026-12-30', '2026-12-31']
      const initial = await open(mobile)
      try {
        await select(initial.wrapper, [first])
        await initial.wrapper.get('[aria-label="申请出差补助"]').trigger('click')
        await autosave()
        expect(initial.expense.policyInputError).toContain('2027 年')
        await select(initial.wrapper, [first, second])
        if (action !== 'refresh') await select(initial.wrapper, [second])
        expect(server.draft.input.trips ?? []).toEqual([])
        const added = server.draft.input.editingState?.trips?.find(row => row.relatedApprovalId === second.processInstanceId)
        if (action === 'partial') {
          expect(added?.attendanceDates).toEqual([second.startDate])
          expect(added?.pendingAttendanceDates).toEqual(shared)
        } else expect(added?.attendanceDates).toBeUndefined()
      } finally { initial.wrapper.unmount() }
      const { wrapper, expense } = await open(mobile)
      try {
        if (action === 'refresh') {
          cityCalendar([2026, 2027])
          await visibleButton(wrapper, '重新检查').trigger('click')
          await autosave()
        }
        expect(expense.policyInputError).toContain('核对并选择')
        await visibleButton(wrapper, '带入默认工作日').trigger('click')
        await autosave()
        const expected = action === 'refresh' ? [...shared, first.endDate]
          : action === 'partial' ? [second.startDate, ...shared] : shared
        expect(server.draft.input.trips?.flatMap(row => row.attendanceDates).sort()).toEqual(expected)
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['toggle', 'defaults', 'zero', 'remove'].map(action => ({ mobile, action }))))(
    'retains explicit attendance across an incomplete cross-year overlap, mobile=$mobile action=$action',
    async ({ mobile, action }) => {
      vi.useFakeTimers()
      cityCalendar([2026])
      const first = { ...linkedApproval, startDate: '2026-12-27', endDate: '2026-12-31' }
      const second = { ...linkedApproval, processInstanceId: 'new', startDate: '2026-12-29', endDate: '2027-01-04' }
      const chosen = action === 'zero' ? [] : [first.startDate, first.endDate]
      const trip = { tripType: 'same_city_project' as const, relatedApprovalId: first.processInstanceId,
        startDate: first.startDate, startTime: '09:00', endDate: first.endDate, endTime: '18:00', attendanceDates: chosen }
      server.draft = reimbursementDraftFixture({ relatedApprovalCount: 1, relatedApprovals: [first],
        input: { ...baseInput, accountingSourceVerified: true, trips: [trip],
          editingState: { includeSubsidy: true, trip, trips: [trip] } } })
      const initial = await open(mobile)
      try {
        await select(initial.wrapper, [first, second])
        if (action === 'remove') await select(initial.wrapper, [second])
        expect(server.draft.input.trips ?? []).toEqual([])
        expect(server.draft.input.editingState?.trips?.[0]?.attendanceDates)
          .toEqual(action === 'remove' ? [first.endDate] : chosen)
      } finally { initial.wrapper.unmount() }
      const expected = [
        ...(action === 'remove' ? [first.endDate] : chosen),
        ...(action === 'toggle' ? ['2027-01-02'] : ['2027-01-01', '2027-01-04']),
      ]
      const { wrapper, expense } = await open(mobile)
      try {
        const end = '[aria-label="补助 1 出勤日期 2026-12-31"]'
        expect(wrapper.get(end).attributes('disabled')).toBeDefined()
        cityCalendar([2026, 2027])
        await visibleButton(wrapper, '重新检查').trigger('click')
        await autosave()
        expect(expense.policyInputError).toContain('核对并选择')
        expect(expense.tripPayloads()).toEqual([])
        expect(wrapper.get(end).attributes('aria-pressed')).toBe(String(action !== 'zero'))
        if (action === 'toggle') await wrapper.get('[aria-label="补助 1 出勤日期 2027-01-02"]').trigger('click')
        else await visibleButton(wrapper, '带入默认工作日').trigger('click')
        await autosave()
        expect(expense.policyInputError).toBe('')
        expect(server.draft.input.trips?.flatMap(row => row.attendanceDates).sort()).toEqual(expected)
        expect(server.draft.input.editingState?.trips?.flatMap(row => row.attendanceDates).sort()).toEqual(expected)
        for (const item of server.draft.input.editingState?.trips ?? []) expect(item).not.toHaveProperty('pendingAttendanceDates')
      } finally { wrapper.unmount() }
      const restored = await open(mobile)
      try {
        expect(restored.expense.tripPayloads().flatMap(row => row.attendanceDates).sort()).toEqual(expected)
      } finally { restored.wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => [
    { hasId: false, single: false }, { hasId: true, single: false },
    { hasId: false, single: true }, { hasId: true, single: true },
  ].map(legacy => ({ mobile, ...legacy }))))(
    'keeps legacy attendance through removal, reload and relink, mobile=$mobile hasId=$hasId single=$single',
    async ({ mobile, hasId, single }) => {
      vi.useFakeTimers()
      cityCalendar([2026])
      const originalId = hasId || single ? 'old-A' : undefined
      const trip = { tripType: 'same_city_project' as const, startDate: linkedApproval.startDate, startTime: '09:00',
        endDate: linkedApproval.endDate, endTime: '18:00', attendanceDates: [linkedApproval.startDate],
        ...(hasId ? { relatedApprovalId: 'old-A' } : {}) }
      const ids = single ? ['old-A'] : ['old-A', 'old-B']
      server.draft = reimbursementDraftFixture({ relatedApprovalCount: ids.length,
        relatedApprovals: ids.map(processInstanceId => ({ ...linkedApproval, processInstanceId })),
        input: { ...baseInput, accountingSourceVerified: true, trip,
          editingState: hasId ? { includeSubsidy: true, trip: { ...trip, relatedApprovalId: undefined }, trips: [] } : undefined } })
      // The approval transaction can persist the review marker before the first
      // autosave. A historical input may have had no editingState at all.
      const removeLast = async (_id: string, revision: number) => {
        server.draft = { ...server.draft, revision: revision + 1, relatedApprovals: [], relatedApprovalCount: 0,
          input: { ...server.draft.input, companyValue: '', budgetCodeValue: '', accountingSourceVerified: false, trip: null,
            editingState: { includeSubsidy: false, legacySubsidyReviewRequired: true, trips: [],
              trip: { ...trip, relatedApprovalId: originalId ?? null, policyConfirmed: false, confirmedEffectiveDays: '', noSubsidyException: false } },
          } as unknown as ReimbursementDraftInput }
        return server.draft
      }
      const confirm = vi.spyOn(ElMessageBox, 'confirm')
      confirm.mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as never)
      const original = await open(mobile)
      try {
        if (!single) await select(original.wrapper, [server.draft.relatedApprovals[0]!])
        vi.mocked(replaceReimbursementRelatedApprovals).mockImplementationOnce(removeLast)
        original.wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [])
        await autosave()
        expect(server.draft.relatedApprovals).toEqual([])
        expect(original.wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
        expect(server.draft.input.editingState?.legacySubsidyReviewRequired).toBe(true)
        expect(original.expense.includeSubsidy).toBe(false)
        expect(original.expense.legacySubsidyReviewRequired).toBe(true)
        expect(original.expense.trip.relatedApprovalId).toBe(originalId)
        expect(server.draft.input.editingState?.includeSubsidy).toBe(false)
        expect(server.draft.input.editingState?.trip).toMatchObject(trip)
      } finally { original.wrapper.unmount() }
      const reopened = await open(mobile)
      try {
        await autosave()
        await select(reopened.wrapper, [linkedApproval])
        expect(reopened.expense.includeSubsidy).toBe(false)
        await reopened.wrapper.get('[role="switch"][aria-label="申请出差补助"]').trigger('click')
        await autosave()
        expect(reopened.expense.tripPayloads()).toEqual([])
        expect(reopened.expense.policyInputError).toContain('核对旧稿')
        expect(server.draft.input.editingState?.trip).toMatchObject(trip)
        expect(server.draft.input.trips ?? []).toEqual([])
      } finally { reopened.wrapper.unmount() }
      const { wrapper, expense } = await open(mobile)
      try {
        const restart = wrapper.get('[data-testid="restart-legacy-subsidy"]')
        await restart.trigger('click')
        await autosave()
        expect(expense.trip.attendanceDates).toEqual(trip.attendanceDates)
        expect(server.draft.input.editingState?.trip).toMatchObject(trip)
        await restart.trigger('click')
        await autosave()
        expect(expense.policyInputError).toContain('核对并选择')
        expect(server.draft.input.editingState?.trips?.[0]?.attendanceDates).toBeUndefined()
        expect(server.draft.input.editingState).not.toHaveProperty('legacySubsidyReviewRequired')
        await wrapper.get('[aria-label="补助 1 出勤日期 2026-09-01"]').trigger('click')
        await autosave()
        expect(server.draft.input.trips?.[0]?.attendanceDates).toEqual(['2026-09-01'])
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('saves unlinked legacy attendance before an immediate new selection, mobile=%s', async mobile => {
    vi.useFakeTimers()
    cityCalendar([2026])
    const trip = { tripType: 'same_city_project' as const, startDate: linkedApproval.startDate, startTime: '09:00',
      endDate: linkedApproval.endDate, endTime: '18:00', attendanceDates: [] }
    server.draft = reimbursementDraftFixture({ input: { ...baseInput, companyValue: '', budgetCodeValue: '', trip } })
    const { wrapper } = await open(mobile)
    try {
      await select(wrapper, [linkedApproval])
      expect(updateReimbursementDraft).toHaveBeenCalledBefore(vi.mocked(replaceReimbursementRelatedApprovals))
      expect(server.draft.input.editingState?.legacySubsidyReviewRequired).toBe(true)
      expect(server.draft.input.editingState?.trip.attendanceDates).toEqual([])
      expect(wrapper.find('[data-testid="restart-legacy-subsidy"]').exists()).toBe(true)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => [
    { linked: false, active: false }, { linked: false, active: true }, { linked: true, active: false },
  ].map(state => ({ mobile, ...state }))))(
    'reviews detached business hours with a same-date approval, mobile=$mobile linked=$linked active=$active',
    async ({ mobile, linked, active }) => {
      vi.useFakeTimers()
      const approval = { ...linkedApproval, subsidyTripType: 'business' as const }
      const trip = { tripType: 'business' as const, startDate: approval.startDate, startTime: '18:00',
        endDate: approval.endDate, endTime: '09:00' }
      // This is a saved draft from before approvals could retain the old trip's source.
      server.draft = reimbursementDraftFixture({
        relatedApprovalCount: linked ? 1 : 0, relatedApprovals: linked ? [approval] : [],
        input: { ...baseInput, accountingSourceVerified: linked, trip: active ? trip : null, trips: [],
          editingState: active ? undefined : { includeSubsidy: false, trip, trips: [] } },
      })
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValueOnce('confirm' as never)
      const { wrapper, expense } = await open(mobile)
      try {
        expect(expense.includeSubsidy).toBe(active)
        if (!active) expect(expense.displaySubsidyTotal).toBe('0.00')
        if (!linked) {
          vi.mocked(replaceReimbursementRelatedApprovals).mockImplementationOnce(async (_id, revision) => {
            server.draft = { ...server.draft, revision: revision + 1, relatedApprovalCount: 1,
              relatedApprovals: [approval], input: { ...server.draft.input, accountingSourceVerified: true,
                editingState: { includeSubsidy: active, legacySubsidyReviewRequired: true, trip, trips: [] } },
            }
            return server.draft
          })
          wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
          await autosave()
          expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
          expect(expense.legacySubsidyReviewRequired).toBe(true)
        }
        if (!active) await wrapper.get('[role="switch"][aria-label="申请出差补助"]').trigger('click')
        await vi.dynamicImportSettled()
        await autosave()
        expect(expense.tripPayloads()).toEqual([])
        expect(server.draft.input.editingState).toMatchObject({ legacySubsidyReviewRequired: true, trip })
        expect(wrapper.text()).toContain(`${approval.startDate} 下午 至 ${approval.endDate} 上午`)
        await wrapper.get('[data-testid="restart-legacy-subsidy"]').trigger('click')
        await autosave()
        expect(expense.tripPayloads()).toMatchObject([{
          relatedApprovalId: approval.processInstanceId, startTime: '09:00', endTime: '18:00',
        }])
        expect(server.draft.input.editingState).not.toHaveProperty('legacySubsidyReviewRequired')
      } finally {
        wrapper.unmount()
        confirm.mockRestore()
      }
    },
  )
})
