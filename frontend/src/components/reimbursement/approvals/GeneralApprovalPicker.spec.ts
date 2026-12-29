import ElementPlus from 'element-plus'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DefineComponent } from 'vue'

import { getGeneralApprovalTemplates, getSavedGeneralApprovals, listGeneralApprovals } from '@/api/reimbursements'
import { deferred } from '@/tests/deferred'
import type { GeneralApproval, GeneralApprovalSearchResult } from '@/types/reimbursements'
import GeneralApprovalPicker from './GeneralApprovalPicker.vue'

vi.mock('@/api/reimbursements', () => ({
  listGeneralApprovals: vi.fn(),
  getGeneralApprovalTemplates: vi.fn(),
  getSavedGeneralApprovals: vi.fn(),
}))

const first: GeneralApproval = {
  processInstanceId: 'synthetic-first', title: '合成采购审批', businessId: 'SYNTHETIC-FIRST',
  processCode: 'synthetic-purchase',
  status: 'COMPLETED', result: 'agree', createdAt: '2026-11-10T01:00:00Z',
}
const last: GeneralApproval = { ...first, processInstanceId: 'synthetic-last', title: '合成后续审批',
  businessId: 'SYNTHETIC-LAST', createdAt: '2026-11-11T01:00:00Z' }

const types = [
  { processCode: 'synthetic-purchase', name: '采购申请' },
  { processCode: 'synthetic-travel', name: '境内出差申请' },
]

const mounted: VueWrapper[] = []
function mountPicker(mobile: boolean, attachTo?: HTMLElement) {
  // Keep props typed for the native TypeScript pass, which uses the generic Vue shim.
  const component = GeneralApprovalPicker as DefineComponent<{
    modelValue: string[]; draftId: string; savedApprovals: GeneralApproval[]; mobile: boolean
    active: boolean; readonly: boolean; busy: boolean; saveError: string; expanded: boolean
  }>
  const wrapper = mount(component, {
    attachTo,
    props: { modelValue: [], draftId: 'synthetic-draft', savedApprovals: [], mobile,
      active: true, readonly: false, busy: false, saveError: '', expanded: false },
    global: { plugins: [ElementPlus] },
  })
  mounted.push(wrapper)
  return wrapper
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-25T08:00:00Z'))
  vi.resetAllMocks()
  vi.mocked(listGeneralApprovals).mockResolvedValue({ items: [], complete: true })
  vi.mocked(getGeneralApprovalTemplates).mockResolvedValue({ items: [], complete: true, templates: types })
  vi.mocked(getSavedGeneralApprovals).mockResolvedValue({ items: [], failures: [], requestId: undefined })
  window.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  vi.useRealTimers()
})

async function openPicker(wrapper: ReturnType<typeof mountPicker>, props: {
  modelValue?: string[]; savedApprovals?: GeneralApproval[]
} = {}) {
  await wrapper.setProps({ expanded: true, ...props })
  await flushPromises()
  const select = wrapper.getComponent({ name: 'ElSelect' })
  if (!select.props('modelValue')) select.vm.$emit('change', types[0]!.processCode)
  await flushPromises()
}

