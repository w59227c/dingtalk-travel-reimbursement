import { shortNotice } from '@/utils/shortNotice'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { h, nextTick, reactive } from 'vue'

import * as expenseApi from '@/api/expenses'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { CalculatedDraftFixture } from '@/tests/fixtures/reimbursements'
import type { ReimbursementDraft } from '@/types/reimbursements'
import MobileStepFooter from '../workspace/MobileStepFooter.vue'
import ExpenseSummaryCard from './ExpenseSummaryCard.vue'

function draft(): CalculatedDraftFixture {
  return {
    id: 'draft-1',
    status: 'DRAFT',
    revision: 2,
    department: { id: '100', name: '测试部门' },
    templateConfigVersion: 1,
    relatedApprovalCount: 0,
    expiresAt: '2026-10-01T00:00:00Z',
    createdAt: '2026-09-01T00:00:00Z',
    updatedAt: '2026-09-01T00:00:00Z',
    lockedAt: null,
    template: {
      processCode: 'PROC-1',
      configVersion: 1,
      schemaFingerprint: 'a'.repeat(64),
    },
    input: {
      ocrDispositionVersion: 1,
      companyValue: '北京',
      budgetCodeValue: 'DEMO-001',
      project: { mode: 'manual', text: '测试项目' },
      trip: null,
      dismissedOcrFileIds: [],
      items: [],
    },
    totals: {
      expenseTotal: '0.00',
      subsidyTotal: '0.00',
      totalAmount: '0.00',
      receiptCount: 0,
      uppercaseAmount: '零元整',
      subsidy: null,
    },
    relatedApprovals: [],
    relatedApprovalSummary: null,
  }
}

