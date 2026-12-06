import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import {
  exportDiagnosticLogs, listRequestLogs, listSystemEvents, searchRequestLogEmployees, searchRequestLogs,
  type RequestListPage, type RequestLogEvent, type RequestLogPage, type RequestLogSummary, type SystemLogEvent,
} from '@/api/requestDiagnostics'
import { downloadBlob } from '@/api/excel'
import * as directory from '@/api/settings'
import { useAuthStore } from '@/stores/auth'
import RequestDiagnosticsCard from './RequestDiagnosticsCard.vue'

vi.mock('@/api/requestDiagnostics', () => ({
  searchRequestLogs: vi.fn(), listRequestLogs: vi.fn(), listSystemEvents: vi.fn(),
  searchRequestLogEmployees: vi.fn(), exportDiagnosticLogs: vi.fn(),
}))
vi.mock('@/api/excel', () => ({ downloadBlob: vi.fn() }))

const first: RequestLogEvent = {
  id: 1, at: '2026-11-30T01:00:00Z', kind: 'source', operation: 'workflow_instance_read',
  sourceRequestId: 'fixture-source',
}
const second: RequestLogEvent = {
  id: 2, at: '2026-11-30T01:01:00Z', kind: 'dingtalk',
  status: 200, errorCode: 'DINGTALK_OPENAPI_FAILED', upstreamErrorCode: 'Fixture.Code',
  upstreamRequestId: 'fixture-upstream',
}
const exportMetadata = { version: 1, generatedAt: '2026-11-30T01:23:45+00:00', eventLimitReached: false }

