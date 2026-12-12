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

describe('city attendance across approval changes', () => {
  setupReimburseViewTest()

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

  it.each([false, true].flatMap(mobile => [false, true].map(hasId => ({ mobile, hasId }))))(
    'keeps a legacy selection through clear, reload and relink until explicitly restarted, mobile=$mobile hasId=$hasId',
    async ({ mobile, hasId }) => {
      vi.useFakeTimers()
      cityCalendar([2026])
      const trip = { tripType: 'same_city_project' as const, startDate: linkedApproval.startDate, startTime: '09:00',
        endDate: linkedApproval.endDate, endTime: '18:00', attendanceDates: [linkedApproval.startDate],
        ...(hasId ? { relatedApprovalId: 'old-A' } : {}) }
      server.draft = reimbursementDraftFixture({ relatedApprovalCount: 2,
        relatedApprovals: ['old-A', 'old-B'].map(processInstanceId => ({ ...linkedApproval, processInstanceId })),
        input: { ...baseInput, accountingSourceVerified: true, trip,
          editingState: hasId ? { includeSubsidy: true, trip: { ...trip, relatedApprovalId: undefined }, trips: [] } : undefined } })
      // The approval transaction can persist the review marker before the first
      // autosave. A historical input may have had no editingState at all.
      vi.mocked(replaceReimbursementRelatedApprovals).mockImplementationOnce(async (_id, revision) => {
        server.draft = { ...server.draft, revision: revision + 1, relatedApprovals: [], relatedApprovalCount: 0,
          input: { ...server.draft.input, companyValue: '', budgetCodeValue: '', accountingSourceVerified: false,
            editingState: { includeSubsidy: true, legacySubsidyReviewRequired: true, trips: [],
              trip: { ...trip, relatedApprovalId: null, policyConfirmed: false, confirmedEffectiveDays: '', noSubsidyException: false } },
          } as unknown as ReimbursementDraftInput }
        return server.draft
      })
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValueOnce('confirm' as never)
        .mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as never)
      const original = await open(mobile)
      try {
        await visibleButton(original.wrapper, '清空已选审批').trigger('click')
        await autosave()
        expect(server.draft.relatedApprovals).toEqual([])
        expect(original.wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
        expect(server.draft.input.editingState?.legacySubsidyReviewRequired).toBe(true)
        expect(server.draft.input.editingState?.trip).toMatchObject(trip)
      } finally { original.wrapper.unmount() }
      const reopened = await open(mobile)
      try {
        await autosave()
        await select(reopened.wrapper, [linkedApproval])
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
})
