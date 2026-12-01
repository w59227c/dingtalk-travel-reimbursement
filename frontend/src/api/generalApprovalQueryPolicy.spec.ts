import { beforeEach, expect, it, vi } from 'vitest'
import { http } from './http'
import { getGeneralApprovalQueryPolicy, getGeneralApprovalQueryTemplates, updateGeneralApprovalQueryPolicy } from './generalApprovalQueryPolicy'

vi.mock('./http', () => ({ http: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }))
beforeEach(() => vi.resetAllMocks())

it('loads settings without starting a remote directory read and preserves invalid-state recovery metadata', async () => {
  const data = { excludedTemplates: [], valid: false, revision: 'a'.repeat(64) }
  vi.mocked(http.get).mockResolvedValue({ data: { data } })
  expect(await getGeneralApprovalQueryPolicy()).toEqual(data)
  expect(http.get).toHaveBeenCalledWith('/admin/general-approval-query-policy', { signal: undefined })
})

it('fetches the enterprise directory with the long read budget and an abort signal', async () => {
  const signal = new AbortController().signal
  const data = { items: [{ processCode: 'PROC-A', name: '合成审批' }], complete: false }
  vi.mocked(http.post).mockResolvedValue({ data: { data } })
  expect(await getGeneralApprovalQueryTemplates(signal)).toEqual(data)
  expect(http.post).toHaveBeenCalledWith('/admin/general-approval-query-templates', undefined, { signal, timeout: 120_000 })
  expect(await getGeneralApprovalQueryTemplates(signal, true)).toEqual(data)
  expect(http.post).toHaveBeenLastCalledWith('/admin/general-approval-query-templates', undefined, {
    signal, timeout: 120_000, params: { refresh: true },
  })
})

it('sends only excluded codes and the expected settings revision', async () => {
  const data = { excludedTemplates: [{ processCode: 'PROC-A', name: '后端核实的名称' }], valid: true, revision: 'b'.repeat(64) }
  vi.mocked(http.put).mockResolvedValue({ data: { data } })
  expect(await updateGeneralApprovalQueryPolicy(['PROC-A'], 'a'.repeat(64))).toEqual(data)
  expect(http.put).toHaveBeenCalledWith('/admin/general-approval-query-policy', {
    excludedProcessCodes: ['PROC-A'], expectedRevision: 'a'.repeat(64),
  }, { signal: undefined, timeout: 120_000 })
})