describe.each([false, true])('automatic general approval search, mobile=%s', (mobile) => {
  it('toggles general approval rows without changing selection while copying or read-only', async () => {
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first], complete: true })
    const wrapper = mountPicker(mobile, document.body)
    await openPicker(wrapper)
    const row = wrapper.get('.travel-approval-row')
    const number = row.get('.approval-business-id')
    const selection = window.getSelection()!
    selection.selectAllChildren(number.element)
    try {
      await number.trigger('click')
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    } finally {
      selection.removeAllRanges()
    }
    // Some touch browsers dispatch a click on release without creating a selection.
    const press = new Event('pointerdown', { bubbles: true })
    Object.defineProperty(press, 'pointerType', { value: 'touch' })
    number.element.dispatchEvent(press)
    const release = new MouseEvent('click', { bubbles: true, detail: 1 })
    Object.defineProperty(release, 'timeStamp', { value: press.timeStamp + 850 })
    number.element.dispatchEvent(release)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    await row.trigger('pointerdown', { pointerType: 'touch' })
    await row.get('strong').trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([[[first.processInstanceId]]])
    await wrapper.setProps({ modelValue: [first.processInstanceId], busy: true })
    await wrapper.setProps({ busy: false, readonly: true })
    await number.trigger('click')
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
    await wrapper.setProps({ readonly: false })
    await number.trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([[[first.processInstanceId]], [[]]])
  })

  it('allows only removal by row click at the approval limit', async () => {
    const savedApprovals = Array.from({ length: 20 }, (_, index) => ({
      ...first, processInstanceId: `saved-${index}`,
    }))
    const modelValue = savedApprovals.map(item => item.processInstanceId)
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [last], complete: true })
    const wrapper = mountPicker(mobile, document.body)
    await openPicker(wrapper, { modelValue, savedApprovals })
    await wrapper.get('.travel-approval-row:not(.is-selected)').trigger('click')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    await wrapper.get('.travel-approval-row.is-selected').trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([[modelValue.slice(1)]])
  })

  it('keeps the last partial failure visible until the same-range retry finishes', async () => {
    const partial = (requestId: string): Awaited<ReturnType<typeof listGeneralApprovals>> => ({
      items: [first], complete: false, incompleteReasons: ['detail', 'timeout'],
      requestId, reused: true,
    })
    const pending = deferred<Awaited<ReturnType<typeof listGeneralApprovals>>>()
    vi.mocked(listGeneralApprovals)
      .mockResolvedValueOnce(partial('synthetic-first-failure'))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ items: [first], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    const retry = () => wrapper.findAll('button').find(button => button.text() === '重试查询')!
    const original = retry().element
    await retry().trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('synthetic-first-failure')
    expect(wrapper.text()).toContain(first.title)
    expect(retry().element).toBe(original)
    pending.resolve(partial('synthetic-second-failure'))
    await flushPromises()
    expect(wrapper.text()).toContain('synthetic-second-failure')
    expect(wrapper.text()).not.toContain('synthetic-first-failure')
    await retry().trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('synthetic-second-failure')
    expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
  })

  it('adds codes only to duplicate template names and queries the selected code', async () => {
    const duplicate = { processCode: 'synthetic-other', name: '采购申请' }
    vi.mocked(getGeneralApprovalTemplates).mockResolvedValueOnce({
      items: [], complete: true, templates: [...types, duplicate],
    })
    const wrapper = mountPicker(mobile)
    await wrapper.setProps({ expanded: true })
    await flushPromises()
    const options = wrapper.findAllComponents({ name: 'ElOption' })
    expect(options.map(option => option.props('label'))).toEqual([
      '采购申请（synthetic-purchase）', '境内出差申请', '采购申请（synthetic-other）',
    ])
    wrapper.getComponent({ name: 'ElSelect' }).vm.$emit('change', options[2]!.props('value'))
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledWith({ processCode: duplicate.processCode }, expect.any(AbortSignal))
  })

  it('keeps a known category usable when a later directory page times out', async () => {
    vi.mocked(getGeneralApprovalTemplates).mockResolvedValueOnce({
      items: [], templates: types.slice(0, 1), complete: false,
      incompleteReasons: ['directory', 'timeout'], batchIncompleteReasons: ['directory', 'timeout'],
      requestId: 'synthetic-directory-timeout',
    })
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({
      items: [first], templates: types.slice(0, 1), complete: false,
      incompleteReasons: ['directory', 'timeout'], batchIncompleteReasons: ['directory', 'timeout'],
      requestId: 'synthetic-category-timeout',
    }).mockResolvedValueOnce({ items: [first], templates: types, complete: true })
    const wrapper = mountPicker(mobile)
    await wrapper.setProps({ expanded: true })
    await flushPromises()
    expect(wrapper.text()).toContain('等待钉钉响应超时')
    expect(wrapper.text()).toContain('请求编号 synthetic-directory-timeout')
    expect(wrapper.findAllComponents({ name: 'ElOption' }).map(option => option.props('label')))
      .toEqual(['采购申请'])
    expect(listGeneralApprovals).not.toHaveBeenCalled()

    await openPicker(wrapper)
    expect(listGeneralApprovals).toHaveBeenCalledWith({ processCode: types[0]!.processCode }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain('请求编号 synthetic-category-timeout')
    expect(wrapper.text()).not.toContain('synthetic-directory-timeout')

    await wrapper.get('.travel-query-button').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).not.toContain('synthetic-category-timeout')
    expect(wrapper.findAllComponents({ name: 'ElOption' })).toHaveLength(2)
  })

  it('shows the directory limit while still allowing a loaded category to be queried', async () => {
    const capped: GeneralApprovalSearchResult = {
      items: [], templates: types.slice(0, 1), complete: false,
      incompleteReasons: ['directoryLimit'], batchIncompleteReasons: ['directoryLimit'],
      requestId: 'synthetic-directory-limit',
    }
    vi.mocked(getGeneralApprovalTemplates).mockResolvedValueOnce(capped)
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ ...capped, items: [first] })
    const wrapper = mountPicker(mobile)
    await wrapper.setProps({ expanded: true })
    await flushPromises()

    expect(wrapper.text()).toContain('审批模板目录达到读取上限')
    expect(wrapper.text()).toContain('请求编号 synthetic-directory-limit')
    expect(wrapper.text()).not.toContain('重新加载')
    expect(wrapper.findAllComponents({ name: 'ElOption' })).toHaveLength(1)
    await openPicker(wrapper)
    expect(listGeneralApprovals).toHaveBeenCalledOnce()
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).not.toContain('重试查询')
  })

  it.each([
    ['permission', '请联系管理员开通后再试'],
    ['rate', '触发短时限流'],
    ['date', '请在最近 365 个自然日内选择不超过 30 天的范围'],
    ['timeout', '等待钉钉响应超时'],
  ] as const)('explains a partial %s result without losing the candidate', async (reason, message) => {
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({
      items: [first], complete: false, incompleteReasons: ['list', reason],
      requestId: 'synthetic-approval-support',
    })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()

    expect(wrapper.text()).toContain(message)
    expect(wrapper.text()).toContain('请求编号 synthetic-approval-support')
    expect(wrapper.text()).toContain(first.title)
    expect(listGeneralApprovals).toHaveBeenCalledOnce()
    if (reason === 'date') {
      expect(wrapper.text()).not.toContain('重新加载')
      if (mobile) expect(wrapper.get('[aria-label="筛选审批"]').attributes('aria-expanded')).toBe('true')
    }
  })

  it.each([true, false])('explains empty directories and keeps saved approvals removable (restricted=%s)', async restricted => {
    vi.mocked(getGeneralApprovalTemplates).mockResolvedValue({
      items: [], templates: [], complete: true,
      queryPolicy: { revision: 'a'.repeat(64), restricted, excludedTemplateCount: restricted ? 2 : 0 },
    })
    const wrapper = mountPicker(mobile)
    await wrapper.setProps({ expanded: true, savedApprovals: [first], modelValue: [first.processInstanceId] })
    await flushPromises()
    const reason = restricted ? '管理员设置的范围内暂无可查审批类别' : '当前没有可查询的审批类别'
    expect(wrapper.text()).toContain(reason + '，已有审批关联保留。')
    expect(wrapper.text()).not.toContain('部分审批类型已排除')
    expect(wrapper.get('.travel-approval-row').text()).toContain(first.title)
    await wrapper.get('.travel-approval-row input[type="checkbox"]').setValue(false)
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([[]])
    await wrapper.setProps({ modelValue: [], savedApprovals: [] })
    expect(wrapper.get('.approval-query-empty').text()).toBe(reason)
    expect(wrapper.text()).not.toContain('已有审批关联保留')
    expect(listGeneralApprovals).not.toHaveBeenCalled()
  })

  it('describes an empty result as the configured range when some templates are excluded', async () => {
    vi.mocked(listGeneralApprovals).mockResolvedValue({
      items: [], complete: true,
      queryPolicy: { revision: 'a'.repeat(64), restricted: true, excludedTemplateCount: 3 },
    })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    expect(wrapper.get('[data-testid="general-approval-policy-help"]').text()).toContain('按管理员设置的模板范围')
    expect(wrapper.text()).toContain('管理员设置的查询范围内暂无符合条件的审批')
    await wrapper.setProps({ readonly: true })
    expect(wrapper.find('[data-testid="general-approval-policy-help"]').exists()).toBe(false)
  })

  it('keeps and allows removing a saved association outside the configured candidate range', async () => {
    vi.mocked(listGeneralApprovals).mockResolvedValue({
      items: [], complete: true,
      queryPolicy: { revision: 'a'.repeat(64), restricted: true, excludedTemplateCount: 1 },
    })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [first.processInstanceId], savedApprovals: [first] })
    await flushPromises()
    const row = wrapper.findAll('.travel-approval-row').find(row => row.text().includes(first.title))!
    expect(row.text()).toContain('已关联')
    expect(row.text()).toContain('不在当前查询结果')
    expect(wrapper.get('[aria-live="polite"] .field-help').text()).toBe('管理员设置的查询范围内暂无符合条件的审批')
    await row.get('input[type="checkbox"]').setValue(false)
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([[]])
  })

  it('shows query limits and queries an earlier range of at most 30 days', async () => {
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    if (mobile) await wrapper.get('button[aria-label="筛选审批"]').trigger('click')
    expect(wrapper.get('.travel-query-help').text()).toContain('单次最多 30 天，可查近 365 天')
    expect(wrapper.text().match(/本人发起/g)).toHaveLength(1)
    expect(listGeneralApprovals).toHaveBeenCalledTimes(1)
    const picker = wrapper.getComponent({ name: 'ElDatePicker' })
    expect(picker.props('modelValue')).toEqual(['2026-10-27', '2026-11-25'])
    picker.vm.$emit('calendar-change', [new Date(2025, 10, 26), null])
    await flushPromises()
    expect(picker.props('disabledDate')(new Date(2025, 11, 26))).toBe(true)
    expect(picker.props('disabledDate')(new Date(2025, 11, 25))).toBe(false)
    expect(listGeneralApprovals).toHaveBeenCalledTimes(1)
    picker.vm.$emit('update:modelValue', ['2025-11-26', '2025-12-26'])
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text() === '查询审批')!.trigger('click')
    expect(wrapper.text()).toContain('单次查询最多 30 天')
    expect(listGeneralApprovals).toHaveBeenCalledTimes(1)
    picker.vm.$emit('update:modelValue', ['2025-11-26', '2025-12-25'])
    await flushPromises()
    expect(picker.props('disabledDate')(new Date(2025, 10, 26))).toBe(false)
    expect(picker.props('disabledDate')(new Date(2025, 10, 25))).toBe(true)
    await wrapper.findAll('button').find(button => button.text() === '查询审批')!.trigger('click')
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: types[0]!.processCode,
      from: '2025-11-26', to: '2025-12-25',
    }, expect.any(AbortSignal))
    expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
  })

  it('shows recent results without a notice and clears them on draft change', async () => {
    vi.mocked(listGeneralApprovals).mockResolvedValue({ items: [first], complete: true, reused: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).not.toContain('已复用近')
    expect(wrapper.text()).not.toContain('当前范围已查完')
    await wrapper.setProps({ readonly: true })
    expect(wrapper.get('.travel-query-button').attributes('disabled')).toBeDefined()
    await wrapper.setProps({ draftId: 'another-synthetic-draft', busy: true, readonly: false })
    expect(wrapper.findAll('.travel-approval-row')).toHaveLength(0)
    expect(listGeneralApprovals).toHaveBeenCalledTimes(1)
  })

  it('explicitly refreshes cached results without replaying refresh on continuation', async () => {
    vi.mocked(listGeneralApprovals)
      .mockResolvedValueOnce({ items: [first], complete: true, reused: true })
      .mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'fresh-next' })
      .mockResolvedValueOnce({ items: [last], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenNthCalledWith(1, { processCode: types[0]!.processCode }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(first.title)
    await wrapper.findAll('button').find(button => button.text() === '查询审批')!.trigger('click')
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenNthCalledWith(2, { processCode: types[0]!.processCode, refresh: true }, expect.any(AbortSignal))
    expect(listGeneralApprovals).toHaveBeenNthCalledWith(3, { processCode: types[0]!.processCode, cursor: 'fresh-next' }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
  })

  it('allows recent information on a new date query and forces a fresh read on the next explicit refresh', async () => {
    vi.mocked(listGeneralApprovals)
      .mockResolvedValueOnce({ items: [first], complete: true })
      .mockResolvedValueOnce({ items: [first], complete: true, reused: true })
      .mockResolvedValueOnce({ items: [{ ...first, status: 'RUNNING', result: null }], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [first.processInstanceId], savedApprovals: [first] })
    await flushPromises()
    if (mobile) await wrapper.get('button[aria-label="筛选审批"]').trigger('click')
    const picker = wrapper.getComponent({ name: 'ElDatePicker' })
    picker.vm.$emit('update:modelValue', ['2026-11-01', '2026-11-25'])
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text() === '查询审批')!.trigger('click')
    await flushPromises()
    const range = { from: '2026-11-01', to: '2026-11-25' }
    expect(listGeneralApprovals).toHaveBeenNthCalledWith(2, { ...range, processCode: types[0]!.processCode }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    await wrapper.findAll('button').find(button => button.text() === '查询审批')!.trigger('click')
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenNthCalledWith(3, { processCode: types[0]!.processCode, ...range, refresh: true }, expect.any(AbortSignal))
    expect(wrapper.get('.travel-approval-row').text()).toContain('审批中')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })

  it.each(['error', 'partial'] as const)('preserves results and explains an API quota limit from a %s response', async mode => {
    const message = '钉钉企业 API 调用额度已达上限，请管理员核对调用量与额度，额度恢复后再重试'
    const quotaError = Object.assign(new Error(message), {
      isAxiosError: true, response: { status: 503, data: { error: { code: 'DINGTALK_API_QUOTA_EXCEEDED', message } } },
    })
    const list = vi.mocked(listGeneralApprovals)
    list.mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'synthetic-quota-page' })
    if (mode === 'error') list.mockRejectedValueOnce(quotaError)
    else list.mockResolvedValueOnce({ items: [], complete: false, incompleteReasons: ['quota'] })
    list.mockRejectedValueOnce(quotaError)
    if (mode === 'partial') list.mockResolvedValueOnce({ items: [], complete: false, incompleteReasons: ['quota'] })
    list.mockResolvedValueOnce({ items: [last], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [last.processInstanceId], savedApprovals: [last] })
    await flushPromises()
    expect(wrapper.text()).toContain('调用额度已达上限')
    expect(wrapper.text()).toContain('管理员')
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).not.toContain('当前查询范围内没有符合条件的审批')
    await wrapper.setProps({ expanded: false })
    await openPicker(wrapper)
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
    const retry = () => wrapper.findAll('button').find(button => button.text() === '额度恢复后重试')!.trigger('click')
    await retry()
    await flushPromises()
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
    if (mode === 'partial') {
      await retry()
      await flushPromises()
      expect(wrapper.text()).toContain(first.title)
    }
    await retry()
    await flushPromises()
    expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
    expect(wrapper.text().includes(first.title)).toBe(mode === 'error')
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.text()).not.toContain('调用额度已达上限')
    expect(list).toHaveBeenCalledTimes(mode === 'error' ? 4 : 5)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })

  it.each([false, true])('starts a new default range after Shanghai midnight, had cursor=%s', async (hadCursor) => {
    const message = '钉钉企业 API 调用额度已达上限'
    const quotaError = {
      isAxiosError: true,
      response: { status: 503, data: { error: { code: 'DINGTALK_API_QUOTA_EXCEEDED', message } } },
    }
    const oldest = { ...first, createdAt: '2026-07-30T10:00:00+08:00' }
    const saved = { ...last, createdAt: '2026-07-30T11:00:00+08:00' }
    vi.setSystemTime(new Date('2026-11-26T15:59:59Z'))
    const list = vi.mocked(listGeneralApprovals)
    if (hadCursor) {
      list.mockResolvedValueOnce({ items: [oldest], complete: false, nextCursor: 'previous-day' })
      list.mockRejectedValueOnce(quotaError)
    } else {
      list.mockResolvedValueOnce({ items: [oldest], complete: false, incompleteReasons: ['quota'] })
    }
    list.mockRejectedValueOnce(quotaError)
    list.mockResolvedValueOnce({ items: [], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [saved.processInstanceId], savedApprovals: [saved] })
    await flushPromises()
    expect(wrapper.text()).toContain(oldest.title)

    vi.setSystemTime(new Date('2026-11-26T16:00:00Z'))
    const retry = () => wrapper.findAll('button').find(button => button.text() === '额度恢复后重试')!.trigger('click')
    await retry()
    await flushPromises()
    expect(list).toHaveBeenLastCalledWith({ processCode: types[0]!.processCode }, expect.any(AbortSignal))
    expect(wrapper.text()).not.toContain(oldest.title)
    expect(wrapper.text()).toContain(saved.title)
    expect(wrapper.get('[data-testid="general-approval-query-count"]').text()).toContain('已查到 0 张审批')

    await retry()
    await flushPromises()
    expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
    expect(wrapper.text()).toContain(saved.title)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })

  it('keeps candidates when a custom range is retried after Shanghai midnight', async () => {
    const range = { from: '2026-11-01', to: '2026-11-25' }
    vi.setSystemTime(new Date('2026-11-26T15:59:59Z'))
    const list = vi.mocked(listGeneralApprovals)
    list.mockResolvedValueOnce({ items: [], complete: true })
      .mockResolvedValueOnce({ items: [first], complete: false, incompleteReasons: ['quota'] })
      .mockRejectedValueOnce(new Error('合成查询暂时不可用'))
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    if (mobile) await wrapper.get('button[aria-label="筛选审批"]').trigger('click')
    const picker = wrapper.getComponent({ name: 'ElDatePicker' })
    picker.vm.$emit('update:modelValue', [range.from, range.to])
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text() === '查询审批')!.trigger('click')
    await flushPromises()

    vi.setSystemTime(new Date('2026-11-26T16:00:00Z'))
    await wrapper.findAll('button').find(button => button.text() === '额度恢复后重试')!.trigger('click')
    await flushPromises()
    expect(list).toHaveBeenLastCalledWith({ processCode: types[0]!.processCode, ...range }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain('合成查询暂时不可用')
  })

  it.each([false, true])('restarts an in-flight default query on a date picker day change, retry=%s', async retry => {
    vi.setSystemTime(new Date('2026-11-26T15:59:59Z'))
    const yesterday = deferred<GeneralApprovalSearchResult>()
    const list = vi.mocked(listGeneralApprovals)
      .mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'yesterday' })
    if (retry) list.mockRejectedValueOnce(new Error('等待合成审批超时'))
    list.mockReturnValueOnce(yesterday.promise)
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [last.processInstanceId], savedApprovals: [last] })
    expect(wrapper.text()).toContain(first.title)
    if (retry) await wrapper.get('[data-general-approval-retry]').trigger('click')
    const [query, signal] = list.mock.calls.at(-1)!
    expect(query.cursor).toBe('yesterday')
    vi.setSystemTime(new Date('2026-11-26T16:00:00Z'))
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(list).toHaveBeenLastCalledWith({ processCode: types[0]!.processCode }, expect.any(AbortSignal))
    expect(signal.aborted).toBe(true)
    yesterday.resolve({ items: [first], complete: true })
    await flushPromises()
    expect(wrapper.text()).not.toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })

  it.each([false, true])('auto-restarts across Shanghai midnight, cursor already sent=%s', async cursorSent => {
    const cutoff = new Date('2026-11-26T16:00:00Z')
    vi.setSystemTime(new Date(cutoff.getTime() - 1000))
    const list = vi.mocked(listGeneralApprovals)
    list.mockImplementationOnce(async () => {
      if (!cursorSent) vi.setSystemTime(cutoff)
      return { items: [first], complete: false, nextCursor: 'yesterday-page' }
    })
    if (cursorSent) {
      list.mockImplementationOnce(async () => {
        vi.setSystemTime(cutoff)
        throw { isAxiosError: true, response: { status: 422, data: {
          error: { code: 'GENERAL_APPROVAL_SEARCH_CURSOR_INVALID', message: '旧日期游标无效' },
        } } }
      })
    }
    list.mockResolvedValueOnce({ items: [], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [last.processInstanceId], savedApprovals: [last] })
    expect(list.mock.calls.map(([query]) => query.cursor)).toEqual(
      cursorSent ? [undefined, 'yesterday-page', undefined] : [undefined, undefined],
    )
    expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.text()).not.toContain(first.title)
    expect(wrapper.text()).not.toContain('旧日期游标无效')
  })

  it('restarts an invalidated cursor and retains candidates during a partial retry of an available category', async () => {
    const policy = { revision: 'old', restricted: false, excludedTemplateCount: 0 }
    vi.mocked(listGeneralApprovals)
      .mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'old-scope', queryPolicy: policy })
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 422, data: { error: {
          code: 'GENERAL_APPROVAL_SEARCH_CURSOR_INVALID', message: '查询条件或审批目录已变化，请重新查询',
        } } },
      })
      .mockResolvedValueOnce({
        items: [], complete: false, incompleteReasons: ['quota'],
        queryPolicy: { revision: 'updated', restricted: true, excludedTemplateCount: 1 },
      })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [last.processInstanceId], savedApprovals: [last] })
    await flushPromises()
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain('查询条件或审批目录已变化，请重新查询')
    await wrapper.findAll('button').find(button => button.text() === '重试查询')!.trigger('click')
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenNthCalledWith(3, { processCode: types[0]!.processCode }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.text()).toContain('按管理员设置的模板范围查询')
  })

  it('automatically restarts an expired cursor once while retaining candidates and associations', async () => {
    const expired = { isAxiosError: true, response: { status: 422, data: { error: {
      code: 'GENERAL_APPROVAL_SEARCH_CURSOR_EXPIRED', message: '审批续查进度已过期，请重试查询',
    } } } }
    const restarted = deferred<GeneralApprovalSearchResult>()
    const list = vi.mocked(listGeneralApprovals)
      .mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'expired-page' })
      .mockRejectedValueOnce(expired)
      .mockReturnValueOnce(restarted.promise)
      .mockRejectedValueOnce(expired)
    const wrapper = mountPicker(mobile)
    await wrapper.setProps({ expanded: true })
    await flushPromises()
    const picker = wrapper.getComponent({ name: 'ElDatePicker' })
    picker.vm.$emit('update:modelValue', ['2026-11-01', '2026-11-15'])
    await openPicker(wrapper, { modelValue: [last.processInstanceId], savedApprovals: [last] })
    const query = { from: '2026-11-01', to: '2026-11-15', processCode: types[0]!.processCode }
    expect(list.mock.calls.map(([params]) => params)).toEqual([
      query, { ...query, cursor: 'expired-page' }, query,
    ])
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.text()).not.toContain('审批续查进度已过期')

    restarted.resolve({ items: [], complete: false, nextCursor: 'another-expired-page' })
    await flushPromises()
    expect(list).toHaveBeenCalledTimes(4)
    expect(wrapper.text()).toContain('审批续查进度已过期')
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })

  it('keeps previous pages when a continuation accepts the same template scope under a new revision', async () => {
    vi.mocked(listGeneralApprovals)
      .mockResolvedValueOnce({
        items: [first], complete: false, nextCursor: 'same-scope',
        queryPolicy: { revision: 'old', restricted: true, excludedTemplateCount: 1 },
      })
      .mockResolvedValueOnce({
        items: [last], complete: true,
        queryPolicy: { revision: 'updated', restricted: true, excludedTemplateCount: 2 },
      })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.findAll('.travel-approval-row')).toHaveLength(2)
  })

  it('retains known candidates when a fresh search changes unrelated exclusions and fails partially', async () => {
    const retained = deferred<GeneralApprovalSearchResult>()
    const list = vi.mocked(listGeneralApprovals)
    list.mockResolvedValueOnce({
      items: [first], complete: true, queryPolicy: { revision: 'old', restricted: false, excludedTemplateCount: 0 },
    }).mockResolvedValueOnce({
      items: [], complete: false, templates: [types[0]!], incompleteReasons: ['detail'],
      batchIncompleteReasons: ['detail'], requestId: 'synthetic-fresh-failure',
      queryPolicy: { revision: 'new', restricted: true, excludedTemplateCount: 1 },
    }).mockReturnValueOnce(retained.promise)
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await wrapper.get('button.travel-query-button').trigger('click')
    await flushPromises()
    expect(list).toHaveBeenNthCalledWith(2, { processCode: types[0]!.processCode, refresh: true }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain('请求编号 synthetic-fresh-failure')
    await wrapper.findAll('button').find(button => button.text() === '重试查询')!.trigger('click')
    expect(list).toHaveBeenNthCalledWith(3, { processCode: types[0]!.processCode }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(first.title)
    retained.resolve({ items: [last], complete: true, reused: true })
    await flushPromises()
    expect(wrapper.text()).not.toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.text()).not.toContain('synthetic-fresh-failure')
  })

  it('instantly filters titles, numbers and descriptions without another query or changing types', async () => {
    const described = { ...first, summaryFields: [{ label: '预算项目', value: 'SYNTHETIC-42' }] }
    vi.mocked(listGeneralApprovals).mockResolvedValue({ items: [described, last], complete: true,
      templates: [{ processCode: first.processCode!, name: '采购申请' },
        { processCode: types[1]!.processCode, name: '境内出差申请' }] })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    const input = wrapper.get('input[aria-label="搜索本人审批"]')
    for (const query of ['采购', 'synthetic-first', '  synthetic-42  ', '预算项目']) {
      await input.setValue(query)
      expect(wrapper.findAll('.travel-approval-row').map(row => row.get('strong').text())).toEqual([first.title])
      await input.trigger('keyup', { key: 'Enter' })
      expect(listGeneralApprovals).toHaveBeenCalledOnce()
    }
    await input.setValue('没有匹配的合成条件')
    expect(wrapper.findAll('.travel-approval-row')).toHaveLength(0)
    expect(wrapper.get('[aria-live="polite"] .approval-query-empty').text()).toContain('当前已加载的审批中没有匹配结果')
    expect(wrapper.findAllComponents({ name: 'ElOption' }).map(option => option.props('label')))
      .toEqual(['采购申请', '境内出差申请'])
    await input.setValue('')
    expect(wrapper.findAll('.travel-approval-row')).toHaveLength(2)
    expect(listGeneralApprovals).toHaveBeenCalledOnce()
  })

  it('keeps streaming while the keyword changes and filters newly arriving matches immediately', async () => {
    const pending = deferred<GeneralApprovalSearchResult>()
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'keyword-page' })
      .mockReturnValueOnce(pending.promise)
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    const signal = vi.mocked(listGeneralApprovals).mock.calls[1]![1]
    await wrapper.get('input[aria-label="搜索本人审批"]').setValue('后续')
    expect(signal.aborted).toBe(false)
    expect(wrapper.text()).not.toContain('筛选条件已修改')
    expect(wrapper.findAll('.travel-approval-row')).toHaveLength(0)
    expect(wrapper.get('[data-testid="general-approval-query-progress"]').text()).toContain('当前筛选 0 张')
    pending.resolve({ items: [last], complete: true })
    await flushPromises()
    expect(wrapper.findAll('.travel-approval-row').map(row => row.get('strong').text())).toEqual([last.title])
    expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
    expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: types[0]!.processCode, cursor: 'keyword-page' }, expect.any(AbortSignal))
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
  })

  it('allows paging during streaming without moving the page and reorders when returning home', async () => {
    const pending = deferred<GeneralApprovalSearchResult>()
    const entries = Array.from({ length: 20 }, (_, index) => ({ ...first,
      processInstanceId: `synthetic-browse-${String(index).padStart(2, '0')}`, title: `原合成审批 ${index}` }))
    const incoming = Array.from({ length: 5 }, (_, index) => ({ ...last,
      processInstanceId: `synthetic-incoming-${index}`, title: `新合成审批 ${index}` }))
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: entries, complete: false, nextCursor: 'browse-page' })
      .mockReturnValueOnce(pending.promise)
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    expect(wrapper.get<HTMLButtonElement>('.el-pagination .btn-next').element.disabled).toBe(false)
    await wrapper.get('.el-pagination .btn-next').trigger('click')
    const pageTwo = wrapper.findAll('.travel-approval-row').map(row => row.get('strong').text())
    expect(pageTwo).toHaveLength(10)
    pending.resolve({ items: incoming, complete: true })
    await flushPromises()
    expect(wrapper.findAll('.travel-approval-row').map(row => row.get('strong').text())).toEqual(pageTwo)
    await wrapper.get('.el-pagination .btn-next').trigger('click')
    expect(wrapper.findAll('.travel-approval-row').map(row => row.get('strong').text()).sort())
      .toEqual(incoming.map(row => row.title).sort())
    await wrapper.get('.el-pagination .btn-prev').trigger('click')
    await wrapper.get('.el-pagination .btn-prev').trigger('click')
    expect(wrapper.findAll('.travel-approval-row').slice(0, 5).every(row => row.text().includes('新合成审批'))).toBe(true)
    await wrapper.get('.el-pagination .btn-next').trigger('click')
    await wrapper.get('input[aria-label="搜索本人审批"]').setValue('新合成审批')
    expect(wrapper.findAll('.travel-approval-row')).toHaveLength(5)
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
  })

  it('keeps selected approvals visible and removable when they do not match the filter', async () => {
    vi.mocked(listGeneralApprovals).mockResolvedValue({ items: [first, last], complete: true,
      templates: [{ processCode: first.processCode!, name: '采购申请' },
        { processCode: types[1]!.processCode, name: '境内出差申请' }] })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [first.processInstanceId], savedApprovals: [first] })
    await wrapper.get('input[aria-label="搜索本人审批"]').setValue('后续')
    expect(wrapper.findAll('.travel-approval-row')).toHaveLength(2)
    expect(wrapper.text()).toContain('已关联 · 不符合当前筛选')
    expect(wrapper.text()).not.toContain('当前已加载的审批中没有匹配结果')
    await wrapper.get('input[aria-label="搜索本人审批"]').setValue('没有匹配')
    const row = wrapper.get('.travel-approval-row')
    expect(row.get('strong').text()).toBe(first.title)
    expect(wrapper.findAll('.travel-approval-row')).toHaveLength(1)
    expect(wrapper.get('[aria-live="polite"] .field-help').text()).toBe('当前已加载的审批中没有匹配结果')
    await row.get('input[type="checkbox"]').setValue(false)
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([[]])
    expect(listGeneralApprovals).toHaveBeenCalledOnce()
  })

  it('keeps the category in the filter toolbar with only one selector in either mode', async () => {
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    expect(wrapper.findAllComponents({ name: 'ElSelect' })).toHaveLength(1)
    if (mobile) {
      const heading = wrapper.get('.approval-filter-heading')
      expect(heading.get('[aria-label="审批类别"]').isVisible()).toBe(true)
      expect(wrapper.get('fieldset').isVisible()).toBe(false)
      await heading.get('button[aria-label="筛选审批"]').trigger('click')
      expect(heading.get('button[aria-label="筛选审批"]').attributes('aria-expanded')).toBe('true')
      expect(wrapper.get('fieldset').attributes('style')).not.toContain('display: none')
      expect(wrapper.findAllComponents({ name: 'ElSelect' })).toHaveLength(1)
      expect(wrapper.find('fieldset [aria-label="审批类别"]').exists()).toBe(false)
    } else {
      const toolbar = wrapper.get('.travel-query-grid')
      expect(toolbar.classes()).toContain('travel-query-grid--category')
      expect(toolbar.get('.approval-query-category [aria-label="审批类别"]').isVisible()).toBe(true)
      expect(toolbar.get('.approval-query-range').isVisible()).toBe(true)
      expect(toolbar.get('input[aria-label="搜索本人审批"]').isVisible()).toBe(true)
    }
    await wrapper.setProps({ readonly: true })
    expect(wrapper.find('[aria-label="审批类别"]').exists()).toBe(false)
    expect(wrapper.get('.travel-query-grid').classes()).not.toContain('travel-query-grid--category')
  })

  it('shows bounded plain descriptions and approved status beside the title in both modes', async () => {
    const entry = { ...first, summaryFields: [
      { label: '所属公司', value: '合成公司' },
      { label: '预算项目', value: 'SYNTHETIC-42' },
      { label: '申请事项', value: '<b>合成内容</b>' },
      { label: '额外', value: '不显示第四条' },
    ] }
    vi.mocked(listGeneralApprovals).mockResolvedValue({ items: [entry], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    const row = wrapper.get('.travel-approval-row')
    expect(row.get('.travel-approval-title').text()).toContain('已通过')
    expect(row.get('[data-testid="approval-summary-fields"]').findAll('small')).toHaveLength(3)
    expect(row.text()).toContain('预算项目：SYNTHETIC-42')
    expect(row.text()).toContain('<b>合成内容</b>')
    expect(row.find('b').exists()).toBe(false)
    expect(row.text()).not.toContain('不显示第四条')
    expect(row.text()).toContain('发起日期：2026-11-10')
    expect(wrapper.get('input[aria-label="搜索本人审批"]').attributes('placeholder')).toContain('说明')
  })

  it.each([
    { status: 'RUNNING', result: null, label: '审批中', tone: 'is-running' },
    { status: 'TERMINATED', result: 'agree', label: '已终止', tone: 'is-terminated' },
    { status: 'COMPLETED', result: 'refuse', label: '已拒绝', tone: 'is-refused' },
    { status: 'COMPLETED', result: null, label: '已完成', tone: '' },
    { status: 'SUSPENDED', result: 'agree', label: '状态未知', tone: '' },
  ])('displays and allows associating an employee approval in $status / $result', async ({ status, result, label, tone }) => {
    const entry = { ...first, status, result }
    vi.mocked(listGeneralApprovals).mockResolvedValue({ items: [entry], complete: true,
      templates: [{ processCode: first.processCode!, name: '采购申请' }] })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    const row = wrapper.get('.travel-approval-row')
    expect(row.get('.approval-row-status').text()).toBe(label)
    if (tone) expect(row.get('.approval-row-status').classes()).toContain(tone)
    expect(wrapper.text()).not.toContain('请取消关联后再办理')
    expect(wrapper.text()).not.toContain('仅查询本人发起且已通过')
    await row.get('input[type="checkbox"]').setValue(true)
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([[entry.processInstanceId]])
  })


  it('stops a capped scan, keeps results and lets the employee narrow the dates', async () => {
    const list = vi.mocked(listGeneralApprovals)
      .mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'before-limit' })
      .mockResolvedValueOnce({
        items: [last], complete: false, incompleteReasons: ['limit'],
        batchIncompleteReasons: ['limit'], requestId: 'synthetic-limit-reference',
      })
      .mockResolvedValueOnce({ items: [last], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [first.processInstanceId], savedApprovals: [first] })
    expect(list).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.text()).toContain('已达到本轮审批查询上限。请缩小日期范围后再查询。')
    expect(wrapper.text()).toContain('请求编号 synthetic-limit-reference')
    expect(wrapper.text()).not.toContain('重试查询')
    const picker = wrapper.getComponent({ name: 'ElDatePicker' })
    picker.vm.$emit('update:modelValue', ['2026-11-01', '2026-11-15'])
    await flushPromises()
    await wrapper.get('button.travel-query-button').trigger('click')
    await flushPromises()
    expect(list).toHaveBeenLastCalledWith({
      processCode: types[0]!.processCode, from: '2026-11-01', to: '2026-11-15',
    }, expect.any(AbortSignal))
    expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).not.toContain('synthetic-limit-reference')
  })

  it('keeps the category when a new date range has no records', async () => {
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first], complete: true })
      .mockResolvedValueOnce({ items: [], complete: true, templates: types })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    const picker = wrapper.getComponent({ name: 'ElDatePicker' })
    picker.vm.$emit('update:modelValue', ['2026-11-01', '2026-11-15'])
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text() === '查询审批')!.trigger('click')
    await flushPromises()
    expect(wrapper.getComponent({ name: 'ElSelect' }).props('modelValue')).toBe(types[0]!.processCode)
    expect(wrapper.findAllComponents({ name: 'ElOption' })).toHaveLength(2)
    expect(wrapper.text()).not.toContain(first.title)
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
  })


  it('retries a failed page for the current category and keeps keyword and choices', async () => {
    vi.mocked(listGeneralApprovals)
      .mockResolvedValueOnce({ items: [first], templates: types, complete: false, nextCursor: 'retry-types' })
      .mockRejectedValueOnce(new Error('合成续查失败'))
      .mockResolvedValueOnce({ items: [last], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await wrapper.get('input[aria-label="搜索本人审批"]').setValue('后续')
    expect(wrapper.text()).toContain('合成续查失败')
    await wrapper.findAll('button').find(button => button.text() === '重试查询')!.trigger('click')
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenLastCalledWith(
      { processCode: types[0]!.processCode, cursor: 'retry-types' }, expect.any(AbortSignal),
    )
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.text()).not.toContain('合成续查失败')
    expect(wrapper.getComponent({ name: 'ElSelect' }).props('modelValue')).toBe(types[0]!.processCode)
    expect(wrapper.findAllComponents({ name: 'ElOption' })).toHaveLength(2)
  })


  it('retains candidates and saved associations when the refreshed directory is incomplete', async () => {
    vi.mocked(listGeneralApprovals)
      .mockResolvedValueOnce({ items: [first], complete: true })
      .mockRejectedValueOnce({ isAxiosError: true, response: { status: 503, data: {
        error: { code: 'GENERAL_APPROVAL_SEARCH_DIRECTORY_UNAVAILABLE', message: '审批目录暂不可用' },
      } } })
      .mockResolvedValueOnce({ items: [], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [last.processInstanceId], savedApprovals: [last] })
    await wrapper.findAll('button').find(button => button.text() === '查询审批')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('审批目录暂不可用')
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.getComponent({ name: 'ElSelect' }).props('modelValue')).toBe(types[0]!.processCode)

    await wrapper.findAll('button').find(button => button.text() === '重试查询')!.trigger('click')
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenLastCalledWith(
      { processCode: types[0]!.processCode }, expect.any(AbortSignal),
    )
    expect(wrapper.text()).not.toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
  })

  it('reloads categories after an administrator excludes the active one and keeps the association', async () => {
    vi.mocked(getGeneralApprovalTemplates)
      .mockResolvedValueOnce({ items: [], complete: true, templates: types })
      .mockResolvedValueOnce({ items: [], complete: true, templates: types.slice(1) })
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first], complete: true })
      .mockRejectedValueOnce(Object.assign(new Error('所选类别已排除'), { isAxiosError: true,
        response: { status: 422, data: { error: { code: 'GENERAL_APPROVAL_TEMPLATE_EXCLUDED', message: '所选类别已排除' } } },
      }))
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [first.processInstanceId], savedApprovals: [first] })
    const query = wrapper.get('.travel-query-button')
    expect(query.text()).toBe('查询审批')
    await query.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('所选类别已排除')
    expect(query.text()).toBe('查询审批')
    await query.trigger('click')
    await flushPromises()
    expect(query.text()).toBe('查询审批')
    expect(wrapper.getComponent({ name: 'ElSelect' }).props('modelValue')).toBe('')
    expect(wrapper.findAllComponents({ name: 'ElOption' })).toHaveLength(1)
    expect(getGeneralApprovalTemplates).toHaveBeenLastCalledWith(expect.any(AbortSignal), true)
    expect(wrapper.text()).toContain('已选 1 张')
    expect(wrapper.text()).toContain(first.title)
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
    await query.trigger('click')
    await flushPromises()
    expect(getGeneralApprovalTemplates).toHaveBeenCalledTimes(3)
    expect(getGeneralApprovalTemplates).toHaveBeenLastCalledWith(expect.any(AbortSignal), true)
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
  })

  it('restores saved descriptions outside the current query and keeps legacy entries selectable', async () => {
    const saved = { ...first, summaryFields: [{ label: '项目', value: '合成已存项目' }] }
    vi.mocked(listGeneralApprovals).mockResolvedValue({ items: [last], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [first.processInstanceId], savedApprovals: [saved] })
    await flushPromises()
    expect(wrapper.text()).toContain('项目：合成已存项目')
    expect(wrapper.text()).toContain('已选 1 张')
    const legacyRow = wrapper.findAll('.travel-approval-row').find(row => row.text().includes(last.title))!
    expect(legacyRow.find('[data-testid="approval-summary-fields"]').exists()).toBe(false)
    expect(legacyRow.get('input[type="checkbox"]').attributes('disabled')).toBeUndefined()
  })

  it('keeps legacy associations visible and shows original diagnostics for unreadable details', async () => {
    const read = vi.mocked(getSavedGeneralApprovals)
    read.mockResolvedValueOnce({
      items: [first],
      failures: [{ processInstanceId: last.processInstanceId, code: 'DINGTALK_PERMISSION_MISSING',
        message: '钉钉应用权限不足，请联系管理员' }],
      requestId: 'synthetic-legacy-reference',
    }).mockRejectedValueOnce({ isAxiosError: true, response: { status: 500, data: {
      error: { code: 'INTERNAL_ERROR', message: '服务暂时不可用' }, requestId: 'synthetic-legacy-retry',
    } } }).mockResolvedValueOnce({ items: [last], failures: [], requestId: undefined })
    const wrapper = mountPicker(mobile)
    await wrapper.setProps({ expanded: true, modelValue: [first.processInstanceId, last.processInstanceId] })
    await flushPromises()
    expect(wrapper.text()).toContain(first.title)
    const retry = () => wrapper.findAll('button').find(button => button.text() === '重试关联详情')!.trigger('click')
    const unreadable = wrapper.findAll('.travel-approval-row').find(row => row.text().includes('钉钉应用权限不足'))!
    expect(unreadable.text()).toContain('请联系管理员')
    expect(unreadable.get('.request-reference').text()).toContain('synthetic-legacy-reference')
    expect(unreadable.find('button[aria-label="复制请求编号"]').exists()).toBe(true)
    expect(unreadable.get('input[type="checkbox"]').attributes('disabled')).toBeUndefined()
    await retry()
    await flushPromises()
    const alert = wrapper.findAll('.actionable-alert').find(entry => entry.text().includes('服务暂时不可用'))!
    expect(alert.get('.request-reference').text()).toContain('synthetic-legacy-retry')
    expect(alert.get('.el-alert__description button').text()).toBe('重试关联详情')
    expect(unreadable.get('.request-reference').text()).toContain('synthetic-legacy-reference')
    expect(unreadable.text()).not.toContain('synthetic-legacy-retry')
    expect(wrapper.text()).toContain(first.title)
    await retry()
    await flushPromises()
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.text()).not.toContain('synthetic-legacy-retry')
    expect(wrapper.text()).not.toContain('重试关联详情')
    expect(read).toHaveBeenCalledTimes(3)
    expect(read).toHaveBeenLastCalledWith('synthetic-draft', [last.processInstanceId], expect.any(AbortSignal))
    expect(listGeneralApprovals).not.toHaveBeenCalled()
  })

  it('keeps previous results at Shanghai midnight without a range notice or new request', async () => {
    vi.setSystemTime(new Date('2026-11-26T15:59:59Z'))
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first], complete: true })
    const wrapper = mountPicker(mobile)
    try {
      await openPicker(wrapper)
      await flushPromises()
      expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
      vi.setSystemTime(new Date('2026-11-26T16:00:00Z'))
      document.dispatchEvent(new Event('visibilitychange'))
      await flushPromises()
      expect(wrapper.text()).not.toContain('默认日期范围已更新')
      expect(wrapper.text()).toContain('上次查询找到 1 张审批')
      expect(wrapper.text()).toContain(first.title)
      expect(wrapper.get('.travel-query-button').text()).toBe('查询审批')
      expect(listGeneralApprovals).toHaveBeenCalledTimes(1)
    } finally { wrapper.unmount() }
  })

  it('starts on category selection and reaches later matches without a continuation click', async () => {
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [], complete: false, nextCursor: 'synthetic-page-2' })
      .mockResolvedValueOnce({ items: [last], complete: true })
    const wrapper = mountPicker(mobile)
    expect(listGeneralApprovals).not.toHaveBeenCalled()
    await openPicker(wrapper)
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
    expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: types[0]!.processCode, cursor: 'synthetic-page-2' }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('继续查找')
  })

  it('shows progress and deduplicates all pages while retaining a saved selection', async () => {
    const pending = deferred<GeneralApprovalSearchResult>()
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'synthetic-page-2' })
      .mockReturnValueOnce(pending.promise)
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [first.processInstanceId], savedApprovals: [first] })
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('正在查询')
    expect(wrapper.text()).toContain('已选 1 张')
    pending.resolve({ items: [last, first], complete: true })
    await flushPromises()
    expect(wrapper.findAll('.travel-approval-row')).toHaveLength(2)
    expect(wrapper.text()).toContain('已选 1 张')
    expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
  })

  it('keeps successful results on failure and retries from the failed cursor', async () => {
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'synthetic-page-2' })
      .mockRejectedValueOnce(new Error('合成查询连接中断'))
      .mockResolvedValueOnce({ items: [last], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    expect(wrapper.text()).toContain('合成查询连接中断')
    expect(wrapper.text()).toContain(first.title)
    await wrapper.findAll('button').find(button => button.text() === '重试查询')!.trigger('click')
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(3)
    expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: types[0]!.processCode, cursor: 'synthetic-page-2' }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
  })

  it('shows an actionable directory permission error and recovers after permission is restored', async () => {
    const message = '钉钉应用缺少审批模板读取权限，请联系管理员开通后重试'
    const denied = Object.assign(new Error(message), { isAxiosError: true,
      response: { status: 503, data: { error: {
        code: 'GENERAL_APPROVAL_DIRECTORY_PERMISSION_MISSING', message,
      } } } })
    vi.mocked(getGeneralApprovalTemplates).mockRejectedValueOnce(denied)
    const wrapper = mountPicker(mobile)
    await wrapper.setProps({ expanded: true })
    await flushPromises()
    expect(wrapper.text()).toContain(message)
    expect(wrapper.text()).not.toContain('当前查询范围内没有符合条件的审批')
    await wrapper.get('input[aria-label="搜索本人审批"]').setValue('采购')
    expect(getGeneralApprovalTemplates).toHaveBeenCalledOnce()
    await wrapper.findAll('button').find(button => button.text() === '重新加载')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain(message)
    expect(wrapper.find('.approval-query-empty').exists()).toBe(false)
    expect(getGeneralApprovalTemplates).toHaveBeenCalledTimes(2)
    expect(listGeneralApprovals).not.toHaveBeenCalled()
  })

  it('pauses on collapse, resumes on expansion, and ignores the cancelled response', async () => {
    const old = deferred<GeneralApprovalSearchResult>()
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'synthetic-page-2' })
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ items: [last], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
    const signal = vi.mocked(listGeneralApprovals).mock.calls[1]![1]
    await wrapper.setProps({ expanded: false })
    expect(signal.aborted).toBe(true)
    await openPicker(wrapper)
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(3)
    old.resolve({ items: [{ ...last, title: '过时的合成结果' }], complete: false, nextCursor: 'stale-next' })
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(3)
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.text()).not.toContain('过时的合成结果')
  })

  it('stops on date edits, keeps the local keyword and ignores the previous range response', async () => {
    const old = deferred<GeneralApprovalSearchResult>()
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'synthetic-page-2' })
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ items: [last], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
    const signal = vi.mocked(listGeneralApprovals).mock.calls[1]![1]
    await wrapper.get('input[aria-label="搜索本人审批"]').setValue('后续审批')
    expect(signal.aborted).toBe(false)
    const picker = wrapper.getComponent({ name: 'ElDatePicker' })
    picker.vm.$emit('update:modelValue', ['2026-11-01', '2026-11-25'])
    await flushPromises()
    expect(signal.aborted).toBe(true)
    expect(wrapper.text()).not.toContain('日期范围已修改')
    expect(wrapper.text()).not.toContain('正在继续查询')
    expect(wrapper.text()).toContain('上次查询找到 1 张审批')
    expect(wrapper.text()).toContain('上次查询结果中没有匹配的审批')
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
    const query = wrapper.get('.travel-query-button')
    expect(query.text()).toBe('查询审批')
    await query.trigger('click')
    await flushPromises()
    old.resolve({ items: [{ ...first, title: '旧筛选条件的结果' }], complete: true })
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: types[0]!.processCode, from: '2026-11-01', to: '2026-11-25' }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.text()).not.toContain('旧筛选条件的结果')
    expect(wrapper.text()).not.toContain(first.title)
  })

  it('stops repeated cursors instead of making an endless request loop', async () => {
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'synthetic-page-2' })
      .mockResolvedValue({ items: [last], complete: false, nextCursor: 'synthetic-page-2' })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('查询进度异常')
  })

  it('paginates the completed combined results without further API requests', async () => {
    const approvals = Array.from({ length: 25 }, (_, index) => ({ ...first,
      processInstanceId: `synthetic-${String(index).padStart(2, '0')}`, title: `合成审批 ${index}` }))
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: approvals.slice(0, 10), complete: false, nextCursor: 'synthetic-page-2' })
      .mockResolvedValueOnce({ items: approvals.slice(10, 20), complete: false, nextCursor: 'synthetic-page-3' })
      .mockResolvedValueOnce({ items: approvals.slice(20), complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [approvals[0]!.processInstanceId], savedApprovals: [approvals[0]!] })
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(3)
    expect(wrapper.findAll('.travel-approval-row')).toHaveLength(10)
    await wrapper.get('.el-pagination .btn-next').trigger('click')
    expect(wrapper.findAll('.travel-approval-row')).toHaveLength(10)
    expect(wrapper.text()).toContain('已选 1 张')
    expect(listGeneralApprovals).toHaveBeenCalledTimes(3)
    const previousPage = wrapper.findAll('.travel-approval-row').map(row => row.text())
    const refresh = deferred<Awaited<ReturnType<typeof listGeneralApprovals>>>()
    vi.mocked(listGeneralApprovals).mockReturnValueOnce(refresh.promise)
    await wrapper.get('.travel-query-button').trigger('click')
    expect(wrapper.findAll('.travel-approval-row').map(row => row.text())).toEqual(previousPage)
    refresh.resolve({ items: approvals, complete: true })
    await flushPromises()
    expect(wrapper.findAll('.travel-approval-row').map(row => row.text())).toEqual(previousPage)
  })

  it('retains earlier incomplete reasons until the entire range has been retried', async () => {
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first], complete: false,
      nextCursor: 'synthetic-page-2', incompleteReasons: ['detail'] })
      .mockResolvedValueOnce({ items: [last], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('部分审批详情未能读取')
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
  })

  it('keeps each failed batch reason with its request number during refresh', async () => {
    vi.mocked(listGeneralApprovals)
      .mockResolvedValueOnce({ items: [first], complete: true })
      .mockResolvedValueOnce({ items: [last], complete: false, nextCursor: 'synthetic-page-2',
        incompleteReasons: ['detail', 'timeout'], batchIncompleteReasons: ['detail', 'timeout'],
        requestId: 'synthetic-timeout' })
      .mockResolvedValueOnce({ items: [], complete: false, nextCursor: 'synthetic-page-3',
        incompleteReasons: ['detail', 'timeout'], batchIncompleteReasons: [] })
      .mockResolvedValueOnce({ items: [], complete: false,
        incompleteReasons: ['detail', 'timeout', 'list', 'quota'], batchIncompleteReasons: ['list', 'quota'],
        requestId: 'synthetic-quota' })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await wrapper.findAll('button').find(button => button.text() === '查询审批')!.trigger('click')
    await flushPromises()

    const messages = wrapper.findAll('.approval-query-failures p').map(row => row.text())
    expect(messages).toHaveLength(2)
    expect(messages[0]).toContain('等待钉钉响应超时')
    expect(messages[0]).toContain('请求编号 synthetic-timeout')
    expect(messages[0]).not.toContain('调用额度')
    expect(messages[1]).toContain('调用额度已达上限')
    expect(messages[1]).toContain('请求编号 synthetic-quota')
    expect(messages[1]).not.toContain('等待钉钉响应超时')
    expect(wrapper.text()).toContain(first.title)
    expect(wrapper.text()).toContain(last.title)
    expect(listGeneralApprovals).toHaveBeenCalledTimes(4)
  })

  it('does not duplicate a running search when a selection is being saved', async () => {
    const pending = deferred<GeneralApprovalSearchResult>()
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'synthetic-page-2' })
      .mockReturnValueOnce(pending.promise)
    const wrapper = mountPicker(mobile)
    await wrapper.setProps({ expanded: true, busy: true })
    expect(listGeneralApprovals).not.toHaveBeenCalled()
    await wrapper.setProps({ busy: false })
    await openPicker(wrapper)
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
    const signal = vi.mocked(listGeneralApprovals).mock.calls[1]![1]
    await wrapper.setProps({ busy: true, modelValue: [first.processInstanceId], savedApprovals: [first] })
    await wrapper.setProps({ busy: false })
    expect(signal.aborted).toBe(false)
    pending.resolve({ items: [last], complete: true })
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('已选 1 张')
    await wrapper.setProps({ expanded: false })
    await openPicker(wrapper)
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
  })

  it('starts a new search for a different draft without adopting the old response', async () => {
    const old = deferred<GeneralApprovalSearchResult>()
    vi.mocked(listGeneralApprovals).mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ items: [last], complete: true })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    const signal = vi.mocked(listGeneralApprovals).mock.calls[0]![1]
    await wrapper.setProps({ draftId: 'synthetic-other-draft' })
    await openPicker(wrapper)
    expect(signal.aborted).toBe(true)
    old.resolve({ items: [first], complete: false, nextCursor: 'should-not-run' })
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain(last.title)
    expect(wrapper.text()).not.toContain(first.title)
  })

  it.each(['readonly', 'active'] as const)('cancels when %s prevents further search', async (field) => {
    const pending = deferred<GeneralApprovalSearchResult>()
    vi.mocked(listGeneralApprovals).mockReturnValueOnce(pending.promise)
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    const signal = vi.mocked(listGeneralApprovals).mock.calls[0]![1]
    await wrapper.setProps(field === 'readonly' ? { readonly: true } : { active: false })
    expect(signal.aborted).toBe(true)
    pending.resolve({ items: [first], complete: false, nextCursor: 'should-not-run' })
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledOnce()
    expect(wrapper.text()).not.toContain(first.title)
  })

  it('cancels an unfinished search when the component leaves the draft', async () => {
    const pending = deferred<GeneralApprovalSearchResult>()
    vi.mocked(listGeneralApprovals).mockReturnValueOnce(pending.promise)
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    const signal = vi.mocked(listGeneralApprovals).mock.calls[0]![1]
    wrapper.unmount()
    expect(signal.aborted).toBe(true)
    pending.resolve({ items: [first], complete: false, nextCursor: 'should-not-run' })
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledOnce()
  })

  it('loads employee categories without querying, then only reads the selected type and keeps saved links', async () => {
    const travel = { ...last, processCode: types[1]!.processCode }
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [travel], complete: true, templates: types })
    const wrapper = mountPicker(mobile)
    await wrapper.setProps({ expanded: true, modelValue: [first.processInstanceId], savedApprovals: [first] })
    await flushPromises()
    const select = wrapper.getComponent({ name: 'ElSelect' })
    expect(select.isVisible()).toBe(true)
    expect(select.props('placeholder')).toBe('选择审批类别')
    expect(wrapper.find('.approval-query-empty').exists()).toBe(false)
    expect(wrapper.findAllComponents({ name: 'ElOption' }).map(option => option.props('label')))
      .toEqual(['采购申请', '境内出差申请'])
    expect(getGeneralApprovalTemplates).toHaveBeenCalledOnce()
    expect(listGeneralApprovals).not.toHaveBeenCalled()
    select.vm.$emit('change', travel.processCode)
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledWith({ processCode: travel.processCode }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(travel.title)
    const selected = wrapper.findAll('.travel-approval-row').find(row => row.text().includes(first.title))!
    expect(selected.text()).toContain('不在当前查询结果中')
    await selected.get('input[type="checkbox"]').setValue(false)
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([[]])
    select.vm.$emit('change', '')
    await flushPromises()
    expect(wrapper.text()).not.toContain(travel.title)
    expect(listGeneralApprovals).toHaveBeenCalledOnce()
  })


  it('cancels an old category continuation when switching and ignores its delayed result', async () => {
    const pending = deferred<GeneralApprovalSearchResult>()
    const travel = { ...last, processCode: types[1]!.processCode }
    vi.mocked(listGeneralApprovals)
      .mockResolvedValueOnce({ items: [first], complete: false, nextCursor: 'old-page', templates: types })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ items: [travel], complete: true, templates: types })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    const oldSignal = vi.mocked(listGeneralApprovals).mock.calls[1]![1]
    wrapper.getComponent({ name: 'ElSelect' }).vm.$emit('change', travel.processCode)
    await flushPromises()
    expect(oldSignal.aborted).toBe(true)
    pending.resolve({ items: [first], complete: true })
    await flushPromises()
    expect(wrapper.text()).not.toContain(first.title)
    expect(wrapper.text()).toContain(travel.title)
    expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: travel.processCode }, expect.any(AbortSignal))
    expect(listGeneralApprovals).toHaveBeenCalledTimes(3)
  })

  it('resets the category once when another draft opens without replaying its query', async () => {
    const templates = [{ processCode: 'synthetic-purchase', name: '采购申请' }]
    vi.mocked(listGeneralApprovals).mockResolvedValue({ items: [first], complete: true, templates })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper)
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(1)
    await wrapper.setProps({ draftId: 'another-synthetic-draft' })
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledOnce()
    expect(getGeneralApprovalTemplates).toHaveBeenCalledTimes(2)
    expect(wrapper.getComponent({ name: 'ElSelect' }).props('modelValue')).toBe('')
  })

  it('clears previous candidates on category changes with invalid dates while keeping saved associations', async () => {
    const templates = [{ processCode: 'synthetic-travel', name: '境内出差申请' }]
    const selected = { ...last, processCode: 'synthetic-travel', title: '已关联合成审批' }
    const match = { ...first, processCode: 'synthetic-travel', processInstanceId: 'new-travel-match', title: '合成出差审批' }
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [first, selected], complete: true, templates })
      .mockResolvedValueOnce({ items: [match], complete: true, templates })
    const wrapper = mountPicker(mobile)
    await openPicker(wrapper, { modelValue: [selected.processInstanceId], savedApprovals: [selected] })
    await flushPromises()
    const picker = wrapper.getComponent({ name: 'ElDatePicker' })
    picker.vm.$emit('update:modelValue', ['2026-10-01', '2026-11-10'])
    await flushPromises()
    wrapper.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-travel')
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).not.toContain(first.title)
    expect(wrapper.findAll('.travel-approval-row')).toHaveLength(1)
    expect(wrapper.get('.travel-approval-row').text()).toContain(selected.title)
    expect(wrapper.get('.travel-approval-row').text()).toContain('已关联')
    expect(wrapper.text()).toContain('单次查询最多 30 天')
    expect(wrapper.find('[data-testid="general-approval-query-count"]').exists()).toBe(false)
    picker.vm.$emit('update:modelValue', ['2026-11-01', '2026-11-10'])
    await wrapper.findAll('button').find(button => button.text() === '查询审批')!.trigger('click')
    await flushPromises()
    expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: types[1]!.processCode,
      from: '2026-11-01', to: '2026-11-10',
    }, expect.any(AbortSignal))
    expect(wrapper.text()).toContain(match.title)
    expect(wrapper.text()).toContain(selected.title)
  })

})