describe('ExpenseSummaryCard', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    setActivePinia(createPinia())
  })

  it.each([false, true])('uses a progress message while preview is waiting for materials (mobile=%s)', async mobile => {
    useReimbursementDraftStore().currentDraft = draft()
    const waiting = '请等待本批文件上传和识别完成后再预览报销单'
    const previewState = reactive({ mobile, previewDisabledReason: waiting, previewPending: true })
    const wrapper = mount({ setup: () => () => h(ExpenseSummaryCard, previewState) }, {
      global: { plugins: [ElementPlus] },
    })
    const button = wrapper.get('.excel-download-action button')
    expect(button.attributes('disabled')).toBeDefined()
    expect(wrapper.get(`[id="${button.attributes('aria-describedby')}"]`).classes()).toContain('excel-preview-pending')
    expect(wrapper.find('.excel-download-action .field-error').exists()).toBe(false)
    Object.assign(previewState, { previewDisabledReason: '保存失败，请重试', previewPending: false })
    await nextTick()
    expect(wrapper.get('.excel-download-action .field-error').text()).toBe('保存失败，请重试')
    wrapper.unmount()
  })

  it.each([false, true])('keeps the calculation mask off review actions, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    useReimbursementDraftStore().currentDraft = draft()
    const wrapper = mount(ExpenseSummaryCard, {
      props: { mobile },
      slots: { submission: '<button>票据汇总.pdf</button>' },
      global: { plugins: [ElementPlus] },
    })
    try {
      expense.calculating = true
      await nextTick()
      const totals = wrapper.get('[role="group"][aria-label="费用汇总"]')
      expect(totals.attributes('aria-busy')).toBe('true')
      expect(totals.find('.el-loading-mask').exists()).toBe(true)
      expect(totals.text()).toContain('票据金额')
      expect(wrapper.text()).toContain('票据汇总.pdf')
      expect(totals.find('button').exists()).toBe(false)
      expense.calculating = false
      await nextTick()
      expect(totals.attributes('aria-busy')).toBe('false')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('lays out the three general reimbursement metrics, mobile=%s', (mobile) => {
    useReimbursementDraftStore().reimbursementKind = 'general'
    const wrapper = mount(ExpenseSummaryCard, { props: { mobile }, global: { plugins: [ElementPlus] } })
    const grid = wrapper.get('.totals-grid')
    expect(grid.classes()).toContain('totals-grid--general')
    expect(grid.classes().includes('totals-grid--mobile')).toBe(mobile)
    expect(grid.findAll(':scope > div > span').map(label => label.text())).toEqual(['票据金额', '票据张数', '合计'])
    wrapper.unmount()
  })

  it.each([false, true])('omits uppercase amount before and after calculation (calculated: %s)', (calculated) => {
    const expense = useExpenseStore()
    expense.totals = calculated ? draft().totals : null
    const wrapper = mount(ExpenseSummaryCard, {
      global: { plugins: [ElementPlus] },
    })

    expect(wrapper.text()).not.toContain('人民币大写')
    expect(wrapper.text()).not.toContain('待服务端计算')
    expect(wrapper.text()).not.toContain('零元整')
    expect(wrapper.findAll('.totals-grid > div')).toHaveLength(4)
    expect(wrapper.text()).toContain('预览 Excel')
    wrapper.unmount()
  })

  it.each([false, true])('reuses the Excel button for retry and clears the failure after success, mobile=%s', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    let finishRetry!: () => void
    const preview = vi.spyOn(drafts, mobile ? 'openExcelPreviewInDingTalk' : 'downloadExcelPreview')
      .mockRejectedValueOnce(new Error('生成 Excel 预览超时，请重试（请求编号 synthetic-preview）'))
      .mockImplementationOnce(() => new Promise<void>(resolve => { finishRetry = resolve }))
    const wrapper = mount(ExpenseSummaryCard, { props: { mobile }, global: { plugins: [ElementPlus] } })
    const action = wrapper.get('.excel-download-action button')
    const defaultLabel = mobile ? '打开 Excel' : '预览 Excel'
    expect(action.text()).toBe(defaultLabel)
    if (mobile) expect(action.attributes('data-testid')).toBe('mobile-excel-preview-button')
    else expect(wrapper.text()).not.toContain('生成并下载 Excel')
    await action.trigger('click')
    await flushPromises()
    expect(preview).toHaveBeenCalledOnce()

    const alert = wrapper.get('.excel-preview-failure')
    expect(action.element.compareDocumentPosition(alert.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(alert.text()).toContain('生成 Excel 预览超时')
    expect(alert.find('[aria-label="复制请求编号"]').exists()).toBe(true)
    expect(alert.findAll('button')).toHaveLength(1)
    expect(wrapper.findAll('.excel-download-action button')).toHaveLength(1)
    expect(action.text()).toBe('重试预览')
    expect(action.attributes('aria-describedby')).toBe(alert.get('.el-alert__title > span').attributes('id'))

    await action.trigger('click')
    await flushPromises()
    expect(preview).toHaveBeenCalledTimes(2)
    expect(action.text()).toBe('重试预览')
    expect(action.classes()).toContain('is-loading')
    expect(alert.text()).toContain('生成 Excel 预览超时')
    finishRetry()
    await flushPromises()
    expect(wrapper.find('.excel-preview-failure').exists()).toBe(false)
    expect(action.text()).toBe(defaultLabel)
    wrapper.unmount()
  })

  it.each([false, true])('coalesces preview clicks while preparing saved content, mobile=%s', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    let ready!: () => void
    const beforePreview = vi.fn(() => new Promise<void>((resolve) => { ready = resolve }))
    const download = vi.spyOn(drafts, mobile ? 'openExcelPreviewInDingTalk' : 'downloadExcelPreview').mockResolvedValue(undefined)
    const wrapper = mount(ExpenseSummaryCard, { props: { mobile, beforePreview }, global: { plugins: [ElementPlus] } })
    await wrapper.get('button').trigger('click')
    await wrapper.get('button').trigger('click')
    expect(beforePreview).toHaveBeenCalledOnce()
    ready()
    await flushPromises()
    expect(download).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true])('drops a prepared preview after changing drafts, mobile=%s', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    let ready!: () => void
    const beforePreview = () => new Promise<void>((resolve) => { ready = resolve })
    const download = vi.spyOn(drafts, mobile ? 'openExcelPreviewInDingTalk' : 'downloadExcelPreview').mockResolvedValue(undefined)
    const wrapper = mount(ExpenseSummaryCard, { props: { mobile, beforePreview }, global: { plugins: [ElementPlus] } })
    await wrapper.get('button').trigger('click')
    drafts.currentDraft = { ...draft(), id: 'replacement-draft' }
    ready()
    await flushPromises()
    expect(download).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('does not announce an old download after switching drafts, mobile=%s', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    let ready!: () => void
    vi.spyOn(drafts, mobile ? 'openExcelPreviewInDingTalk' : 'downloadExcelPreview')
      .mockImplementation(() => new Promise<void>((resolve) => { ready = resolve }))
    const success = vi.spyOn(shortNotice, 'success')
    const wrapper = mount(ExpenseSummaryCard, { props: { mobile }, global: { plugins: [ElementPlus] } })
    await wrapper.get('button').trigger('click')
    drafts.currentDraft = { ...draft(), id: 'replacement-draft' }
    ready()
    await flushPromises()
    expect(success).not.toHaveBeenCalled()
    success.mockRestore()
    wrapper.unmount()
  })

  it.each([
    { mobile: false, platform: 'Macintosh' },
    { mobile: true, platform: 'Android' },
  ])('opens the saved workbook in the page viewer on $platform DingTalk', async ({ mobile, platform }) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(`${platform} DingTalk/9.0.10`)
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const native = vi.spyOn(drafts, 'openExcelPreviewInDingTalk')
    const download = vi.spyOn(drafts, 'downloadExcelPreview')
    const beforePreview = vi.fn(async () => undefined)
    const openDocumentPreview = vi.fn()
    const wrapper = mount(ExpenseSummaryCard, {
      props: { mobile, beforePreview, openDocumentPreview }, global: { plugins: [ElementPlus] },
      slots: { submission: ({ openPreview }) => h('button', { onClick: openPreview }, '报销单.xlsx') },
    })
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(beforePreview).toHaveBeenCalledBefore(openDocumentPreview)
    expect(openDocumentPreview).toHaveBeenCalledWith('excel', wrapper.get('button').element)
    expect(native).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('cancels a historical native workbook request when the history closes', async () => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const native = vi.spyOn(drafts, 'openExcelPreviewInDingTalk')
      .mockImplementation((_history, signal) => new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('已取消', 'AbortError')), { once: true })
      }))
    const wrapper = mount(ExpenseSummaryCard, {
      props: { mobile: true, history: true }, global: { plugins: [ElementPlus] },
    })
    await wrapper.get('button').trigger('click')
    const signal = native.mock.calls[0]?.[1]
    expect(native).toHaveBeenCalledWith(true, signal)
    expect(signal?.aborted).toBe(false)
    wrapper.unmount()
    expect(signal?.aborted).toBe(true)
  })

  it.each([false, true])('shows the subsidy error and blocks both preview paths, mobile=%s', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const download = vi.spyOn(drafts, 'downloadExcelPreview').mockResolvedValue(undefined)
    const open = vi.spyOn(drafts, 'openExcelPreviewInDingTalk').mockResolvedValue(undefined)
    const beforePreview = vi.fn()
    const wrapper = mount(ExpenseSummaryCard, {
      props: { mobile, beforePreview, previewDisabledReason: '请补齐每个非补助时段的日期和出发时段' },
      global: { plugins: [ElementPlus] },
    })
    expect(wrapper.get('button').attributes()).toHaveProperty('disabled')
    expect(wrapper.get('.field-error').text()).toBe('请补齐每个非补助时段的日期和出发时段')
    await wrapper.get('button').trigger('click')
    expect(beforePreview).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([
    { kind: 'travel', mobile: false },
    { kind: 'travel', mobile: true },
    { kind: 'general', mobile: false },
    { kind: 'general', mobile: true },
  ] as const)('deduplicates matching preview errors for $kind, mobile=$mobile', async ({ kind, mobile }) => {
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = kind
    drafts.currentDraft = draft()
    const expense = useExpenseStore()
    const error = kind === 'general' ? '请逐项选择费用科目' : '请补全每条费用明细的发生日期'
    expense.calculationError = error
    const beforePreview = vi.fn()
    const download = vi.spyOn(drafts, 'downloadExcelPreview').mockResolvedValue(undefined)
    const open = vi.spyOn(drafts, 'openExcelPreviewInDingTalk').mockResolvedValue(undefined)
    const previewState = reactive({ mobile, beforePreview, previewDisabledReason: error })
    const wrapper = mount({ setup: () => () => h(ExpenseSummaryCard, previewState) }, {
      global: { plugins: [ElementPlus] },
    })
    const button = wrapper.get('.excel-download-action button')
    expect(wrapper.text().split(error)).toHaveLength(2)
    expect(wrapper.find('.excel-download-action .field-error').exists()).toBe(false)
    expect(wrapper.find('.excel-preview-help').exists()).toBe(false)
    expect(button.attributes()).toHaveProperty('disabled')
    expect(wrapper.get(`[id="${button.attributes('aria-describedby')}"]`).text()).toBe(error)
    await button.trigger('click')
    expect(beforePreview).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()

    previewState.previewDisabledReason = '请先处理全部待确认的材料'
    await nextTick()
    const previewError = wrapper.get('.excel-download-action .field-error')
    expect(previewError.text()).toBe('请先处理全部待确认的材料')
    expect(wrapper.get('.el-alert').text()).toContain(error)
    expect(button.attributes('aria-describedby')).toBe(previewError.attributes('id'))
    expect(button.attributes()).toHaveProperty('disabled')

    expense.calculationError = ''
    previewState.previewDisabledReason = ''
    await nextTick()
    expect(wrapper.find('.el-alert').exists()).toBe(false)
    expect(wrapper.find('.field-error').exists()).toBe(false)
    expect(wrapper.find('.excel-preview-help').exists()).toBe(false)
    expect(button.attributes('aria-describedby')).toBeUndefined()
    expect(button.attributes('disabled')).toBeUndefined()
    await button.trigger('click')
    await flushPromises()
    expect(beforePreview).toHaveBeenCalledOnce()
    expect(mobile ? open : download).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true])('keeps the reason when the summary alert is not rendered, mobile=%s', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const expense = useExpenseStore()
    const error = '出差补助金额计算失败，请重试'
    expense.calculationError = error
    const previewState = reactive({ mobile, previewOnly: true, readonly: false, previewDisabledReason: error })
    const wrapper = mount({ setup: () => () => h(ExpenseSummaryCard, previewState) }, {
      global: { plugins: [ElementPlus] },
    })
    const button = wrapper.get('.excel-download-action button')
    expect(wrapper.find('.el-alert').exists()).toBe(false)
    expect(wrapper.get('.field-error').text()).toBe(error)
    expect(button.attributes()).toHaveProperty('disabled')
    expect(button.attributes('aria-describedby')).toBe(wrapper.get('.field-error').attributes('id'))

    previewState.previewOnly = false
    previewState.readonly = true
    await nextTick()
    expect(wrapper.find('.el-alert').exists()).toBe(false)
    expect(wrapper.get('.field-error').text()).toBe(error)
    expect(button.attributes()).toHaveProperty('disabled')
    wrapper.unmount()
  })

  it.each([
    { kind: 'general', mobile: false },
    { kind: 'general', mobile: true },
    { kind: 'travel', mobile: false },
    { kind: 'travel', mobile: true },
  ] as const)('shows restored incomplete items consistently for $kind, mobile=$mobile', ({ kind, mobile }) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.reimbursementKind = kind
    const expense = useExpenseStore()
    expense.items = [{
      id: 'incomplete-item', source: 'manual', category: 'other',
      displayDate: '', description: '合成待补费用', amount: '10.00',
      receiptCount: 1, warnings: [],
    }]
    const reason = expense.itemReadinessError
    expect(expense.calculationError).toBe('')
    const wrapper = mount(ExpenseSummaryCard, {
      props: { mobile, previewDisabledReason: reason },
      global: { plugins: [ElementPlus] },
    })
    expect(wrapper.get('.el-alert').text()).toContain(reason)
    expect(wrapper.find('.excel-download-action .field-error').exists()).toBe(false)
    expect(wrapper.get('.excel-download-action button').attributes()).toHaveProperty('disabled')
    wrapper.unmount()
  })

  it.each([
    { kind: 'general', mobile: false }, { kind: 'general', mobile: true },
    { kind: 'travel', mobile: false }, { kind: 'travel', mobile: true },
  ] as const)('displays the exact limit and refuses larger totals for $kind, mobile=$mobile', async ({ kind, mobile }) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.reimbursementKind = kind
    const expense = useExpenseStore()
    const item = {
      id: 'synthetic-large', source: 'manual', category: 'other',
      date: '2026-11-30', displayDate: '2026-11-30', description: '合成大额费用',
      amount: '999999999999.99', receiptCount: 1, warnings: [], subjectValue: 'synthetic-subject',
    } as const
    expense.items = [{ ...item, warnings: [] }]
    const wrapper = mount(ExpenseSummaryCard, { props: { mobile }, global: { plugins: [ElementPlus] } })
    try {
      expect(wrapper.get('.grand-total').text()).toContain('¥999999999999.99')
      expense.items.push({ ...item, id: 'synthetic-extra', amount: '0.01', warnings: [] })
      await nextTick()
      expect(wrapper.get('.grand-total').text()).toContain('超出上限')
      expect(wrapper.get('.el-alert').text()).toContain('报销金额合计不能超过')
      expect(wrapper.get('.excel-download-action button').attributes()).toHaveProperty('disabled')
      expense.items = Array.from({ length: 91 }, (_, index) => ({ ...item, id: String(index), warnings: [] }))
      await nextTick()
      expect(wrapper.get('.grand-total').text()).toContain('超出上限')
      expense.items = []
      await nextTick()
      expect(wrapper.get('.grand-total').text()).toContain('¥0.00')
      expect(wrapper.find('.el-alert').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps the saved limit warning when an incomplete row blocks recalculation, mobile=%s', async mobile => {
    const saved: ReimbursementDraft = draft()
    saved.input.items = [{
      category: 'other', date: null, displayDate: '', description: '合成待补费用',
      amount: '999999999800.00', receiptCount: 1,
    }]
    saved.input.trips = [{
      relatedApprovalId: 'synthetic-trip', tripType: 'business',
      startDate: '2026-09-01', startTime: '09:00', endDate: '2026-09-02', endTime: '18:00',
    }]
    saved.totals = {
      totalExceeded: true, totalAmount: null, uppercaseAmount: null, expenseTotal: '0.00',
      subsidyTotal: '200.00', receiptCount: 0,
      subsidy: { tripType: 'business', calendarDays: 2, effectiveDays: '2', dailyRate: '100.00', total: '200.00' },
    }
    useReimbursementDraftStore().currentDraft = saved
    const expense = useExpenseStore()
    expense.hydrateFromDraft(saved, [])
    const calculate = vi.spyOn(expenseApi, 'calculateTotals').mockRejectedValue(new Error('未完成行不能重算'))
    const global = { plugins: [ElementPlus] }
    const wrapper = mobile ? mount(MobileStepFooter, {
      global, props: { steps: ['费用', '核对'], current: 0, readonly: false, canReplace: false,
        replacing: false, submitting: false, submitReason: '' },
    }) : mount(ExpenseSummaryCard, { global })
    try {
      const total = wrapper.get(mobile ? '.mobile-footer-total strong' : '.grand-total strong')
      expect(total.text()).toBe('超出上限')
      expense.syncSubsidyApprovals([
        { processInstanceId: 'synthetic-trip', startDate: '2026-09-01', endDate: '2026-09-02' },
      ])
      await expense.refreshCalculations()
      expect(calculate).not.toHaveBeenCalled()
      expect(total.text()).toBe('超出上限')
      expense.items[0]!.amount = '999999999799.99'
      await nextTick()
      expect(total.text()).toBe('待计算')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('allows correction after a higher daily rate put the saved draft over the limit, mobile=%s', async (mobile) => {
    const saved: ReimbursementDraft = draft()
    saved.input.items = [{
      category: 'rail_fare', date: '2026-09-01', displayDate: '9月1日', description: '合成车票',
      amount: '999999999550.00', receiptCount: 1,
    }]
    saved.input.trips = [{
      relatedApprovalId: 'synthetic-trip', tripType: 'short_term_project',
      startDate: '2026-09-01', startTime: '09:00', endDate: '2026-09-03', endTime: '18:00',
    }]
    saved.totals = {
      totalExceeded: true, totalAmount: null, uppercaseAmount: null, expenseTotal: '999999999550.00',
      subsidyTotal: '450.00', receiptCount: 1,
      subsidy: { tripType: 'short_term_project', calendarDays: 3, effectiveDays: '3', dailyRate: '150.00', total: '450.00' },
    }
    useReimbursementDraftStore().currentDraft = saved
    const expense = useExpenseStore()
    expense.hydrateFromDraft(saved, [])
    const calculate = vi.spyOn(expenseApi, 'calculateTotals')
      .mockRejectedValueOnce({ isAxiosError: true, response: { data: {
        requestId: 'synthetic-rate-change',
        error: { code: 'REIMBURSEMENT_TOTAL_EXCEEDED', message: '报销金额合计不能超过 999999999999.99 元' },
      } } })
      .mockResolvedValueOnce({
        expenseTotal: '999999999549.99', subsidyTotal: '450.00', totalAmount: '999999999999.99',
        receiptCount: 1, uppercaseAmount: '玖仟玖佰玖拾玖亿玖仟玖佰玖拾玖万玖仟玖佰玖拾玖元玖角玖分',
        subsidy: saved.totals.subsidy,
      })
    const wrapper = mount(ExpenseSummaryCard, { props: { mobile }, global: { plugins: [ElementPlus] } })
    try {
      expect(expense.items[0]?.amount).toBe('999999999550.00')
      expect(expense.calculationsCurrent).toBe(false)
      expect(expense.displayTotal).toBeNull()
      expect(wrapper.get('.grand-total').text()).toContain('超出上限')
      expect(wrapper.get('.el-alert').text()).toContain('报销金额合计不能超过')
      expect(wrapper.get('.excel-download-action button').attributes()).toHaveProperty('disabled')
      await expense.refreshCalculations()
      await nextTick()
      expect(wrapper.get('.grand-total').text()).toContain('超出上限')
      expect(wrapper.get('.request-reference').text()).toContain('synthetic-rate-change')
      expense.items[0]!.amount = '999999999549.99'
      await nextTick()
      expect(expense.expenseLimitError).toBe('')
      expect(wrapper.get('.grand-total').text()).not.toContain('超出上限')
      expect(expense.calculationsCurrent).toBe(false)
      await expense.refreshCalculations()
      await nextTick()
      expect(expense.calculationsCurrent).toBe(true)
      expect(wrapper.get('.grand-total').text()).toContain('¥999999999999.99')
      expect(wrapper.find('.el-alert').exists()).toBe(false)
    } finally {
      calculate.mockRestore()
      wrapper.unmount()
    }
  })

  it.each([false, true])('keeps recalculation available for a deduplicated calculation failure, mobile=%s', async (mobile) => {
    useReimbursementDraftStore().currentDraft = draft()
    const expense = useExpenseStore()
    const error = '出差补助金额计算失败，请重试（请求编号 synthetic-total-id）'
    expense.calculationError = error
    const recalculate = vi.spyOn(expense, 'refreshCalculations').mockResolvedValue(undefined)
    const wrapper = mount(ExpenseSummaryCard, {
      props: { mobile, previewDisabledReason: error },
      global: { plugins: [ElementPlus] },
    })
    const alert = wrapper.get('.summary-calculation-error')
    expect(alert.text()).toContain('出差补助金额计算失败')
    expect(alert.text()).not.toContain('请重试')
    expect(alert.get('.request-reference').text()).toContain('synthetic-total-id')
    expect(wrapper.text().split('出差补助金额计算失败')).toHaveLength(2)
    await alert.get('.el-alert__description button').trigger('click')
    expect(recalculate).toHaveBeenCalledOnce()
    expect(wrapper.get('.excel-download-action button').attributes()).toHaveProperty('disabled')
    wrapper.unmount()
  })
})