describe.each([false, true])('request diagnostics, mobile=%s', mobile => {
  it('filters by a selected employee and reloads all requests when cleared', async () => {
    const remote = vi.spyOn(directory, 'searchAdminEmployees').mockResolvedValue([])
    const items = [
      { id: 'fixture-employee', name: '合成员工', departmentNames: ['合成项目组', '合成支持组'] },
    ]
    const find = vi.mocked(searchRequestLogEmployees).mockReset().mockResolvedValue({ items })
    const pinia = createPinia()
    useAuthStore(pinia).session = {
      user: { userId: 'fixture', name: '合成管理员' }, departments: [], selectedDepartment: null,
      csrfToken: 'synthetic-csrf', isAdmin: true,
    }
    const filters = { hours: 24, category: 'all', outcome: 'abnormal' }
    vi.mocked(listRequestLogs).mockReset().mockResolvedValue({ nextCursor: null, items: [] })
    const wrapper = mount(RequestDiagnosticsCard, {
      attachTo: document.body, props: { mobile }, global: { plugins: [pinia, ElementPlus] },
    })
    try {
      await flushPromises()
      expect(find).not.toHaveBeenCalled()
      const group = wrapper.get('[aria-label="员工筛选"]')
      const openPicker = async () => {
        await group.findAll('button').find(button => button.text() === '选择员工')!.trigger('click')
        await flushPromises()
      }
      const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
      const click = (text: string) => Array.from(dialog().querySelectorAll('button'))
        .find(button => button.textContent?.trim() === text)!.click()
      const fill = (label: string, value: string) => {
        const input = dialog().querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
        input.value = value
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
      await openPicker()
      expect(Array.from(dialog().querySelectorAll('button')).some(
        button => button.textContent?.trim() === '确定',
      )).toBe(false)
      expect(dialog().textContent).not.toContain('按员工 ID')
      fill('员工姓名或 userId', '合成员工')
      await flushPromises()
      click('搜索')
      await flushPromises()
      expect(find).toHaveBeenCalledWith('合成员工', expect.any(AbortSignal))
      const matches = dialog().querySelector('[aria-label="匹配的员工"]')!
      expect(matches.textContent).toContain('合成项目组、合成支持组')
      expect(matches.textContent).toContain('fixture-employee')
      find.mockRejectedValueOnce(new Error('合成员工目录暂不可用'))
      click('搜索')
      await flushPromises()
      expect(dialog().textContent).toContain('上次查询')
      expect(matches.textContent).toContain('fixture-employee')
      find.mockResolvedValueOnce({ items, warning: '暂时无法查询钉钉通讯录。当前显示本地候选。' })
      click('重试查询')
      await flushPromises()
      expect(dialog().textContent).not.toContain('合成员工目录暂不可用')
      expect(dialog().querySelector('.el-alert--warning')?.textContent).toContain('当前显示本地候选')
      expect(dialog().textContent).not.toContain('上次查询')
      expect(listRequestLogs).toHaveBeenLastCalledWith(filters, expect.any(AbortSignal), undefined)
      matches.querySelector('button')!.click()
      await flushPromises()
      expect(listRequestLogs).toHaveBeenLastCalledWith(
        { ...filters, employeeId: 'fixture-employee' }, expect.any(AbortSignal), undefined,
      )
      expect(group.text()).toContain('合成员工')
      const exportLogs = vi.mocked(exportDiagnosticLogs).mockReset().mockResolvedValue({
        ...exportMetadata, scope: 'requests', filters: { ...filters, employeeFiltered: true },
        requestLimitReached: false, timelineRetainedSince: first.at,
        requests: [{ requestId: 'fixture-lookup', events: [first, second] }],
      })
      vi.mocked(downloadBlob).mockClear()
      await wrapper.get('button[aria-label="导出日志"]').trigger('click')
      await flushPromises()
      expect(exportLogs).toHaveBeenCalledExactlyOnceWith(
        { scope: 'requests', ...filters, employeeId: 'fixture-employee' }, expect.any(AbortSignal),
      )
      expect(downloadBlob).toHaveBeenCalledExactlyOnceWith(
        expect.any(Blob), '报销排查-请求记录-2026-11-30T01-23-45Z.private.json',
      )
      const initialLoads = vi.mocked(listRequestLogs).mock.calls.length
      await openPicker()
      fill('员工姓名或 userId', '未提交的搜索词')
      click('取消')
      await flushPromises()
      expect(listRequestLogs).toHaveBeenCalledTimes(initialLoads)

      find.mockResolvedValueOnce({ items: [{ id: 'fixture-signed-out', name: 'fixture-signed-out' }] })
      await openPicker()
      fill('员工姓名或 userId', ' fixture-signed-out ')
      await flushPromises()
      click('搜索')
      await flushPromises()
      expect(find).toHaveBeenLastCalledWith('fixture-signed-out', expect.any(AbortSignal))
      expect(listRequestLogs).toHaveBeenCalledTimes(initialLoads)
      click('fixture-signed-out')
      await flushPromises()
      expect(listRequestLogs).toHaveBeenLastCalledWith(
        { ...filters, employeeId: 'fixture-signed-out' }, expect.any(AbortSignal), undefined,
      )
      expect(group.text()).toContain('fixture-signed-out')
      await group.findAll('button').find(button => button.text() === '清除筛选')!.trigger('click')
      await flushPromises()
      expect(group.text()).toContain('全部员工')
      expect(listRequestLogs).toHaveBeenLastCalledWith(filters, expect.any(AbortSignal), undefined)
      expect(find).toHaveBeenCalledTimes(4)
      expect(remote).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
      remote.mockRestore()
    }
  })

  it('downloads a single timeline and system events from their own controls', async () => {
    const pinia = createPinia()
    const auth = useAuthStore(pinia)
    auth.session = {
      user: { userId: 'fixture', name: '合成管理员' }, departments: [], selectedDepartment: null,
      csrfToken: 'synthetic-csrf', isAdmin: true,
    }
    const requestId = 'fixture-exact-export'
    const incident: SystemLogEvent = {
      id: 10, code: 'OA_WORKER_POLL', year: null, firstAt: first.at, lastAt: first.at,
      resolvedAt: second.at, occurrences: 1, reason: null,
    }
    vi.mocked(listRequestLogs).mockReset().mockResolvedValue({ items: [], nextCursor: null })
    vi.mocked(listSystemEvents).mockReset().mockResolvedValue({ items: [incident], nextBeforeId: null })
    vi.mocked(searchRequestLogs).mockReset().mockResolvedValue({
      requestId, latest: second, events: [first, second], nextAfterId: null,
    })
    const exportLogs = vi.mocked(exportDiagnosticLogs).mockReset()
      .mockResolvedValueOnce({
        ...exportMetadata, scope: 'request', filters: { requestId },
        requestLimitReached: false, timelineRetainedSince: first.at,
        requests: [{ requestId, events: [first, second] }],
      })
      .mockResolvedValueOnce({
        ...exportMetadata, scope: 'system', filters: { hours: 168 }, systemEvents: [incident],
      })
    vi.mocked(downloadBlob).mockClear()
    const wrapper = mount(RequestDiagnosticsCard, {
      props: { mobile }, global: { plugins: [pinia, ElementPlus] },
    })
    try {
      await wrapper.get('input[aria-label="请求编号"]').setValue(requestId)
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      await wrapper.get('button[aria-label="导出此请求日志"]').trigger('click')
      await flushPromises()
      expect(exportLogs).toHaveBeenNthCalledWith(
        1, { scope: 'request', requestId }, expect.any(AbortSignal),
      )
      expect(downloadBlob).toHaveBeenNthCalledWith(
        1, expect.any(Blob), '报销排查-请求时间线-2026-11-30T01-23-45Z.private.json',
      )
      await wrapper.get('[role="tab"][id$="system"]').trigger('click')
      await flushPromises()
      await wrapper.get('[role="tabpanel"][id$="system"] button[aria-label="导出日志"]').trigger('click')
      await flushPromises()
      expect(exportLogs).toHaveBeenNthCalledWith(
        2, { scope: 'system', hours: 168 }, expect.any(AbortSignal),
      )
      expect(downloadBlob).toHaveBeenNthCalledWith(
        2, expect.any(Blob), '报销排查-系统事件-2026-11-30T01-23-45Z.private.json',
      )

      let complete!: (report: Awaited<ReturnType<typeof exportDiagnosticLogs>>) => void
      exportLogs.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
      await wrapper.get('[role="tabpanel"][id$="system"] button[aria-label="导出日志"]').trigger('click')
      const signal = exportLogs.mock.lastCall?.[1]
      auth.session = null
      expect(signal?.aborted).toBe(true)
      complete({ ...exportMetadata, scope: 'system', filters: { hours: 168 }, systemEvents: [incident] })
      await flushPromises()
      expect(downloadBlob).toHaveBeenCalledTimes(2)
    } finally {
      wrapper.unmount()
    }
  })

  it('loads recent requests once the card enters the viewport while inactive in the directory', async () => {
    let notify!: IntersectionObserverCallback
    const observe = vi.fn()
    const disconnect = vi.fn()
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) { notify = callback }
      observe = observe
      disconnect = disconnect
    })
    const pinia = createPinia()
    useAuthStore(pinia).session = {
      user: { userId: 'fixture', name: '合成管理员' }, departments: [], selectedDepartment: null,
      csrfToken: 'synthetic-csrf', isAdmin: true,
    }
    vi.mocked(listRequestLogs).mockReset().mockResolvedValue({ items: [], nextCursor: null })
    const wrapper = mount(RequestDiagnosticsCard, { props: { active: false, mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      const target = wrapper.get('#request-diagnostics').element
      expect(observe).toHaveBeenCalledWith(target)
      notify([{ target, isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver)
      await flushPromises()
      expect(listRequestLogs).not.toHaveBeenCalled()
      notify([{ target, isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
      await flushPromises()
      expect(listRequestLogs).toHaveBeenCalledOnce()
      expect(wrapper.text()).toContain('当前筛选条件下暂无请求记录。')
      expect(disconnect).toHaveBeenCalledOnce()
      notify([{ target, isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
      await flushPromises()
      expect(listRequestLogs).toHaveBeenCalledOnce()
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
  })

  it('opens the recent request list, continues its cursor, and keeps results when switching tabs', async () => {
    const pinia = createPinia()
    const auth = useAuthStore(pinia)
    auth.session = {
      user: { userId: 'fixture', name: '合成管理员' }, departments: [], selectedDepartment: null,
      csrfToken: 'synthetic-csrf', isAdmin: true,
    }
    const cursor = { snapshotId: 10, beforeId: 7 }
    vi.mocked(listRequestLogs).mockReset().mockResolvedValueOnce({
      nextCursor: cursor, items: [{ ...second, requestId: 'fixture-ocr', category: 'ocr', outcome: 'failure',
        errorCode: 'OCR_TIMEOUT' }],
    }).mockResolvedValueOnce({
      nextCursor: null, items: [{ ...second, requestId: 'fixture-older', category: 'dingtalk', outcome: 'failure' }],
    })
    const incident: SystemLogEvent = {
      id: 10, code: 'OA_WORKER_POLL', year: null, firstAt: first.at, lastAt: second.at,
      resolvedAt: null, occurrences: 2, reason: null,
    }
    const olderIncident: SystemLogEvent = { ...incident, id: 9, code: 'OCR_STARTUP' }
    vi.mocked(listSystemEvents).mockReset()
      .mockResolvedValueOnce({ nextBeforeId: 10, items: [incident] })
      .mockResolvedValueOnce({ nextBeforeId: null, items: [olderIncident] })
      .mockResolvedValueOnce({ nextBeforeId: 10, items: [incident] })
      .mockResolvedValueOnce({ nextBeforeId: null, items: [{ ...olderIncident, resolvedAt: second.at }] })
    const wrapper = mount(RequestDiagnosticsCard, {
      attachTo: document.body, props: { mobile }, global: { plugins: [pinia, ElementPlus] },
    })
    try {
      await flushPromises()
      const expectedFilters = { hours: 24, category: 'all', outcome: 'abnormal' }
      expect(listRequestLogs).toHaveBeenCalledWith(expectedFilters, expect.any(AbortSignal), undefined)
      expect(wrapper.get('[data-request-id="fixture-ocr"]').text()).toContain('识别超时')
      const requestPager = wrapper.findAll('button').find(button => button.text() === '加载更多')!
      requestPager.element.focus()
      requestPager.element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
      await flushPromises()
      expect(listRequestLogs).toHaveBeenLastCalledWith(expectedFilters, expect.any(AbortSignal), cursor)
      expect(document.activeElement).toBe(wrapper.get('ul[aria-label="请求记录"]').element)
      await wrapper.findAll('[role=tab]').find(tab => tab.text() === '系统事件')!.trigger('click')
      await flushPromises()
      expect(listSystemEvents).toHaveBeenCalledWith(168, expect.any(AbortSignal), undefined)
      const system = wrapper.get('[role="tabpanel"]:not([style*="display: none"])')
      expect(system.get('[aria-label="系统事件"]').text()).toContain('未记录恢复 · 2 次')
      const systemPager = system.findAll('button').find(button => button.text() === '加载更多')!
      systemPager.element.focus()
      systemPager.element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
      await flushPromises()
      expect(document.activeElement).toBe(system.get('ul[aria-label="系统事件"]').element)
      await system.findAll('button').find(button => button.text() === '刷新列表')!.trigger('click')
      await flushPromises()
      expect(listSystemEvents).toHaveBeenLastCalledWith(168, expect.any(AbortSignal), 10)
      const startup = system.findAll('li').find(row => row.text().includes('OCR 启动失败'))
      expect(startup?.text()).toContain('已恢复 · 2 次')
      await wrapper.findAll('[role=tab]').find(tab => tab.text() === '请求记录')!.trigger('click')
      expect(wrapper.get('[data-request-id="fixture-older"]').isVisible()).toBe(true)
      auth.session = null
      await flushPromises()
      expect(wrapper.find('[data-request-id="fixture-older"]').exists()).toBe(false)
      expect(wrapper.find('[aria-label="系统事件"]').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each(['requests', 'system'] as const)('keeps the newly focused control when %s pagination finishes', async view => {
    const pinia = createPinia()
    useAuthStore(pinia).session = {
      user: { userId: 'fixture', name: '合成管理员' }, departments: [], selectedDepartment: null,
      csrfToken: 'synthetic-csrf', isAdmin: true,
    }
    const entry: RequestLogSummary = { ...second, requestId: 'fixture-new', category: 'dingtalk', outcome: 'failure' }
    const incident: SystemLogEvent = {
      id: 2, code: 'OA_WORKER_POLL', year: null, firstAt: first.at, lastAt: first.at,
      resolvedAt: null, occurrences: 1, reason: null,
    }
    let finish!: () => void
    const requestList = vi.mocked(listRequestLogs).mockReset()
      .mockResolvedValue({ items: [entry], nextCursor: null })
    const systemList = vi.mocked(listSystemEvents).mockReset()
      .mockResolvedValue({ items: [incident], nextBeforeId: null })
    if (view === 'requests') {
      requestList.mockResolvedValueOnce({ items: [entry], nextCursor: { snapshotId: 2, beforeId: 2 } })
        .mockImplementationOnce(() => new Promise(resolve => {
          finish = () => resolve({ items: [{ ...entry, id: 1, requestId: 'fixture-older' }], nextCursor: null })
        }))
    } else {
      systemList.mockResolvedValueOnce({ items: [incident], nextBeforeId: 2 })
        .mockImplementationOnce(() => new Promise(resolve => {
          finish = () => resolve({ items: [{ ...incident, id: 1 }], nextBeforeId: null })
        }))
    }
    const wrapper = mount(RequestDiagnosticsCard, {
      attachTo: document.body, props: { mobile }, global: { plugins: [pinia, ElementPlus] },
    })
    try {
      if (view === 'system') await wrapper.get('[role="tab"][id$="system"]').trigger('click')
      await flushPromises()
      const panel = wrapper.get(`[role="tabpanel"][id$="${view}"]`)
      const pager = panel.findAll('button').find(button => button.text() === '加载更多')!
      pager.element.focus()
      pager.element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
      const filter = panel.get<HTMLInputElement>('input[aria-label="时间范围"]')
      filter.element.focus()
      expect(document.activeElement).toBe(filter.element)
      finish()
      await flushPromises()
      expect(panel.findAll('.diagnostic-browser__row')).toHaveLength(2)
      expect(panel.findAll('button').some(button => button.text() === '加载更多')).toBe(false)
      expect(document.activeElement).toBe(filter.element)
    } finally { wrapper.unmount() }
  })

  it('keeps the newly focused control when timeline pagination finishes', async () => {
    const requestId = 'fixture-paginated-timeline'
    let finish!: () => void
    vi.mocked(searchRequestLogs).mockReset()
      .mockResolvedValueOnce({ requestId, latest: second, events: [first], nextAfterId: 1 })
      .mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ requestId, latest: second, events: [second], nextAfterId: null })
      }))
    const wrapper = mount(RequestDiagnosticsCard, {
      attachTo: document.body, props: { mobile }, global: { plugins: [createPinia(), ElementPlus] },
    })
    try {
      const input = wrapper.get<HTMLInputElement>('input[aria-label="请求编号"]')
      await input.setValue(requestId)
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      const pager = wrapper.findAll('button').find(button => button.text() === '加载更多')!
      pager.element.focus()
      pager.element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
      input.element.focus()
      finish()
      await flushPromises()
      expect(wrapper.findAll('.request-diagnostics__event')).toHaveLength(2)
      expect(document.activeElement).toBe(input.element)
    } finally { wrapper.unmount() }
  })

  it.each([
    ['/api/oa/general-approvals', ['detail', 'timeout'], '审批查询未完成', '审批详情读取失败、等待响应超时'],
    ['/api/admin/general-approval-query-templates', ['directory'], '模板目录读取未完成', '模板目录读取失败'],
  ] as const)('shows an incomplete result for %s even when its HTTP status is successful', async (operation, reasons, title, details) => {
    const partial: RequestLogEvent = { ...second, kind: 'http', errorCode: undefined,
      operation, incompleteReasons: [...reasons] }
    vi.mocked(searchRequestLogs).mockReset()
    vi.mocked(searchRequestLogs).mockResolvedValueOnce({ requestId: 'fixture-partial', latest: partial, events: [partial], nextAfterId: null })
    const wrapper = mount(RequestDiagnosticsCard, { props: { mobile }, global: { plugins: [createPinia(), ElementPlus] } })
    try {
      await wrapper.get('input[aria-label="请求编号"]').setValue('fixture-partial')
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      for (const selector of ['.request-diagnostics__latest', '.request-diagnostics__event']) {
        expect(wrapper.get(selector).text()).toContain(`${title} · HTTP 200`)
        expect(wrapper.get(selector).text()).toContain(details)
      }
    } finally { wrapper.unmount() }
  })

  it('shows the OCR failure stage in the list and keeps technical information in the expanded timeline', async () => {
    const operation = '/api/reimbursements/drafts/{draft_id}/files/{file_id}/ocr'
    const failure: RequestLogEvent = {
      id: 3, at: second.at, kind: 'http', status: 200, errorCode: 'OCR_TIMEOUT', method: 'POST', operation,
      ocrStages: [
        { stage: 'queue', durationMs: 20, outcome: 'completed' },
        { stage: 'read_file', durationMs: 45, outcome: 'completed' },
        { stage: 'model', durationMs: 3000, outcome: 'failed' },
      ],
    }
    const pinia = createPinia()
    useAuthStore(pinia).session = {
      user: { userId: 'fixture', name: '合成管理员' }, departments: [], selectedDepartment: null,
      csrfToken: 'synthetic-csrf', isAdmin: true,
    }
    vi.mocked(listRequestLogs).mockReset().mockResolvedValueOnce({ items: [{
      ...failure, requestId: 'fixture-ocr', category: 'ocr', outcome: 'failure',
    }], nextCursor: null })
    vi.mocked(searchRequestLogs).mockReset()
    vi.mocked(searchRequestLogs).mockResolvedValueOnce({ requestId: 'fixture-ocr', latest: failure, events: [failure], nextAfterId: null })
    const wrapper = mount(RequestDiagnosticsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const row = wrapper.get('[data-request-id="fixture-ocr"]')
      expect(row.text()).toContain('OCR 模型执行超时')
      expect(row.text()).not.toMatch(/HTTP|\/api\/|OCR_TIMEOUT/u)
      await row.get('button').trigger('click')
      await flushPromises()
      for (const selector of ['.request-diagnostics__latest', '.request-diagnostics__event']) {
        expect(row.get(selector).text()).toContain('处理失败 · HTTP 200')
        expect(row.get(selector).text()).toContain('OCR_TIMEOUT')
        expect(row.get(selector).text()).toContain(operation)
      }
      const timings = row.get('[aria-label="OCR 阶段耗时"]')
      expect(timings.findAll('dt').map(term => term.text())).toEqual(['排队', '读取文件', '模型执行'])
      expect(timings.findAll('dd').map(term => term.text())).toEqual(['20 ms', '45 ms', '失败 · 3000 ms'])
    } finally { wrapper.unmount() }
  })

  it('shows technical details immediately and includes an earlier failure in the copied summary', async () => {
    const earlierIssue: RequestLogEvent = {
      ...second, operation: 'workflow_instance_read', status: 504, failureKind: 'timeout',
    }
    const latest: RequestLogEvent = {
      id: 5, at: second.at, kind: 'oa', operation: 'worker_transition',
      phase: 'FAILED_RETRYABLE', nextAttemptAt: '2026-11-30T01:02:00Z',
    }
    const events: RequestLogEvent[] = [
      { ...first, kind: 'cache', cacheOutcome: 'list_hit' },
      earlierIssue,
      { id: 3, at: second.at, kind: 'dingtalk', operation: 'workflow_instance_read',
        retry: true, transportStatus: 504, apiFamily: 'openapi', trigger: 'approval_browse', durationMs: 3021 },
      latest,
    ]
    vi.mocked(searchRequestLogs).mockReset().mockResolvedValueOnce({
      requestId: 'fixture-technical', latest, earlierIssue, events, nextAfterId: null,
      activity: { events: 4, dingtalkAttempts: 1, dingtalkRetries: 1, oaAttempts: 0 },
    })
    const writeText = vi.fn().mockResolvedValue(undefined)
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const wrapper = mount(RequestDiagnosticsCard, { props: { mobile }, global: { plugins: [createPinia(), ElementPlus] } })
    try {
      await wrapper.get('input[aria-label="请求编号"]').setValue('fixture-technical')
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(wrapper.text()).toContain('复用审批列表')
      expect(wrapper.find('button[aria-label$="技术详情"]').exists()).toBe(false)
      const latestRecord = wrapper.get('.request-diagnostics__latest')
      expect(latestRecord.get('[aria-label="请求处理统计"]').text()).toContain('钉钉调用尝试1其中重试1')
      expect(latestRecord.text()).toContain('此前异常')
      const technical = '.request-diagnostics__event-result [aria-label="事件技术详情"]'
      const fields = wrapper.findAll(technical).map(details => details.text()).join(' ')
      expect(wrapper.text()).toContain('上游响应异常 · HTTP 504')
      expect(fields).not.toContain('上游响应HTTP 504')
      expect(fields).toContain('调用尝试重试')
      const copy = wrapper.get('.request-diagnostics__latest button[aria-label="复制排查摘要"]')
      const copyIcon = copy.get('svg path').attributes('d')
      expect(copy.text()).toBe('')
      writeText.mockRejectedValueOnce(new Error('clipboard unavailable'))
      await copy.trigger('click')
      await flushPromises()
      const manual = wrapper.get<HTMLTextAreaElement>('textarea[aria-label="排查摘要"]')
      expect(manual.element.value).toContain('此前异常')
      await copy.trigger('click')
      await flushPromises()
      expect(wrapper.find('textarea[aria-label="排查摘要"]').exists()).toBe(false)
      expect(copy.attributes('title')).toBe('已复制排查摘要')
      expect(copy.get('svg path').attributes('d')).not.toBe(copyIcon)
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('此前异常'))
      expect(writeText.mock.calls[0][0]).toContain('钉钉请求编号 fixture-upstream')
      expect(writeText.mock.calls[0][0]).toContain('其中重试 1 次')
      expect(writeText.mock.calls[0][0]).toContain('下次处理')
    } finally {
      wrapper.unmount()
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('refreshes open technical details even when the summary event stays the same', async () => {
    const requestId = 'fixture-unchanged-summary'
    const latest: RequestLogEvent = {
      id: 1, at: first.at, kind: 'oa', phase: 'FAILED_RETRYABLE', operation: 'worker_transition',
    }
    const newAttempt: RequestLogEvent = {
      id: 3, at: second.at, kind: 'dingtalk', operation: 'storage_file_put',
      apiFamily: 'signed_upload', retry: true, transportStatus: 200,
    }
    const rejected: RequestLogEvent = {
      ...newAttempt, id: 2, retry: false, transportStatus: 307, errorCode: 'DINGTALK_STORAGE_UPLOAD_FAILED',
    }
    const pinia = createPinia()
    useAuthStore(pinia).session = {
      user: { userId: 'fixture', name: '合成管理员' }, departments: [], selectedDepartment: null,
      csrfToken: 'synthetic-csrf', isAdmin: true,
    }
    vi.mocked(listRequestLogs).mockReset().mockResolvedValue({
      items: [{ ...latest, requestId, category: 'oa', outcome: 'warning' }], nextCursor: null,
    })
    vi.mocked(searchRequestLogs).mockReset()
      .mockResolvedValueOnce({ requestId, latest, events: [latest], nextAfterId: null })
      .mockResolvedValueOnce({
        requestId, latest: newAttempt, events: [latest, rejected, newAttempt], nextAfterId: null,
        earlierIssue: rejected,
        activity: { events: 3, dingtalkAttempts: 2, dingtalkRetries: 1, oaAttempts: 0 },
      })
    const wrapper = mount(RequestDiagnosticsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const row = wrapper.get(`[data-request-id="${requestId}"]`)
      await row.get('button[aria-label="查看时间线"]').trigger('click')
      await flushPromises()
      expect(row.text()).not.toContain('发送审批附件')
      await wrapper.findAll('button').find(button => button.text() === '刷新列表')!.trigger('click')
      await flushPromises()
      expect(searchRequestLogs).toHaveBeenCalledTimes(2)
      expect(row.text()).toContain('发送审批附件')
      expect(row.text()).toContain('上游响应HTTP 200')
      expect(row.get('.request-diagnostics__prior-issue').text()).toContain('调用失败 · HTTP 307')
      expect(row.text()).not.toContain('上游响应HTTP 307')
      expect(row.text()).toContain('其中重试1')
      expect(row.find('button[aria-label="收起时间线"]').exists()).toBe(true)
    } finally { wrapper.unmount() }
  })

  it('keeps older pages and open timelines through pending, failed and retried refreshes', async () => {
    const pinia = createPinia()
    useAuthStore(pinia).session = {
      user: { userId: 'fixture', name: '合成管理员' }, departments: [], selectedDepartment: null,
      csrfToken: 'synthetic-csrf', isAdmin: true,
    }
    const entry = (id: number, requestId: string): RequestLogSummary => ({
      id, requestId, at: first.at, kind: 'http', status: 504, category: 'settings', outcome: 'failure',
    })
    const old = entry(1, 'fixture-old')
    const middle = entry(2, 'fixture-middle')
    const newest = entry(3, 'fixture-new')
    let failRefresh!: (error: Error) => void
    const pendingRefresh = new Promise<RequestListPage>((_, reject) => { failRefresh = reject })
    const list = vi.mocked(listRequestLogs).mockReset()
      .mockResolvedValueOnce({ items: [middle], nextCursor: { snapshotId: 2, beforeId: 2 } })
      .mockResolvedValueOnce({ items: [old], nextCursor: null })
      .mockReturnValueOnce(pendingRefresh)
      .mockResolvedValueOnce({ items: [newest], nextCursor: { snapshotId: 3, beforeId: 3 } })
      .mockResolvedValueOnce({ items: [middle], nextCursor: { snapshotId: 3, beforeId: 2 } })
      .mockResolvedValueOnce({ items: [old], nextCursor: null })
    const oldLastEvent: RequestLogEvent = { ...old, id: 4, at: second.at }
    const search = vi.mocked(searchRequestLogs).mockReset()
      .mockResolvedValueOnce({ requestId: old.requestId, latest: oldLastEvent, events: [old], nextAfterId: old.id })
      .mockResolvedValueOnce({ requestId: old.requestId, latest: oldLastEvent, events: [oldLastEvent], nextAfterId: null })
      .mockResolvedValueOnce({ requestId: old.requestId, latest: oldLastEvent, events: [old], nextAfterId: old.id })
      .mockResolvedValueOnce({ requestId: old.requestId, latest: oldLastEvent, events: [oldLastEvent], nextAfterId: null })
    const writeText = vi.fn().mockResolvedValue(undefined)
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const wrapper = mount(RequestDiagnosticsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      await wrapper.findAll('button').find(button => button.text() === '加载更多')!.trigger('click')
      await flushPromises()
      const row = wrapper.get('[data-request-id="fixture-old"]')
      await row.get('button[aria-label="查看时间线"]').trigger('click')
      await flushPromises()
      await row.findAll('button').find(button => button.text() === '加载更多')!.trigger('click')
      await flushPromises()
      const refresh = wrapper.get('button.diagnostic-browser__refresh')
      await refresh.trigger('click')
      expect(row.text()).toContain('上次查询 · HTTP 504')
      expect(row.text()).toContain('正在更新列表…')
      failRefresh(new Error('模拟列表刷新失败'))
      await flushPromises()
      expect(row.text()).toContain('上次查询 · HTTP 504')
      expect(row.text()).toContain('列表更新失败')
      await row.get('button[aria-label="复制排查摘要"]').trigger('click')
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('上次查询 · HTTP 504\n列表更新失败'))
      expect(refresh.text()).toBe('重试读取')
      expect(wrapper.find('.diagnostic-browser__feedback button.diagnostic-browser__refresh').exists()).toBe(false)
      await refresh.trigger('click')
      await flushPromises()
      expect(refresh.text()).toBe('刷新列表')
      expect(list).toHaveBeenLastCalledWith(expect.anything(), expect.any(AbortSignal), { snapshotId: 3, beforeId: 2 })
      expect(search).toHaveBeenLastCalledWith(old.requestId, expect.any(AbortSignal), old.id)
      expect(wrapper.find('[data-request-id="fixture-new"]').exists()).toBe(true)
      expect(row.find('button[aria-label="收起时间线"]').exists()).toBe(true)
      expect(row.text()).toContain('最近记录 · HTTP 504')
      expect(row.findAll('.request-diagnostics__event')).toHaveLength(2)
    } finally {
      wrapper.unmount()
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('shows an OA worker error consistently in the list, timeline and copied summary', async () => {
    const failure: RequestLogEvent = {
      id: 3, at: second.at, kind: 'oa', operation: 'worker_failure',
      phase: 'UPLOADING', errorCode: 'INTERNAL_ERROR',
    }
    const requestId = 'fixture-worker-failure'
    const pinia = createPinia()
    useAuthStore(pinia).session = {
      user: { userId: 'fixture', name: '合成管理员' }, departments: [], selectedDepartment: null,
      csrfToken: 'synthetic-csrf', isAdmin: true,
    }
    vi.mocked(listRequestLogs).mockReset().mockResolvedValueOnce({
      items: [{ ...failure, requestId, category: 'oa', outcome: 'failure' }], nextCursor: null,
    })
    vi.mocked(searchRequestLogs).mockReset().mockResolvedValueOnce({
      requestId, latest: failure, events: [failure], nextAfterId: null,
    })
    const writeText = vi.fn().mockResolvedValue(undefined)
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const wrapper = mount(RequestDiagnosticsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const row = wrapper.get('[data-request-id="fixture-worker-failure"]')
      expect(row.text()).toContain('OA 后台处理异常')
      const toggle = row.get('button[aria-label="查看时间线"]')
      const closedIcon = toggle.get('svg path').attributes('d')
      expect(toggle.text()).toBe('')
      await toggle.trigger('click')
      await flushPromises()
      expect(toggle.attributes('aria-expanded')).toBe('true')
      expect(toggle.attributes('aria-label')).toBe('收起时间线')
      expect(toggle.get('svg path').attributes('d')).not.toBe(closedIcon)
      for (const selector of ['.request-diagnostics__latest', '.request-diagnostics__event']) {
        expect(row.get(selector).text()).toContain('OA 后台处理异常')
        expect(row.get(selector).text()).toContain('INTERNAL_ERROR')
      }
      await row.get('button[aria-label="复制排查摘要"]').trigger('click')
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('最近记录 · OA 后台处理异常'))
      expect(row.text()).not.toContain('正在上传审批附件')
    } finally {
      wrapper.unmount()
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })

  it('keeps the searched ID in the input and supports related IDs in the timeline', async () => {
    vi.mocked(searchRequestLogs).mockReset()
    vi.mocked(searchRequestLogs)
      .mockResolvedValueOnce({ requestId: 'oa-fixture', latest: second, events: [first], nextAfterId: 1 })
      .mockResolvedValueOnce({ requestId: 'oa-fixture', latest: second, events: [second], nextAfterId: null })
      .mockResolvedValueOnce({ requestId: 'fixture-source', latest: null, events: [], nextAfterId: null })
    const wrapper = mount(RequestDiagnosticsCard, {
      attachTo: document.body, props: { mobile }, global: { plugins: [createPinia(), ElementPlus] },
    })
    try {
      const input = wrapper.get('input[aria-label="请求编号"]')
      await input.setValue('not a reference')
      await wrapper.get('form').trigger('submit')
      expect(searchRequestLogs).not.toHaveBeenCalled()
      await input.setValue('oa-fixture')
      await wrapper.get('form').trigger('submit')
      await flushPromises()
      expect(wrapper.text()).toContain('调用失败 · HTTP 200')
      expect((input.element as HTMLInputElement).value).toBe('oa-fixture')
      expect(wrapper.get('.request-diagnostics__latest').text()).not.toContain('oa-fixture')
      expect(wrapper.find('button[aria-label="复制请求编号"]').exists()).toBe(false)
      const pager = wrapper.findAll('button').find(button => button.text() === '加载更多')!
      pager.element.focus()
      pager.element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
      await flushPromises()
      expect(searchRequestLogs).toHaveBeenLastCalledWith('oa-fixture', expect.any(AbortSignal), 1)
      expect(document.activeElement).toBe(wrapper.get('[aria-label="排查结果"]').element)
      expect(wrapper.findAll('.request-diagnostics__event')).toHaveLength(2)
      expect(wrapper.text()).toContain('Fixture.Code')
      expect(wrapper.get('.request-reference').text()).toContain('fixture-upstream')
      expect(wrapper.find('button[aria-label="复制钉钉请求编号"]').exists()).toBe(true)
      const sourceRow = wrapper.findAll('.request-diagnostics__event').find(row => row.text().includes('共享请求'))!
      expect(sourceRow.text()).not.toContain('来源请求')
      const sourceLinks = sourceRow.findAll('button')
      expect(sourceLinks.map(button => button.text())).toEqual(['查看原请求'])
      sourceLinks[0]!.element.focus()
      sourceLinks[0]!.element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
      await flushPromises()
      expect(searchRequestLogs).toHaveBeenLastCalledWith('fixture-source', expect.any(AbortSignal), undefined)
      expect((input.element as HTMLInputElement).value).toBe('oa-fixture')
      expect(wrapper.get('.request-diagnostics__latest').text()).toContain('调用失败 · HTTP 200')
      const dialog = Array.from(document.body.querySelectorAll('[role="dialog"]'))
        .find(element => element.textContent?.includes('原请求 fixture-source'))
      expect(dialog?.textContent).toContain('原请求 fixture-source')
      expect(dialog?.textContent).toContain('当前可查范围内未找到该编号')
    } finally { wrapper.unmount() }
  })

  it('keeps another row open with its own result while a timeline is opened or closed', async () => {
    const pinia = createPinia()
    useAuthStore(pinia).session = {
      user: { userId: 'fixture', name: '合成管理员' }, departments: [], selectedDepartment: null,
      csrfToken: 'synthetic-csrf', isAdmin: true,
    }
    const errorA = { ...second, errorCode: 'FIRST_ERROR' }
    const errorB = { ...second, errorCode: 'SECOND_ERROR' }
    vi.mocked(listRequestLogs).mockReset().mockResolvedValueOnce({
      items: [
        { ...errorA, requestId: 'fixture-first', category: 'oa', outcome: 'failure' },
        { ...errorB, requestId: 'fixture-second', category: 'oa', outcome: 'failure' },
      ],
      nextCursor: null,
    })
    let finishFirst!: (page: RequestLogPage) => void
    vi.mocked(searchRequestLogs).mockReset()
      .mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve }))
      .mockResolvedValueOnce({ requestId: 'fixture-second', latest: errorB, events: [errorB], nextAfterId: null })
    const wrapper = mount(RequestDiagnosticsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const rowA = wrapper.get('[data-request-id="fixture-first"]')
      const rowB = wrapper.get('[data-request-id="fixture-second"]')
      await rowA.get('button[aria-expanded]').trigger('click')
      await rowB.get('button[aria-expanded]').trigger('click')
      await flushPromises()
      expect(rowA.text()).toContain('正在查询')
      expect(rowB.get('.request-diagnostics__event').text()).toContain('SECOND_ERROR')
      expect(vi.mocked(searchRequestLogs).mock.calls[0]![1].aborted).toBe(false)
      finishFirst({ requestId: 'fixture-first', latest: errorA, events: [errorA], nextAfterId: null })
      await flushPromises()
      expect(rowA.get('.request-diagnostics__event').text()).toContain('FIRST_ERROR')
      expect(rowB.get('.request-diagnostics__event').text()).toContain('SECOND_ERROR')
      await rowB.get('button[aria-expanded]').trigger('click')
      expect(rowA.get('button[aria-expanded]').attributes('aria-expanded')).toBe('true')
      expect(rowB.find('.request-diagnostics__event').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it('discards responses to a previous input and keeps the latest error visible', async () => {
    let resolve!: (value: RequestLogPage) => void
    vi.mocked(searchRequestLogs).mockReset()
    vi.mocked(searchRequestLogs).mockReturnValueOnce(new Promise(done => { resolve = done }))
      .mockRejectedValueOnce({
        isAxiosError: true, response: { data: {
          error: { code: 'REQUEST_LOG_UNAVAILABLE', message: '请求日志暂时不可用' }, requestId: 'fixture-query-error',
        } },
      })
    const wrapper = mount(RequestDiagnosticsCard, { props: { mobile }, global: { plugins: [createPinia(), ElementPlus] } })
    try {
      const input = wrapper.get('input[aria-label="请求编号"]')
      await input.setValue('oa-fixture')
      await wrapper.get('form').trigger('submit')
      const signal = vi.mocked(searchRequestLogs).mock.calls[0]![1]
      await input.setValue('fixture-current')
      expect(signal.aborted).toBe(true)
      await wrapper.get('form').trigger('submit')
      resolve({ requestId: 'oa-fixture', latest: second, events: [second], nextAfterId: null })
      await flushPromises()
      expect(wrapper.text()).toContain('请求日志暂时不可用')
      expect(wrapper.get('.request-reference').text()).toContain('fixture-query-error')
      expect(wrapper.find('ol').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })
})
