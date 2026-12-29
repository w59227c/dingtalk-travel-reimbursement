import ElementPlus, { ElMessageBox } from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, type DefineComponent } from 'vue'

import { ReportedApiError } from '@/api/errors'
import { calculateTotals } from '@/api/expenses'
import { useExpenseStore } from '@/stores/expense'
import { deferred } from '@/tests/deferred'
import type { ExpenseTotals, TripType } from '@/types/expenses'
import TripSubsidyCard from './TripSubsidyCard.vue'

enableAutoUnmount(afterEach)

vi.mock('@/api/expenses', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/api/expenses')>(),
  calculateTotals: vi.fn(),
}))

const approvals = [
  { processInstanceId: 'approval-1', title: '合肥出差', startDate: '2026-09-01', endDate: '2026-09-03' },
  { processInstanceId: 'approval-2', title: '南京出差', startDate: '2026-09-04', endDate: '2026-09-05' },
]

describe('TripSubsidyCard', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useExpenseStore().attendanceCalendar = { years: [2026], days: {} }
    vi.mocked(calculateTotals).mockReset()
  })

  function mountCard(
    tripType: TripType = 'business',
    selected = approvals,
    readonly = false,
    mobile = false,
  ) {
    const expense = useExpenseStore()
    expense.setTripType(tripType)
    expense.syncSubsidyApprovals(selected)
    expense.setSubsidyIncluded(true)
    const props = { mobile, readonly, approvals: selected, approvalTripType: tripType }
    return mount(TripSubsidyCard as DefineComponent<typeof props>, { props, global: { plugins: [ElementPlus] } })
  }

  it.each([false, true])('numbers a single subsidy period consistently with its controls, mobile=%s', mobile => {
    const wrapper = mountCard('business', approvals.slice(0, 1), false, mobile)
    expect(wrapper.get('.subsidy-item__title strong').text()).toBe('补助 1')
    expect(wrapper.get('.subsidy-approval-dates').text()).toContain('2026-09-01 至 2026-09-03')
    expect(wrapper.find('[aria-label="补助 1 出发时段"]').exists()).toBe(true)
  })

  it.each([false, true])('shows compact status text until subsidy is enabled, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    const props = { mobile, readonly: false, approvals: [] as Readonly<typeof approvals>, approvalTripType: 'business' as TripType }
    const wrapper = mount(TripSubsidyCard as DefineComponent<typeof props>, {
      props,
      global: { plugins: [ElementPlus] },
    })
    const status = () => wrapper.get('.subsidy-card-status')
    const toggle = () => wrapper.get<HTMLInputElement>('[role="switch"]')

    expect(status().text()).toBe('关联出差审批后可申请补助')
    expect(wrapper.get('.subsidy-card-header').attributes('aria-describedby')).toBe(status().attributes('id'))
    expect(toggle().element.disabled).toBe(true)
    expect(wrapper.find('.el-form').exists()).toBe(false)
    expect(wrapper.find('.subsidy-periods-intro').exists()).toBe(false)

    expense.syncSubsidyApprovals(approvals)
    await wrapper.setProps({ approvals })
    expect(status().text()).toBe('本单不申请出差补助')
    expect(toggle().element.disabled).toBe(false)
    expect(wrapper.find('.el-form').exists()).toBe(false)

    await toggle().trigger('click')
    expect(wrapper.find('.subsidy-card-status').exists()).toBe(false)
    const periods = wrapper.get('.subsidy-periods-intro')
    expect(periods.get('h3').text()).toBe('补助时段')
    expect(periods.get('.subsidy-category').text()).toBe('境内商务出差')
    expect(periods.find('input').exists()).toBe(false)
    const helpToggle = periods.get('.subsidy-help-toggle')
    expect(helpToggle.text()).toBe('补助计算说明')
    expect(helpToggle.attributes('aria-expanded')).toBe('false')
    await helpToggle.trigger('click')
    await vi.waitFor(() => expect(helpToggle.attributes('aria-expanded')).toBe('true'))
    const helpId = helpToggle.attributes('aria-controls')!
    const help = () => mobile ? periods.find('.subsidy-help').element : document.getElementById(helpId)
    await vi.waitFor(() => expect(help()?.querySelectorAll('dt')).toHaveLength(4))
    expect(Array.from(help()!.querySelectorAll('dt'), label => label.textContent)).toEqual(['审批日期', '跨日出差', '同日往返', '时段调整'])
    expect(help()!.querySelector('dd')?.textContent).toBe('按关联审批日期生成补助时段，日期不连续时分段计算，重叠日期只计一次。')
    const escapeTarget = mobile ? wrapper.get('[aria-label="补助 1 出发时段"] input') : helpToggle
    await escapeTarget.trigger('keydown', { key: 'Escape' })
    expect(helpToggle.attributes('aria-expanded')).toBe('false')
    if (mobile) expect(helpToggle.attributes('aria-controls')).toBeUndefined()
    expect(wrapper.findAll('.subsidy-item')).toHaveLength(2)

    await wrapper.setProps({ approvals: [] })
    expect(status().text()).toBe('补助待关联审批，重新关联后请核对')
    expect(toggle().attributes('aria-checked')).toBe('true')
    expect(toggle().element.disabled).toBe(false)
    expect(wrapper.find('.subsidy-periods-intro').exists()).toBe(false)
    await toggle().trigger('click')
    expect(status().text()).toBe('关联出差审批后可申请补助')
    expect(toggle().element.disabled).toBe(true)
  })

  it.each([false, true])('asks before rebuilding ambiguous legacy attendance, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    expense.legacySubsidyReviewRequired = true
    Object.assign(expense.trip, {
      startDate: '2026-09-01', endDate: '2026-09-05', attendanceDates: ['2026-09-03'],
    })
    const wrapper = mountCard('same_city_project', approvals, false, mobile)
    await vi.dynamicImportSettled()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as never)
    try {
      expect(wrapper.text()).toContain('2026-09-03')
      const action = wrapper.get('[data-testid="restart-legacy-subsidy"]')
      await action.trigger('click')
      await flushPromises()
      expect(expense.trip.attendanceDates).toEqual(['2026-09-03'])
      expect(expense.subsidyTrips).toEqual([])
      await action.trigger('click')
      await flushPromises()
      expect(wrapper.findAll('.subsidy-item')).toHaveLength(2)
      expect(expense.subsidyTrips.map(item => item.attendanceDates)).toEqual([undefined, undefined])
      expect(expense.policyInputError).toContain('核对并选择')
    } finally { confirm.mockRestore() }
  })

  it('creates one subsidy editor for every non-overlapping approval', () => {
    const wrapper = mountCard()
    expect(wrapper.findAll('.subsidy-item')).toHaveLength(2)
    expect(wrapper.text()).toContain('补助 1')
    expect(wrapper.text()).toContain('补助 2')
    expect(wrapper.text()).toContain('审批日期：2026-09-01 至 2026-09-03')
    expect(wrapper.text()).toContain('审批日期：2026-09-04 至 2026-09-05')
    expect(wrapper.findAllComponents({ name: 'ElDatePicker' })).toHaveLength(2)
    expect(wrapper.get('.subsidy-help-toggle').attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.subsidy-help').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('中间完整日期不计补助')
    expect(wrapper.findAll('input[type="radio"]')).toHaveLength(8)
  })

  it('identifies a subsidy by its approved dates without repeating the source title on mobile', () => {
    const expense = useExpenseStore()
    const selected = [{
      processInstanceId: 'approval-long',
      title: '合成员工提交的境内出差申请',
      startDate: '2026-09-01',
      endDate: '2026-09-03',
    }]
    expense.setTripType('business')
    expense.syncSubsidyApprovals(selected)
    expense.setSubsidyIncluded(true)
    const wrapper = mount(TripSubsidyCard, {
      props: { mobile: true, approvals: selected, approvalTripType: 'business' },
      global: { plugins: [ElementPlus] },
    })

    expect(wrapper.get('.subsidy-item__heading').classes()).toContain('subsidy-item__heading--mobile')
    expect(wrapper.get('.subsidy-approval-dates').text()).toBe('审批日期：2026-09-01 至 2026-09-03')
    expect(wrapper.text()).not.toContain(selected[0]!.title)
  })

  it('merges overlapping approvals into one subsidy editor and keeps gaps separate', () => {
    const selected = [
      { processInstanceId: 'approval-1', title: '合肥一期', startDate: '2026-09-01', endDate: '2026-09-03' },
      { processInstanceId: 'approval-2', title: '合肥延期', startDate: '2026-09-03', endDate: '2026-09-05' },
      { processInstanceId: 'approval-3', title: '合肥二期', startDate: '2026-09-05', endDate: '2026-09-07' },
      { processInstanceId: 'approval-4', title: '南京出差', startDate: '2026-09-09', endDate: '2026-09-10' },
    ]
    const wrapper = mountCard('business', selected)
    const items = wrapper.findAll('.subsidy-item')

    expect(items).toHaveLength(2)
    expect(items[0]?.text()).toContain('2026-09-01 至 2026-09-07')
    expect(items[0]?.text()).toContain('由 3 张审批合并')
    expect(items[1]?.text()).toContain('2026-09-09 至 2026-09-10')
    expect(items[1]?.text()).not.toContain('合并')
  })

  it.each([false, true])('carries only unchanged boundaries when extending a trip, mobile=%s', async (mobile) => {
    const original = approvals[0]!
    const expense = useExpenseStore()
    const wrapper = mountCard('business', [original], false, mobile)
    await wrapper.get('[aria-label="补助 1 出发时段"] input[value="afternoon"]').setValue()
    await wrapper.get('[aria-label="补助 1 返回时段"] input[value="morning"]').setValue()
    const later = { ...approvals[1]!, startDate: original.startDate }
    const earlier = { ...approvals[1]!, processInstanceId: 'earlier', startDate: '2026-08-31', endDate: original.endDate }
    expense.syncSubsidyApprovals([original, later])
    expect(expense.tripPayloads().find(row => row.relatedApprovalId === later.processInstanceId))
      .toMatchObject({ startTime: '18:00', endTime: '18:00' })
    expense.syncSubsidyApprovals([original])
    expense.syncSubsidyApprovals([earlier, original])
    expect(expense.tripPayloads().find(row => row.relatedApprovalId === earlier.processInstanceId))
      .toMatchObject({ startTime: '09:00', endTime: '09:00' })
    // A reverified approval can start sharing the boundary without changing its ID.
    const nested = { ...approvals[1]!, startDate: '2026-09-02', endDate: '2026-09-02' }
    expense.syncSubsidyApprovals([original, nested])
    expense.syncSubsidyApprovals([original, { ...nested, startDate: original.startDate, endDate: original.endDate }])
    expect(expense.tripPayloads().find(row => row.relatedApprovalId === nested.processInstanceId))
      .toMatchObject({ startTime: '18:00', endTime: '09:00' })
    expense.syncSubsidyApprovals([approvals[1]!])
    expect(expense.tripPayloads()).toMatchObject([{ startTime: '09:00', endTime: '18:00' }])
  })

  it.each([false, true])('preserves half-day choices for review when a trip splits, mobile=%s', async (mobile) => {
    const bridge = { ...approvals[0]!, processInstanceId: 'bridge', endDate: approvals[1]!.endDate }
    const expense = useExpenseStore()
    const wrapper = mountCard('business', [...approvals, bridge], false, mobile)
    await wrapper.get('[aria-label="补助 1 出发时段"] input[value="afternoon"]').setValue()
    await wrapper.get('[aria-label="补助 1 返回时段"] input[value="morning"]').setValue()
    expense.syncSubsidyApprovals(approvals)
    await wrapper.setProps({ approvals })
    await vi.dynamicImportSettled()
    expect(expense.tripPayloads()).toEqual([])
    expect(wrapper.text()).toContain('2026-09-01 下午')
    expect(wrapper.text()).toContain('2026-09-05 上午')
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValueOnce('confirm' as never)
    try {
      await wrapper.get('[data-testid="reset-split-adjustments"]').trigger('click')
      await flushPromises()
      const defaults = { startTime: '09:00', endTime: '18:00' }
      expect(expense.tripPayloads()).toMatchObject([defaults, defaults])
    } finally { confirm.mockRestore() }
  })

  it.each([false, true])('retains the effective end after removing an overlapping approval, mobile=%s', async (mobile) => {
    const remaining = { ...approvals[1]!, startDate: '2026-09-03', endDate: '2026-09-10' }
    const expense = useExpenseStore()
    const wrapper = mountCard('business', [remaining, approvals[0]!], false, mobile)
    const range = wrapper.getComponent({ name: 'ElDatePicker' })
    range.vm.$emit('update:modelValue', ['2026-09-01', '2026-09-05'])
    await nextTick()
    expense.syncSubsidyApprovals([remaining])
    await wrapper.setProps({ approvals: [remaining] })
    expect(expense.tripPayloads()).toMatchObject([{
      relatedApprovalId: remaining.processInstanceId,
      excludedPeriods: [{ type: 'early_end', startDate: '2026-09-05', startTime: '18:00' }],
    }])
    expect(wrapper.getComponent({ name: 'ElDatePicker' }).props('modelValue')).toEqual(['2026-09-03', '2026-09-05'])
  })

  it.each([false, true])('requires confirmation to reset ambiguous adjustments after a split, mobile=%s', async (mobile) => {
    const bridge = { ...approvals[0]!, processInstanceId: 'bridge', endDate: '2026-09-06' }
    const expense = useExpenseStore()
    const wrapper = mountCard('business', [...approvals, bridge], false, mobile)
    wrapper.getComponent({ name: 'ElDatePicker' }).vm.$emit('update:modelValue', ['2026-09-01', '2026-09-02'])
    await nextTick()
    expense.syncSubsidyApprovals(approvals)
    await wrapper.setProps({ approvals })
    await vi.dynamicImportSettled()
    expect(expense.tripPayloads()).toEqual([])
    expect(wrapper.text()).toContain('2026-09-02')
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as never)
    try {
      const reset = wrapper.get('[data-testid="reset-split-adjustments"]')
      await reset.trigger('click')
      await flushPromises()
      expect(expense.policyInputError).toContain('核对')
      await reset.trigger('click')
      await flushPromises()
      expect(expense.tripPayloads()).toHaveLength(2)
      expect(wrapper.findAll('.subsidy-item')).toHaveLength(2)
    } finally { confirm.mockRestore() }
  })

  it.each([false, true])('fills each merged approval up to its own adjustment limit, mobile=%s', async mobile => {
    const selected = [approvals[0]!, { ...approvals[1]!, startDate: '2026-09-03' }]
    const expense = useExpenseStore()
    expense.syncSubsidyApprovals(selected)
    expense.setSubsidyIncluded(true)
    const [first, second] = expense.subsidyTrips
    first!.excludedPeriods = Array.from({ length: 99 }, () => ({ startDate: '' }))
    first!.excludedPeriods.push({ type: 'late_departure', endDate: '2026-09-02', endTime: '09:00' })
    second!.excludedPeriods = Array.from({ length: 99 }, () => ({ startDate: '' }))
    const wrapper = mount(TripSubsidyCard, {
      props: { mobile, approvals: selected, approvalTripType: 'business' },
      global: { plugins: [ElementPlus], stubs: { ElFormItem: true } },
    })
    const add = wrapper.get<HTMLButtonElement>('[aria-label="补助 1 添加非补助时段"]')
    expect(add.element.disabled).toBe(false)
    await add.trigger('click')
    expect(first!.excludedPeriods).toHaveLength(100)
    expect(second!.excludedPeriods).toHaveLength(100)
    expect(add.element.disabled).toBe(true)
    expect(wrapper.get(`[id="${add.attributes('aria-describedby')}"]`).text()).toContain('每张审批最多调整 100 段')
    await wrapper.get('[aria-label="补助 1 删除非补助时段 1"]').trigger('click')
    expect(add.element.disabled).toBe(false)
    expect(add.attributes('aria-describedby')).toBeUndefined()
    await add.trigger('click')
    expect(first!.excludedPeriods).toHaveLength(100)
    expect(second!.excludedPeriods).toHaveLength(100)
    expect(add.element.disabled).toBe(true)
  })

  it('keeps original adjustments pending when removing an approval exceeds remaining capacity', () => {
    const remaining = { ...approvals[1]!, startDate: '2026-09-03', endDate: '2026-09-10' }
    const expense = useExpenseStore()
    expense.syncSubsidyApprovals([approvals[0]!, remaining])
    expense.setSubsidyIncluded(true)
    expense.subsidyTrips[0]!.excludedPeriods = [{ type: 'early_end', startDate: '2026-09-05', startTime: '18:00' }]
    expense.subsidyTrips[1]!.excludedPeriods = Array.from({ length: 100 }, () => ({ startDate: '' }))
    expense.syncSubsidyApprovals([remaining])
    expect(expense.policyInputError).toContain('核对')
    expect(expense.subsidyTrips.flatMap(trip => trip.excludedPeriods ?? [])).toHaveLength(101)
  })

  it('matches calculated amounts to approvals instead of relying on response order', async () => {
    const expense = useExpenseStore()
    const wrapper = mountCard()
    expense.totals = {
      expenseTotal: '0.00', subsidyTotal: '700.00', totalAmount: '700.00',
      receiptCount: 0, uppercaseAmount: '柒佰元整', subsidy: null,
      subsidies: [
        {
          relatedApprovalId: 'approval-2', tripType: 'business', calendarDays: 2,
          effectiveDays: '2.0', dailyRate: '100.00', total: '200.00',
        },
        {
          relatedApprovalId: 'approval-1', tripType: 'business', calendarDays: 3,
          effectiveDays: '2.5', dailyRate: '200.00', total: '500.00',
        },
      ],
    }
    await nextTick()

    const previews = wrapper.findAll('.subsidy-preview')
    expect(previews[0]?.text()).toContain('补助 ¥500.00')
    expect(previews[1]?.text()).toContain('补助 ¥200.00')
  })

  it.each([false, true])('matches a merged result by any of its approvals, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const earlier = { ...approvals[0]!, processInstanceId: 'a' }
    const selected = [earlier, { ...earlier, processInstanceId: 'Z' }, approvals[1]!]
    const wrapper = mountCard('business', selected, false, mobile)
    vi.mocked(calculateTotals).mockResolvedValueOnce({
      expenseTotal: '0.00', subsidyTotal: '500.00', totalAmount: '500.00', receiptCount: 0,
      uppercaseAmount: '伍佰元整', subsidy: null, subsidies: [
        { relatedApprovalId: 'Z', tripType: 'business', calendarDays: 3,
          effectiveDays: '3.0', dailyRate: '100.00', total: '300.00' },
        { relatedApprovalId: 'approval-2', tripType: 'business', calendarDays: 2,
          effectiveDays: '2.0', dailyRate: '100.00', total: '200.00' },
      ],
    })
    await expense.refreshCalculations()
    await nextTick()
    expect(wrapper.findAll('.subsidy-preview strong').map(value => value.text()))
      .toEqual(['补助 ¥300.00', '补助 ¥200.00'])
  })

  it.each([false, true])('calculates valid groups without completing the draft when another is incomplete, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const wrapper = mountCard('business', approvals, false, mobile)
    expense.subsidyTrips[1]!.excludedPeriods = [{ startDate: '' }]
    const calculate = (effectiveDays: string, amount: string) => vi.mocked(calculateTotals).mockResolvedValueOnce({
      expenseTotal: '0.00', subsidyTotal: amount, totalAmount: amount, receiptCount: 0,
      uppercaseAmount: '', subsidy: null, subsidies: [{ relatedApprovalId: 'approval-1', tripType: 'business',
        calendarDays: 3, effectiveDays, dailyRate: '100.00', total: amount }],
    })
    const amounts = () => wrapper.findAll('.subsidy-preview strong').map(value => value.text())
    calculate('3.0', '300.00')
    await expense.refreshCalculations()
    await nextTick()
    expect(amounts()).toEqual(['补助 ¥300.00', '待核对'])
    expect(calculateTotals).toHaveBeenLastCalledWith([expect.objectContaining({ relatedApprovalId: 'approval-1' })], [])

    await wrapper.get('[aria-label="补助 1 出发时段"] input[value="afternoon"]').setValue()
    vi.mocked(calculateTotals).mockRejectedValueOnce(new Error('计算请求失败'))
    await expense.refreshCalculations()
    await nextTick()
    expect(amounts()).toEqual(['补助 ¥300.00', '待核对'])
    expect(wrapper.findAll('.subsidy-item__status').map(status => status.text())).toEqual(['未更新', ''])

    calculate('2.5', '250.00')
    await expense.refreshCalculations()
    await nextTick()
    expect(amounts()).toEqual(['补助 ¥250.00', '待核对'])
    expect(expense.subsidyPreviewFailures.size).toBe(0)
    expect(expense.tripPayloads()).toEqual([])
    expect(expense.calculationsCurrent).toBe(false)
    expect(expense.totals).toBeNull()
  })

  it.each([false, true])('keeps uncalculated subsidies pending when an expense date is missing, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const wrapper = mountCard('business', approvals, false, mobile)
    expense.items = [{ id: 'ocr-item', source: 'ocr', category: 'office', displayDate: '',
      description: '合成费用', amount: '50.00', receiptCount: 1 }]
    await expense.refreshCalculations()
    await nextTick()

    expect(calculateTotals).not.toHaveBeenCalled()
    expect(expense.calculationError).toBe('')
    expect(expense.subsidyCalculationReason).toBe('请补全每条费用明细的发生日期')
    expect(wrapper.findAll('.subsidy-preview strong').map(value => value.text())).toEqual(['待计算', '待计算'])
    expect(wrapper.findAll('.subsidy-item__status').every(status => status.text() === '')).toBe(true)

    Object.assign(expense.items[0]!, { date: '2026-09-01', displayDate: '2026-09-01' })
    vi.mocked(calculateTotals).mockRejectedValueOnce(new Error('合成计算请求失败'))
    await expense.refreshCalculations()
    await nextTick()
    expect(calculateTotals).toHaveBeenCalledOnce()
    expect(wrapper.findAll('.subsidy-item__status').map(status => status.text())).toEqual(['未更新', '未更新'])
  })

  it.each([false, true])('keeps one subsidy settled while editing another, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const wrapper = mountCard('business', approvals, false, mobile)
    expect(wrapper.findAll('.subsidy-item__title strong').map(title => title.text())).toEqual(['补助 1', '补助 2'])
    const totals: ExpenseTotals = {
      expenseTotal: '0.00', subsidyTotal: '500.00', totalAmount: '500.00', receiptCount: 0,
      uppercaseAmount: '伍佰元整', subsidy: null, subsidies: [
        { relatedApprovalId: 'approval-1', tripType: 'business', calendarDays: 3,
          effectiveDays: '3.0', dailyRate: '100.00', total: '300.00' },
        { relatedApprovalId: 'approval-2', tripType: 'business', calendarDays: 2,
          effectiveDays: '2.0', dailyRate: '100.00', total: '200.00' },
      ],
    }
    const preview = (index: number) => wrapper.findAll('.subsidy-preview')[index]!
    const status = (index: number) => wrapper.findAll('.subsidy-item__heading')[index]!.get('.subsidy-item__status').text()
    vi.mocked(calculateTotals).mockResolvedValueOnce(totals)
    await expense.refreshCalculations()
    await nextTick()
    const initial = preview(0).text()
    expect(initial).toContain('补助 ¥300.00')
    await vi.waitFor(() => expect(preview(0).find('.el-loading-mask').exists()).toBe(false))

    await wrapper.get('[aria-label="补助 2 出发时段"] input[value="afternoon"]').setValue()
    expect(expense.calculationsCurrent).toBe(false)
    const failure = deferred<ExpenseTotals>()
    vi.mocked(calculateTotals).mockReturnValueOnce(failure.promise)
    const refresh = expense.refreshCalculations()
    await nextTick()
    expect(preview(0).text()).toBe(initial)
    expect(preview(0).attributes('aria-busy')).toBe('false')
    expect(preview(0).find('.el-loading-mask').exists()).toBe(false)
    expect(preview(1).attributes('aria-busy')).toBe('true')
    expect(preview(1).get('.el-loading-mask').text()).toBe('')
    expect(status(1)).toBe('')
    failure.reject(new Error('合成计算请求失败'))
    await refresh
    await nextTick()
    expect(status(0)).toBe('')
    expect(status(1)).toBe('未更新')
    expect(preview(1).attributes('aria-busy')).toBe('false')
    expect(preview(1).text()).toContain('补助 ¥200.00')
    vi.mocked(calculateTotals).mockRejectedValueOnce(
      new ReportedApiError('REIMBURSEMENT_TOTAL_EXCEEDED', '合成报销金额超限', 'synthetic-total-limit'),
    )
    await expense.refreshCalculations()
    await nextTick()
    expect(expense.expenseLimitError).toBeTruthy()
    expect(status(0)).toBe('')
    expect(status(1)).toBe('未更新')
    await wrapper.get('[aria-label="补助 2 添加非补助时段"]').trigger('click')
    await expense.refreshCalculations()
    await nextTick()
    expect(preview(0).text()).toBe(initial)
    expect(preview(1).text()).toContain('待核对')
    expect(status(1)).toBe('')

    await wrapper.get('[aria-label="补助 2 删除非补助时段 1"]').trigger('click')
    vi.mocked(calculateTotals).mockResolvedValueOnce({ ...totals, subsidyTotal: '450.00', totalAmount: '450.00',
      subsidies: [totals.subsidies![0]!, { ...totals.subsidies![1]!, effectiveDays: '1.5', total: '150.00' }] })
    await expense.refreshCalculations()
    await nextTick()
    expect(preview(0).text()).toBe(initial)
    expect(preview(1).text()).toContain('补助 ¥150.00')
    expect(status(1)).toBe('')
  })

  it.each([false, true])('allows an exclusion across merged approval boundaries, mobile=%s', async (mobile) => {
    const selected = [approvals[0]!, { ...approvals[1]!, startDate: '2026-09-03' }]
    const expense = useExpenseStore()
    const wrapper = mountCard('business', selected, false, mobile)
    expect(wrapper.findAll('.subsidy-item__title strong').map(title => title.text())).toEqual(['补助 1'])
    expect(wrapper.get('.subsidy-item__heading').text()).toContain('由 2 张审批合并')
    await wrapper.get('[aria-label="补助 1 添加非补助时段"]').trigger('click')
    Object.assign(expense.subsidyTrips[0]!.excludedPeriods![0]!, {
      startDate: '2026-09-02', endDate: '2026-09-04', endTime: '18:00',
    })
    expect(expense.policyInputError).toBe('')
    expect(expense.tripPayloads()).toHaveLength(2)
    expect(expense.tripPayloads()[0]?.excludedPeriods?.[0]?.endDate).toBe('2026-09-04')
    expense.totals = {
      expenseTotal: '0.00', subsidyTotal: '300.00', totalAmount: '300.00', receiptCount: 0,
      uppercaseAmount: '叁佰元整', subsidy: null, subsidies: [{
        relatedApprovalId: 'approval-1', tripType: 'business', calendarDays: 5,
        effectiveDays: '3.0', excludedDays: '2.0', dailyRate: '100.00', total: '300.00',
      }],
    }
    await nextTick()
    expect(wrapper.get('.subsidy-preview').text()).toContain('原补助 5.0 天')
    expect(wrapper.get('.subsidy-preview').text()).toContain('扣除 2.0 天')
  })

  it.each([
    { presentation: 'desktop', mobile: false },
    { presentation: 'mobile', mobile: true },
  ])('keeps the subsidy preview through deletion, recalculation and approval sync on $presentation', async ({ mobile }) => {
    const selected = [approvals[0]!]
    const expense = useExpenseStore()
    const wrapper = mountCard('business', selected, false, mobile)
    const preview = wrapper.get('.subsidy-preview').element
    expense.subsidyTrips[0]!.excludedPeriods = [{
      startDate: selected[0]!.startDate, startTime: '09:00', endDate: selected[0]!.endDate, endTime: '18:00',
    }]
    expense.totals = {
      expenseTotal: '0.00', subsidyTotal: '100.00', totalAmount: '100.00',
      receiptCount: 0, uppercaseAmount: '壹佰元整', subsidy: null,
      subsidies: [{
        relatedApprovalId: 'approval-1', tripType: 'business', calendarDays: 3,
        effectiveDays: '1.0', excludedDays: '2.0', dailyRate: '100.00', total: '100.00',
      }],
    }
    await nextTick()

    let finishCalculation!: (totals: ExpenseTotals) => void
    vi.mocked(calculateTotals).mockImplementationOnce(() => new Promise((resolve) => {
      finishCalculation = resolve
    }))
    await wrapper.get('[aria-label="补助 1 删除非补助时段 1"]').trigger('click')
    expect(expense.subsidyTrips[0]!.excludedPeriods).toBeUndefined()
    const refresh = expense.refreshCalculations()
    await nextTick()

    expect(expense.calculating).toBe(true)
    expect(wrapper.get('.subsidy-preview').element).toBe(preview)
    expect(wrapper.get('.subsidy-preview').attributes('aria-busy')).toBe('true')
    expect(wrapper.get('.subsidy-preview .el-loading-mask').text()).toBe('')
    expect(wrapper.get('.subsidy-preview').text()).toContain('有效 1.0 天')
    expect(wrapper.get('.subsidy-preview').text()).toContain('补助 ¥100.00')
    expect(wrapper.get('.subsidy-item__status').text()).toBe('')

    finishCalculation({
      expenseTotal: '0.00', subsidyTotal: '300.00', totalAmount: '300.00',
      receiptCount: 0, uppercaseAmount: '叁佰元整', subsidy: null,
      subsidies: [{
        relatedApprovalId: 'approval-1', tripType: 'business', calendarDays: 3,
        effectiveDays: '3.0', dailyRate: '100.00', total: '300.00',
      }],
    })
    await refresh
    expense.syncSubsidyApprovals(selected)
    await nextTick()

    expect(wrapper.get('.subsidy-preview').text()).toContain('有效 3.0 天')
    expect(wrapper.get('.subsidy-preview').text()).toContain('补助 ¥300.00')
    expect(wrapper.get('.subsidy-preview').attributes('aria-busy')).toBe('false')
    expect(wrapper.get('.subsidy-item__status').text()).toBe('')
  })

  it.each([false, true])('shows a retryable calculation failure inside the subsidy card, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const wrapper = mountCard('business', approvals, false, mobile)
    const retry = vi.spyOn(expense, 'refreshCalculations').mockResolvedValue(undefined)
    expense.calculationError = '出差补助金额计算失败，请重试'
    await nextTick()

    const alert = wrapper.get('.subsidy-calculation-error')
    expect(alert.get('.el-alert__title').text()).toBe('出差补助金额计算失败')
    expect(alert.find('.el-alert__icon').exists()).toBe(true)
    await alert.get('button').trigger('click')
    expect(retry).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true])('does not show a calculation failure when completing an excluded date range, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const wrapper = mountCard('business', [approvals[0]!], false, mobile)
    await wrapper.get('[aria-label="补助 1 添加非补助时段"]').trigger('click')
    await expense.refreshCalculations()
    expect(wrapper.get('.excluded-period__field-error').text()).toBe('请选择离开和返回日期')
    expect(wrapper.find('.subsidy-calculation-error').exists()).toBe(false)

    wrapper.get('.excluded-period-editor').getComponent({ name: 'ElDatePicker' })
      .vm.$emit('update:modelValue', ['2026-09-01', '2026-09-01'])
    await nextTick()

    expect(wrapper.find('.excluded-period__field-error').exists()).toBe(false)
    expect(wrapper.find('.subsidy-calculation-error').exists()).toBe(false)
    expect(wrapper.get('.subsidy-item__status').text()).toBe('')
    expect(calculateTotals).not.toHaveBeenCalled()
  })

  it('edits morning and afternoon per approval without exact-time inputs', async () => {
    const expense = useExpenseStore()
    const wrapper = mountCard()
    expect(wrapper.findComponent({ name: 'ElTimePicker' }).exists()).toBe(false)
    const departure = wrapper.get('[aria-label="补助 1 出发时段"]')
    const returned = wrapper.get('[aria-label="补助 1 返回时段"]')

    await departure.get('input[value="afternoon"]').setValue()
    await returned.get('input[value="morning"]').setValue()
    expect(expense.subsidyTrips[0]?.startTime).toBe('18:00')
    expect(expense.subsidyTrips[0]?.endTime).toBe('09:00')
    expect(expense.subsidyTrips[1]?.startTime).toBe('09:00')
  })

  it.each([false, true])('does not require a policy acknowledgement for same-city projects, mobile=%s', (mobile) => {
    const expense = useExpenseStore()
    const wrapper = mountCard('same_city_project', approvals, false, mobile)
    expect(wrapper.text()).not.toContain('确认有效天数')
    expect(wrapper.findComponent({ name: 'ElCheckbox' }).exists()).toBe(false)
    expect(wrapper.text()).not.toContain('我已按公司现行制度确认本项补助')
    expect(expense.policyInputError).toBe('')
    expect(expense.tripPayloads()).toHaveLength(2)
    expect(expense.tripPayloads().every((trip) => trip.policyConfirmed === false)).toBe(true)
  })

  it.each([false, true])('uses attendance dates for city travel and retains outside selections for manual correction, mobile=%s', async (mobile) => {
    const selected = [{ ...approvals[0]!, endDate: '2026-09-07' }]
    const wrapper = mountCard('same_city_project', selected, false, mobile)
    const expense = useExpenseStore()
    expect(wrapper.find('input[type=radio]').exists()).toBe(false)
    expect(wrapper.find('.excluded-periods').exists()).toBe(false)
    expect(expense.subsidyTrips[0]!.attendanceDates).toEqual(['2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04', '2026-09-07'])
    await wrapper.get('[aria-label="补助 1 出勤日期 2026-09-05"]').trigger('click')
    expect(expense.tripPayloads()[0]!.attendanceDates).toContain('2026-09-05')
    await wrapper.get('[aria-label="补助 1 出勤日期 2026-09-01"]').trigger('click')
    expect(expense.tripPayloads()[0]!.attendanceDates).not.toContain('2026-09-01')
    wrapper.findAllComponents({ name: 'ElDatePicker' })[0]!.vm.$emit('update:modelValue', ['2026-09-03', '2026-09-07'])
    await nextTick()
    expect(expense.subsidyTrips[0]!.attendanceDates).toContain('2026-09-02')
    expect(expense.tripPayloads()).toEqual([])
    expect(wrapper.text()).toContain('以下已选日期需调整')
    await wrapper.get('[aria-label="补助 1 出勤日期 取消 2026-09-02"]').trigger('click')
    expect(expense.policyInputError).toBe('')
    expect(expense.tripPayloads()[0]!.attendanceDates).toContain('2026-09-05')
    const locked = mountCard('same_city_project', selected, true, mobile)
    const saved = JSON.stringify(expense.subsidyTrips)
    await locked.get('[aria-label="补助 1 出勤日期 2026-09-06"]').trigger('click')
    expect(JSON.stringify(expense.subsidyTrips)).toBe(saved)
  })

  it.each([false, true])('preserves the half-day presentation of locked legacy city snapshots, mobile=%s', async (mobile) => {
    const wrapper = mountCard('same_city_project', approvals, true, mobile)
    const expense = useExpenseStore()
    for (const trip of expense.subsidyTrips) trip.attendanceDates = undefined
    await nextTick()
    const saved = JSON.stringify(expense.subsidyTrips)
    expect(wrapper.find('.attendance-picker').exists()).toBe(false)
    expect(wrapper.find('input[type=radio]').exists()).toBe(true)
    expect(wrapper.find('.excluded-period__issue').exists()).toBe(false)
    wrapper.findAllComponents({ name: 'ElDatePicker' })[0]!.vm.$emit('update:modelValue', ['2026-09-02', '2026-09-03'])
    await nextTick()
    expect(JSON.stringify(expense.subsidyTrips)).toBe(saved)
  })

  it.each([false, true])('defaults from the uploaded calendar without replacing existing choices, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    expense.attendanceCalendar = { years: [2026], days: { '2026-09-20': { working: true, name: '补班' }, '2026-09-25': { working: false, name: '休息' } } }
    const selected = [{ ...approvals[0]!, startDate: '2026-09-20', endDate: '2026-09-27' }]
    const wrapper = mountCard('same_city_project', selected, false, mobile)
    expect(expense.subsidyTrips[0]!.attendanceDates).toEqual(['2026-09-20', '2026-09-21', '2026-09-22', '2026-09-23', '2026-09-24'])
    await wrapper.get('[aria-label="补助 1 出勤日期 2026-09-25"]').trigger('click')
    expect(expense.tripPayloads()[0]!.attendanceDates).toContain('2026-09-25')
    const saved = [...expense.subsidyTrips[0]!.attendanceDates!]
    expense.attendanceCalendar.days['2026-09-21'] = { working: false, name: '调整' }
    expense.syncSubsidyApprovals(selected)
    await nextTick()
    expect(expense.subsidyTrips[0]!.attendanceDates).toEqual(saved)
  })
  it.each([false, true])('shows and applies known partial-year arrangements in both modes, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    expense.attendanceCalendar = { years: [2027], days: {
      '2026-09-20': { working: true, name: '合成跨年补班' },
      '2026-09-25': { working: false, name: '合成跨年休息' },
    } }
    const wrapper = mountCard('same_city_project', [{ ...approvals[0]!, startDate: '2026-09-20', endDate: '2026-09-27' }], false, mobile)
    expect(expense.subsidyTrips[0]!.attendanceDates).toBeUndefined()
    expect(wrapper.text()).toContain('2026 年节假日与调休安排尚未完整维护')
    expect(wrapper.get('[aria-label="补助 1 出勤日期 2026-09-20"]').text()).toContain('班')
    expect(wrapper.get('[aria-label="补助 1 出勤日期 2026-09-25"]').attributes('title')).toContain('合成跨年休息（放假）')
    await wrapper.get('[aria-label="补助 1 出勤日期 2026-09-25"]').trigger('click')
    expect(expense.tripPayloads()).toEqual([])
    expect(expense.policyInputError).toContain('请联系管理员')
    expect(wrapper.get('[aria-label="补助 1 出勤日期 2026-09-25"]').attributes('disabled')).toBeDefined()
  })

  it.each([false, true])('uses the approved internal category at any duration, mobile=%s', (mobile) => {
    const selected = [{ processInstanceId: 'long', title: '内部出差', startDate: '2026-09-01', endDate: '2026-10-01' }]
    const wrapper = mountCard('short_term_internal', selected, false, mobile)
    expect(wrapper.get('.subsidy-category').text()).toBe('公司内部出差（短期）')
    expect(wrapper.text()).not.toContain('超过 30 天')
    expect(wrapper.findAll('.subsidy-item')).toHaveLength(1)
  })

  it.each([false, true])('offers subsidies for configurable overseas categories, mobile=%s', (mobile) => {
    const expense = useExpenseStore()
    const wrapper = mountCard('long_term_overseas', approvals, false, mobile)
    expect(wrapper.get('.subsidy-category').text()).toBe('境外商务出差（长期）')
    expect(wrapper.findAll('.subsidy-item')).toHaveLength(2)
    expect(expense.tripPayloads()[0]?.tripType).toBe('long_term_overseas')
  })

  it.each([false, true])('adds, edits, removes and validates multiple excluded periods, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const wrapper = mountCard('business', approvals, false, mobile)
    const add = wrapper.get('[aria-label="补助 1 添加非补助时段"]')
    await add.trigger('click')
    expect(expense.policyInputError).toContain('请补齐每个非补助时段')
    expect(expense.tripPayloads()).toEqual([])
    const first = expense.subsidyTrips[0]!.excludedPeriods![0]!
    const editor = wrapper.get('.excluded-period-editor')
    const dateError = editor.get('.excluded-period__field-error')
    expect(dateError.text()).toBe('请选择离开和返回日期')
    const dateInputs = editor.findAll('input.el-range-input')
    expect(dateInputs).toHaveLength(2)
    for (const input of dateInputs) {
      expect(input.attributes('aria-describedby')).toBe(dateError.attributes('id'))
      expect(input.attributes('aria-invalid')).toBe('true')
    }
    expect(wrapper.find('.field-error').exists()).toBe(false)
    const leaving = editor.get('[aria-label="补助 1 非补助时段 1 离开"]')
    const returning = editor.get('[aria-label="补助 1 非补助时段 1 返回"]')
    expect(editor.findAll('.subsidy-endpoint-controls')).toHaveLength(2)
    expect(leaving.findAll('input[type="radio"]')).toHaveLength(2)
    expect(returning.findAll('input[type="radio"]')).toHaveLength(2)
    const dateRange = editor.getComponent({ name: 'ElDatePicker' })
    expect(dateRange.props()).toMatchObject({ type: 'daterange', singlePanel: mobile })
    dateRange.vm.$emit('update:modelValue', ['2026-09-01', '2026-09-02'])
    await nextTick()
    expect(first.startDate).toBe('2026-09-01')
    expect(first.endDate).toBe('2026-09-02')
    expect(editor.find('.excluded-period__field-error').exists()).toBe(false)
    for (const input of dateInputs) {
      expect(input.attributes('aria-describedby')).toBeUndefined()
      expect(input.attributes('aria-invalid')).toBeUndefined()
    }
    await leaving.get('[aria-label="补助 1 非补助时段 1 离开时段"] input[value="afternoon"]').setValue()
    await returning.get('[aria-label="补助 1 非补助时段 1 返回时段"] input[value="afternoon"]').setValue()
    expect(first.startTime).toBe('18:00')
    expect(first.endTime).toBe('18:00')
    dateRange.vm.$emit('update:modelValue', null)
    await nextTick()
    expect(first.startDate).toBe('')
    dateRange.vm.$emit('update:modelValue', ['2026-09-02', '2026-09-02'])
    await nextTick()
    expect(first.startDate).toBe('2026-09-02')
    await add.trigger('click')
    Object.assign(expense.subsidyTrips[0]!.excludedPeriods![1]!, {
      startDate: '2026-09-03', endDate: '2026-09-03', endTime: '18:00',
    })
    expect(expense.tripPayloads()[0]?.excludedPeriods).toHaveLength(2)
    expect(expense.subsidyTrips[1]?.excludedPeriods).toBeUndefined()
    await wrapper.get('[aria-label="补助 1 删除非补助时段 1"]').trigger('click')
    expect(expense.tripPayloads()[0]?.excludedPeriods).toHaveLength(1)
    expense.syncSubsidyApprovals(approvals)
    expect(expense.subsidyTrips[0]?.excludedPeriods).toHaveLength(1)
    const readonlyWrapper = mountCard('business', approvals, true, mobile)
    expect(readonlyWrapper.findComponent({ name: 'ElForm' }).props('disabled')).toBe(true)
    await readonlyWrapper.get('[aria-label="补助 1 添加非补助时段"]').trigger('click')
    expect(expense.subsidyTrips[0]?.excludedPeriods).toHaveLength(1)
    const saved = JSON.stringify(expense.subsidyTrips)
    const locked = readonlyWrapper.get('.excluded-period-editor')
    locked.findComponent({ name: 'ElDatePicker' }).vm.$emit('update:modelValue', ['2026-09-01', '2026-09-03'])
    locked.findComponent({ name: 'ElRadioGroup' }).vm.$emit('update:modelValue', 'afternoon')
    await nextTick()
    expect(JSON.stringify(expense.subsidyTrips)).toBe(saved)
  })

  it.each([false, true])('shows each restored date and half-day error and clears only the corrected field, mobile=%s', async (mobile) => {
    const wrapper = mountCard('business', approvals, false, mobile)
    const expense = useExpenseStore()
    expense.subsidyTrips[0]!.excludedPeriods = [
      { startDate: '2026-09-01', endDate: '2026-09-01', startTime: '', endTime: '' },
      { startDate: '', endDate: '', startTime: '09:00', endTime: '18:00' },
    ]
    await nextTick()
    const [first, second] = wrapper.findAll('.excluded-period-editor')
    const departure = first!.get('[aria-label="补助 1 非补助时段 1 离开"]')
    const returning = first!.get('[aria-label="补助 1 非补助时段 1 返回"]')
    for (const [field, message] of [[departure, '请选择离开时段'], [returning, '请选择返回时段']] as const) {
      const error = field.get('.excluded-period__field-error')
      expect(error.text()).toBe(message)
      for (const input of field.findAll('input[type="radio"]')) {
        expect(input.attributes('aria-describedby')).toBe(error.attributes('id'))
      }
    }
    expect(second!.get('.excluded-period__field-error').text()).toBe('请选择离开和返回日期')
    expect(expense.tripPayloads()).toEqual([])
    expect(wrapper.find('.field-error').exists()).toBe(false)

    await departure.get('input[value="morning"]').setValue()
    expect(departure.find('.excluded-period__field-error').exists()).toBe(false)
    expect(departure.get('input[value="morning"]').attributes('aria-describedby')).toBeUndefined()
    expect(returning.get('.excluded-period__field-error').text()).toBe('请选择返回时段')
    await returning.get('input[value="afternoon"]').setValue()
    expect(second!.get('.excluded-period__field-error').text()).toBe('请选择离开和返回日期')
    expect(expense.tripPayloads()).toEqual([])

    second!.getComponent({ name: 'ElDatePicker' }).vm.$emit('update:modelValue', ['2026-09-02', '2026-09-02'])
    await nextTick()
    expect(wrapper.find('.excluded-period__field-error').exists()).toBe(false)
    expect(expense.policyInputError).toBe('')
    expect(expense.tripPayloads()[0]?.excludedPeriods).toHaveLength(2)
  })

  it.each([false, true])('keeps focus by the deleted excluded period, mobile=%s', async (mobile) => {
    const wrapper = mountCard('business', approvals, false, mobile)
    document.body.append(wrapper.element)
    const add = wrapper.get<HTMLButtonElement>('[aria-label="补助 1 添加非补助时段"]')
    await add.trigger('click')
    await add.trigger('click')
    const survivingRow = wrapper.findAll('.excluded-period')[1]!.element
    const removeFirst = () => wrapper.get<HTMLButtonElement>('[aria-label="补助 1 删除非补助时段 1"]')
    removeFirst().element.focus()
    await removeFirst().trigger('click')
    expect(wrapper.get('.excluded-period').element).toBe(survivingRow)
    expect(document.activeElement).toBe(wrapper.get('.excluded-period__title').element)
    removeFirst().element.focus()
    await removeFirst().trigger('click')
    expect(document.activeElement).toBe(add.element)
  })

  it.each([false, true])('limits absence calendars to their current subsidy window and updates after edits and reset, mobile=%s', async (mobile) => {
    const selected = [
      { ...approvals[0]!, endDate: '2026-09-10' },
      { ...approvals[1]!, startDate: '2026-09-12', endDate: '2026-09-14' },
    ]
    const wrapper = mountCard('business', selected, false, mobile)
    const first = wrapper.findAll('.subsidy-item')[0]!
    const boundaries = first.findAllComponents({ name: 'ElDatePicker' })
    boundaries[0]!.vm.$emit('update:modelValue', ['2026-09-03', '2026-09-08'])
    await nextTick()
    await first.get('[aria-label="补助 1 添加非补助时段"]').trigger('click')
    function expectRange(start: number, end: number) {
      const dates = first.get('.excluded-period-editor').findAllComponents({ name: 'ElDatePicker' })
      for (const picker of dates) {
        const disabled = picker.props('disabledDate') as (date: Date) => boolean
        expect(picker.props('defaultValue')).toEqual(new Date(2026, 8, start))
        expect(disabled(new Date(2026, 8, start - 1))).toBe(true)
        expect(disabled(new Date(2026, 8, start))).toBe(false)
        expect(disabled(new Date(2026, 8, end, 23, 59))).toBe(false)
        expect(disabled(new Date(2026, 8, end + 1))).toBe(true)
      }
    }
    expectRange(3, 8)
    boundaries[0]!.vm.$emit('update:modelValue', ['2026-09-04', '2026-09-07'])
    await nextTick()
    expectRange(4, 7)
    await wrapper.get('[aria-label="补助 2 添加非补助时段"]').trigger('click')
    const second = wrapper.findAll('.subsidy-item')[1]!
    for (const picker of second.get('.excluded-period-editor').findAllComponents({ name: 'ElDatePicker' })) {
      const disabled = picker.props('disabledDate') as (date: Date) => boolean
      expect(disabled(new Date(2026, 8, 7))).toBe(true)
      expect(disabled(new Date(2026, 8, 12))).toBe(false)
      expect(disabled(new Date(2026, 8, 14))).toBe(false)
      expect(disabled(new Date(2026, 8, 15))).toBe(true)
    }
    await first.get('[aria-label="补助 1 恢复审批日期"]').trigger('click')
    expectRange(1, 10)
  })

  it.each([false, true])('preserves invalid restored absences for correction and recovers calendars with malformed bounds, mobile=%s', async (mobile) => {
    const selected = [{ ...approvals[0]!, endDate: '2026-09-10' }]
    const wrapper = mountCard('business', selected, false, mobile)
    const expense = useExpenseStore()
    const trip = expense.subsidyTrips[0]!
    trip.excludedPeriods = [
      { type: 'late_departure', endDate: '2026-09-03', endTime: '09:00' },
      { type: 'early_end', startDate: '2026-09-08', startTime: '18:00' },
      { startDate: '2026-09-02', startTime: '09:00', endDate: '2026-09-05', endTime: '09:00' },
    ]
    await nextTick()
    const absence = trip.excludedPeriods[2]!
    const dates = wrapper.get('.excluded-period-editor').findAllComponents({ name: 'ElDatePicker' })
    expect(dates[0]!.props('modelValue')).toEqual(['2026-09-02', '2026-09-05'])
    expect(expense.policyInputError).not.toBe('')
    dates[0]!.vm.$emit('update:modelValue', ['2026-09-04', '2026-09-05'])
    await nextTick()
    expect(expense.policyInputError).toBe('')
    expect(absence.startDate).toBe('2026-09-04')
    trip.excludedPeriods[0]!.endDate = '2026-02-30'
    await nextTick()
    for (const picker of dates) {
      expect(picker.props('defaultValue')).toBeUndefined()
      const disabled = picker.props('disabledDate') as (date: Date) => boolean
      expect(disabled(new Date(2026, 8, 4))).toBe(true)
    }
    await wrapper.get('[aria-label="补助 1 恢复审批日期"]').trigger('click')
    expect(trip.excludedPeriods).toEqual([absence])
    for (const picker of dates) {
      const disabled = picker.props('disabledDate') as (date: Date) => boolean
      expect(disabled(new Date(2026, 8, 4))).toBe(false)
    }
  })

  it.each([false, true])('limits return dates and half-days from departure without rewriting old values, mobile=%s', async (mobile) => {
    const wrapper = mountCard('business', [{ ...approvals[0]!, endDate: '2026-09-05' }], false, mobile)
    const expense = useExpenseStore()
    await wrapper.get('[aria-label="补助 1 添加非补助时段"]').trigger('click')
    const editor = wrapper.get('.excluded-period-editor')
    const dates = editor.findAllComponents({ name: 'ElDatePicker' })
    const absence = expense.subsidyTrips[0]!.excludedPeriods![0]!
    const returnMorning = () => editor.get<HTMLInputElement>('[aria-label="补助 1 非补助时段 1 返回时段"] input[value="morning"]')
    const returnAfternoon = () => editor.get<HTMLInputElement>('[aria-label="补助 1 非补助时段 1 返回时段"] input[value="afternoon"]')
    dates[0]!.vm.$emit('update:modelValue', ['2026-09-03', '2026-09-03'])
    await nextTick()
    expect(returnMorning().element.disabled).toBe(false)
    await editor.get('[aria-label="补助 1 非补助时段 1 离开时段"] input[value="afternoon"]').setValue()
    expect(returnMorning().element.disabled).toBe(true)
    expect(returnAfternoon().element.disabled).toBe(false)
    expect(absence.endTime).toBe('09:00')
    expect(wrapper.get('.excluded-period__issue').text()).toContain('返回早于离开')
    expect(expense.tripPayloads()).toEqual([])
    await returnAfternoon().setValue()
    expect(absence.endTime).toBe('18:00')
    expect(expense.policyInputError).toBe('')
    await returnMorning().trigger('click')
    expect(absence.endTime).toBe('18:00')
    absence.startDate = '2026-09-04'
    await nextTick()
    expect(absence.endDate).toBe('2026-09-03')
    expect(returnMorning().element.disabled).toBe(true)
    expect(returnAfternoon().element.disabled).toBe(true)
    dates[0]!.vm.$emit('update:modelValue', ['2026-09-04', '2026-09-05'])
    await nextTick()
    expect(returnMorning().element.disabled).toBe(false)
    await returnMorning().setValue()
    expect(expense.policyInputError).toBe('')
  })

  it.each([false, true])('restricts absence half-days to the subsidy boundaries, mobile=%s', async (mobile) => {
    const selected = [{ ...approvals[0]!, startDate: '2026-09-02', endDate: '2026-09-04' }]
    const wrapper = mountCard('business', selected, false, mobile)
    await wrapper.get('[aria-label="补助 1 出发时段"] input[value="afternoon"]').setValue()
    await wrapper.get('[aria-label="补助 1 返回时段"] input[value="morning"]').setValue()
    await wrapper.get('[aria-label="补助 1 添加非补助时段"]').trigger('click')
    const editor = wrapper.get('.excluded-period-editor')
    const dates = editor.findAllComponents({ name: 'ElDatePicker' })
    dates[0]!.vm.$emit('update:modelValue', ['2026-09-02', '2026-09-04'])
    await nextTick()
    expect(editor.get<HTMLInputElement>('[aria-label="补助 1 非补助时段 1 离开时段"] input[value="morning"]').element.disabled).toBe(true)
    expect(editor.get<HTMLInputElement>('[aria-label="补助 1 非补助时段 1 离开时段"] input[value="afternoon"]').element.disabled).toBe(false)
    expect(editor.get<HTMLInputElement>('[aria-label="补助 1 非补助时段 1 返回时段"] input[value="afternoon"]').element.disabled).toBe(true)
    expect(editor.get<HTMLInputElement>('[aria-label="补助 1 非补助时段 1 返回时段"] input[value="morning"]').element.disabled).toBe(false)
    await editor.get('[aria-label="补助 1 非补助时段 1 离开时段"] input[value="afternoon"]').setValue()
    expect(useExpenseStore().policyInputError).toBe('')
  })

  it.each([false, true])('marks only affected absences after changing the subsidy window and keeps manual repair available, mobile=%s', async (mobile) => {
    const selected = [{ ...approvals[0]!, endDate: '2026-09-10' }]
    const wrapper = mountCard('business', selected, false, mobile)
    const expense = useExpenseStore()
    const trip = expense.subsidyTrips[0]!
    const first = { startDate: '2026-09-02', startTime: '09:00', endDate: '2026-09-03', endTime: '09:00' }
    const second = { startDate: '2026-09-06', startTime: '09:00', endDate: '2026-09-07', endTime: '09:00' }
    trip.excludedPeriods = [first, second]
    await nextTick()
    wrapper.findAllComponents({ name: 'ElDatePicker' })[0]!.vm.$emit('update:modelValue', ['2026-09-04', '2026-09-10'])
    await nextTick()
    const periods = wrapper.findAll('.excluded-period')
    expect(wrapper.get('input[placeholder="开始日期"]').element).toHaveProperty('value', '2026-09-04')
    expect(periods[0]!.classes()).toContain('excluded-period--invalid')
    expect(periods[0]!.text()).toContain('超出补助时段，请修改')
    expect(periods[1]!.classes()).not.toContain('excluded-period--invalid')
    const issue = periods[0]!.get('.excluded-period__issue')
    const dateInputs = periods[0]!.findAll('input.el-range-input')
    for (const input of dateInputs) {
      expect(input.attributes('aria-describedby')).toBe(issue.attributes('id'))
      expect(input.attributes('aria-invalid')).toBe('true')
    }
    expect(first.startDate).toBe('2026-09-02')
    expect(second.endDate).toBe('2026-09-07')
    expect(expense.tripPayloads()).toEqual([])
    expect(wrapper.findAll('button').some((button) => /清除|一键/.test(button.text()))).toBe(false)
    const dates = periods[0]!.findAllComponents({ name: 'ElDatePicker' })
    dates[0]!.vm.$emit('update:modelValue', ['2026-09-04', '2026-09-05'])
    await nextTick()
    expect(wrapper.find('.excluded-period--invalid').exists()).toBe(false)
    for (const input of dateInputs) {
      expect(input.attributes('aria-describedby')).toBeUndefined()
      expect(input.attributes('aria-invalid')).toBeUndefined()
    }
    expect(expense.tripPayloads()[0]?.excludedPeriods?.filter((item) => !item.type)).toHaveLength(2)
    await wrapper.get('[aria-label="补助 1 出发时段"] input[value="afternoon"]').setValue()
    expect(wrapper.findAll('.excluded-period')[0]!.text()).toContain('超出补助时段')
    const period = periods[0]!.get('[aria-label="补助 1 非补助时段 1 离开时段"] input[value="afternoon"]')
    expect(period.attributes('aria-describedby')).toBe(periods[0]!.get('.excluded-period__issue').attributes('id'))
    expect(period.attributes('aria-invalid')).toBe('true')
    expect(trip.excludedPeriods?.filter((item) => !item.type)).toHaveLength(2)
    const saved = JSON.stringify(expense.subsidyTrips)
    const locked = mountCard('business', selected, true, mobile)
    expect(locked.find('.excluded-period__issue').exists()).toBe(false)
    locked.findAllComponents({ name: 'ElDatePicker' })[0]!.vm.$emit('update:modelValue', ['2026-09-01', '2026-09-10'])
    await nextTick()
    expect(JSON.stringify(expense.subsidyTrips)).toBe(saved)
  })

  describe.each([false, true])('calendar edge cases, mobile=%s', (mobile) => {
    it.each([
      { name: 'cross-year', approvalStart: '2026-12-28', approvalEnd: '2027-01-05', start: '2026-12-31', end: '2027-01-02', before: '2026-12-30', after: '2027-01-03' },
      { name: 'leap-day', approvalStart: '2028-02-27', approvalEnd: '2028-03-02', start: '2028-02-29', end: '2028-03-01', before: '2028-02-28', after: '2028-03-02' },
      { name: 'single-day', approvalStart: '2026-09-01', approvalEnd: '2026-09-03', start: '2026-09-02', end: '2026-09-02', before: '2026-09-01', after: '2026-09-03' },
    ])('keeps inclusive local calendar boundaries for $name', async ({ approvalStart, approvalEnd, start, end, before, after }) => {
      const wrapper = mountCard('business', [{ ...approvals[0]!, startDate: approvalStart, endDate: approvalEnd }], false, mobile)
      const boundaries = wrapper.findAllComponents({ name: 'ElDatePicker' })
      boundaries[0]!.vm.$emit('update:modelValue', [start, end])
      await nextTick()
      await wrapper.get('[aria-label="补助 1 添加非补助时段"]').trigger('click')
      for (const picker of wrapper.get('.excluded-period-editor').findAllComponents({ name: 'ElDatePicker' })) {
        const disabled = picker.props('disabledDate') as (date: Date) => boolean
        expect(picker.props('defaultValue')).toEqual(new Date(`${start}T00:00:00`))
        expect(disabled(new Date(`${before}T23:59:59`))).toBe(true)
        expect(disabled(new Date(`${start}T00:00:00`))).toBe(false)
        expect(disabled(new Date(`${end}T23:59:59`))).toBe(false)
        expect(disabled(new Date(`${after}T00:00:00`))).toBe(true)
      }
    })

    it('preserves an open calendar month across unrelated parent renders', async () => {
      const wrapper = mountCard('business', [{ ...approvals[0]!, endDate: '2026-11-30' }], false, mobile)
      await wrapper.get('[aria-label="补助 1 添加非补助时段"]').trigger('click')
      const pickers = wrapper.get('.excluded-period-editor').findAllComponents({ name: 'ElDatePicker' })
      pickers[0]!.vm.$emit('update:modelValue', ['2026-10-15', '2026-10-16'])
      await nextTick()
      expect(pickers[0]!.props('defaultValue')).toEqual(new Date(2026, 9, 15))
      for (const picker of pickers) {
        const initial = picker.props('defaultValue')
        await picker.vm.handleOpen()
        await flushPromises()
        const panel = Array.from(document.body.querySelectorAll<HTMLElement>('.el-date-range-picker'))
          .find((element) => element.style.display !== 'none' && element.closest<HTMLElement>('.el-popper')?.style.display !== 'none')!
        const before = panel.querySelector('.el-date-range-picker__header')!.textContent
        const next = panel.querySelector<HTMLButtonElement>('button[aria-label="Next Month"]')!
        next.click()
        await flushPromises()
        const navigated = panel.querySelector('.el-date-range-picker__header')!.textContent
        expect(navigated).not.toBe(before)
        wrapper.vm.$forceUpdate()
        await flushPromises()
        expect(picker.props('defaultValue')).toBe(initial)
        expect(panel.querySelector('.el-date-range-picker__header')!.textContent).toBe(navigated)
        await picker.vm.handleClose()
        await flushPromises()
      }
    })
  })

  it.each([false, true])('edits one-way adjustments, retains data and locks the same controls, mobile=%s', async (mobile) => {
    const selected = [{ ...approvals[0]!, endDate: '2026-09-10' }]
    const expense = useExpenseStore()
    const wrapper = mountCard('long_term_project', selected, false, mobile)
    const dates = wrapper.findAllComponents({ name: 'ElDatePicker' })
    dates[0]!.vm.$emit('update:modelValue', ['2026-09-02', '2026-09-09'])
    await nextTick()
    await wrapper.get('[aria-label="补助 1 出发时段"] input[value="afternoon"]').setValue()
    await nextTick()
    await wrapper.get('[aria-label="补助 1 返回时段"] input[value="morning"]').setValue()
    expect(wrapper.findAll('.excluded-period')).toHaveLength(0)
    expect(wrapper.text()).toContain('审批日期：2026-09-01 至 2026-09-10')
    expect(expense.policyInputError).toBe('')
    expect(expense.tripPayloads()[0]?.excludedPeriods).toEqual([
      { type: 'late_departure', endDate: '2026-09-02', endTime: '18:00' },
      { type: 'early_end', startDate: '2026-09-09', startTime: '09:00' },
    ])
    const beforeInvalid = JSON.stringify(expense.subsidyTrips)
    dates[0]!.vm.$emit('update:modelValue', ['2026-08-31', '2026-09-09'])
    await nextTick()
    expect(wrapper.text()).toContain('补助日期必须在审批日期范围内')
    expect(JSON.stringify(expense.subsidyTrips)).toBe(beforeInvalid)
    dates[0]!.vm.$emit('update:modelValue', ['2026-09-02', '2026-09-09'])
    await nextTick()
    expect(wrapper.text()).not.toContain('补助日期必须在审批日期范围内')
    const saved = JSON.parse(JSON.stringify(expense.subsidyTrips))
    expense.setSubsidyIncluded(false)
    expense.setSubsidyIncluded(true)
    expect(expense.subsidyTrips).toEqual(saved)
    const locked = mountCard('long_term_project', selected, true, mobile)
    const before = JSON.parse(JSON.stringify(expense.subsidyTrips))
    locked.findAllComponents({ name: 'ElDatePicker' })[0]!.vm.$emit('update:modelValue', ['2026-09-03', '2026-09-09'])
    await nextTick()
    expect(expense.subsidyTrips).toEqual(before)
  })

  it.each([false, true])('blocks overlapping absences across merged approvals until repaired, mobile=%s', async (mobile) => {
    const selected = [approvals[0]!, { ...approvals[1]!, startDate: '2026-09-02' }]
    const expense = useExpenseStore()
    const wrapper = mountCard('business', selected, false, mobile)
    expense.subsidyTrips[0]!.excludedPeriods = [{
      startDate: '2026-09-01', startTime: '18:00', endDate: '2026-09-03', endTime: '09:00',
    }]
    expense.subsidyTrips[1]!.excludedPeriods = [{
      startDate: '2026-09-02', startTime: '18:00', endDate: '2026-09-03', endTime: '09:00',
    }]
    await nextTick()
    expect(wrapper.get('.field-error').text()).toContain('非补助时段 1 与时段 2 重叠')
    expect(expense.tripPayloads()).toEqual([])
    await expense.refreshCalculations()
    expect(calculateTotals).not.toHaveBeenCalled()
    expect(wrapper.get('.subsidy-preview').text()).toContain('待核对')
    const second = expense.subsidyTrips[1]!.excludedPeriods![0]!
    second.startDate = '2026-09-03'
    second.endDate = '2026-09-05'
    await nextTick()
    expect(expense.policyInputError).toBe('')
    expect(expense.tripPayloads()).toHaveLength(2)
    expect(wrapper.find('.field-error').exists()).toBe(false)
    second.startTime = '09:00'
    await nextTick()
    expect(wrapper.get('.field-error').text()).toContain('非补助时段 1 与时段 2 重叠')
    second.startTime = '18:00'
    await nextTick()
    expect(expense.policyInputError).toBe('')
  })

  it.each([false, true])('preserves the frozen result for readonly historical overlapping absences, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const wrapper = mountCard('business', approvals, true, mobile)
    const excluded = { startDate: '2026-09-01', startTime: '09:00', endDate: '2026-09-03', endTime: '18:00' }
    expense.subsidyTrips[0]!.excludedPeriods = [{ ...excluded }, { ...excluded }]
    expense.totals = {
      expenseTotal: '0.00', subsidyTotal: '100.00', totalAmount: '100.00',
      receiptCount: 0, uppercaseAmount: '壹佰元整', subsidy: null,
      subsidies: [{
        relatedApprovalId: 'approval-1', tripType: 'business', calendarDays: 3,
        effectiveDays: '1.0', excludedDays: '2.0', dailyRate: '100.00', total: '100.00',
      }],
    }
    await nextTick()
    expect(wrapper.get('.subsidy-preview').text()).toContain('补助 ¥100.00')
    expect(wrapper.find('.field-error').exists()).toBe(false)
    expect(calculateTotals).not.toHaveBeenCalled()
  })

  it('allows a restored subsidy to be turned off when its category can no longer be resolved', async () => {
    const expense = useExpenseStore()
    expense.syncSubsidyApprovals(approvals)
    expense.setSubsidyIncluded(true)
    const wrapper = mount(TripSubsidyCard, {
      props: { approvals, approvalTripType: null },
      global: { plugins: [ElementPlus] },
    })
    const toggle = wrapper.get('[role="switch"]')

    expect(toggle.attributes('disabled')).toBeUndefined()
    wrapper.findComponent({ name: 'ElSwitch' }).vm.$emit('update:modelValue', false)
    await nextTick()

    expect(expense.includeSubsidy).toBe(false)
  })

  it.each([false, true])('toggles from the card header without losing subsidy periods, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const wrapper = mountCard('business', approvals, false, mobile)
    expense.subsidyTrips[0]!.startTime = '18:00'
    expense.subsidyTrips[0]!.excludedPeriods = [{
      startDate: '2026-09-02', startTime: '09:00', endDate: '2026-09-03', endTime: '09:00',
    }]
    expense.subsidyTrips[1]!.endTime = '09:00'
    await nextTick()
    const saved = JSON.parse(JSON.stringify(expense.subsidyTrips))
    const header = wrapper.get('.el-card__header')
    const toggle = header.get('[role="switch"]')
    expect(header.text()).toBe('出差补助（可选）')
    expect(toggle.attributes('aria-label')).toBe('申请出差补助')
    expect(wrapper.find('.el-form [role="switch"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('是否申请出差补助')

    await toggle.trigger('click')
    expect(expense.includeSubsidy).toBe(false)
    expect(header.get('.subsidy-card-status').text()).toBe('本单不申请出差补助')
    expect(wrapper.find('.subsidy-help').exists()).toBe(false)
    expect(wrapper.find('.subsidy-item').exists()).toBe(false)
    expect(expense.subsidyTrips).toEqual(saved)
    expect(expense.tripPayloads()).toEqual([])

    await toggle.trigger('click')
    expect(expense.includeSubsidy).toBe(true)
    expect(wrapper.findAll('.subsidy-item')).toHaveLength(2)
    expect(expense.subsidyTrips).toEqual(saved)
    expect(wrapper.get('.excluded-period-editor input[placeholder="离开日期"]').element)
      .toHaveProperty('value', '2026-09-02')
    expect(expense.tripPayloads()).toHaveLength(2)
  })

  it.each([false, true])('locks all subsidy controls after submission, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const wrapper = mountCard('business', approvals, true, mobile)
    expense.subsidyTrips[0]!.excludedPeriods = [{
      startDate: '2026-09-02', startTime: '09:00', endDate: '2026-09-02', endTime: '18:00',
    }]
    await nextTick()
    expect(wrapper.findComponent({ name: 'ElForm' }).props('disabled')).toBe(true)
    const add = wrapper.get('[aria-label="补助 1 添加非补助时段"]')
    expect.soft(add.element, 'readonly add action is disabled').toHaveProperty('disabled', true)
    expect.soft(add.classes(), 'readonly add action has disabled styling').toContain('is-disabled')
    const excluded = wrapper.get('.excluded-period-editor')
    for (const input of excluded.findAll('input')) {
      expect.soft(input.element, 'readonly absence dates and periods are disabled').toHaveProperty('disabled', true)
    }
    const before = JSON.stringify(expense.subsidyTrips)
    await add.trigger('click')
    await wrapper.get('[aria-label="补助 1 删除非补助时段 1"]').trigger('click')
    expect(JSON.stringify(expense.subsidyTrips)).toBe(before)
    const toggle = wrapper.get('.el-card__header [role="switch"]')
    expect(toggle.attributes('aria-disabled')).toBe('true')
    await toggle.trigger('click')
    expect(expense.includeSubsidy).toBe(true)
  })
  it.each([false, true])('repairs an invalid saved window and protects locked boundaries, mobile=%s', async (mobile) => {
    const selected = [{ ...approvals[0]!, endDate: '2026-09-06' }]
    const expense = useExpenseStore()
    const wrapper = mountCard('business', selected, false, mobile)
    expense.subsidyTrips[0]!.excludedPeriods = [
      { type: 'late_departure', endDate: '2026-08-31', endTime: '09:00' },
      { type: 'early_end', startDate: '2026-09-07', startTime: '18:00' },
    ]
    await nextTick()
    expect(expense.tripPayloads()).toEqual([])
    const dates = wrapper.findAllComponents({ name: 'ElDatePicker' })
    expect(dates[0]!.props('singlePanel')).toBe(mobile)
    expect(dates[0]!.props('popperClass')?.split(' ')).toContain('date-range-popper')
    await wrapper.get('[aria-label="补助 1 恢复审批日期"]').trigger('click')
    expect(expense.tripPayloads()).toHaveLength(1)
    expect(expense.subsidyTrips[0]!.excludedPeriods).toEqual([])
    dates[0]!.vm.$emit('update:modelValue', ['2026-09-02', '2026-09-06'])
    await nextTick()
    expect(expense.tripPayloads()[0]!.excludedPeriods![0]!.endDate).toBe('2026-09-02')
    const locked = mountCard('business', selected, true, mobile)
    const saved = JSON.stringify(expense.subsidyTrips)
    locked.findAllComponents({ name: 'ElButton' }).find((button) => button.text() === '恢复审批日期')!.vm.$emit('click')
    expect(JSON.stringify(expense.subsidyTrips)).toBe(saved)
  })

  it.each([false, true])('uses one range picker and separate half-day controls in both presentations, mobile=%s', (mobile) => {
    const wrapper = mountCard('business', approvals, false, mobile)
    const item = wrapper.findAll('.subsidy-item')[0]!
    const heading = item.get('.subsidy-item__heading')
    expect(item.findAllComponents({ name: 'ElDatePicker' })).toHaveLength(1)
    expect(item.findAll('input[type="radio"]')).toHaveLength(4)
    expect(heading.findComponent({ name: 'ElDatePicker' }).exists()).toBe(false)
    expect(heading.text()).toContain('审批日期：2026-09-01 至 2026-09-03')
    expect(item.getComponent({ name: 'ElDatePicker' }).props()).toMatchObject({
      modelValue: ['2026-09-01', '2026-09-03'], singlePanel: mobile, type: 'daterange',
    })
    expect(item.find('[aria-label="补助 1 出发时段"]').exists()).toBe(true)
    expect(item.find('[aria-label="补助 1 返回时段"]').exists()).toBe(true)
  })

})
