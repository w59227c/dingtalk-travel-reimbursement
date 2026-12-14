import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { watch } from 'vue'

import { downloadBlob } from '@/api/excel'
import { ReportedApiError } from '@/api/errors'
import {
  createReimbursementDraft,
  deleteReimbursementDraft,
  deleteReimbursementDraftFile,
  getReimbursementDraft,
  getReimbursementAttachmentPreview,
  getReimbursementDraftExcelPreview,
  getNativeExcelPreviewFailure,
  getOaReimbursementOptions,
  listOaTravelApprovals,
  listReimbursementDraftFiles,
  markReimbursementDraftReviewReady,
  recognizeReimbursementDraftFile,
  requestReimbursementDraftExcelPreviewTicket,
  replaceReimbursementRelatedApprovals,
  updateReimbursementDraft,
  updateReimbursementDraftFile,
  uploadReimbursementDraftFile,
} from '@/api/reimbursements'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { deferred } from '@/tests/deferred'
import {
  deletedReceiptReadbackFixture, manualExpenseInputFixture, reimbursementDraftFixture,
  reimbursementFileFixture, savedExpenseReadbackFixture,
} from '@/tests/fixtures/reimbursements'
import { downloadAndOpenDingTalkDocument } from '@/utils/dingtalk'
import type { ItineraryOcrResult } from '@/types/receipts'
import type {
  ReimbursementDraft,
  ReimbursementDraftFile,
} from '@/types/reimbursements'

vi.mock('@/api/excel', () => ({ downloadBlob: vi.fn() }))
vi.mock('@/api/reimbursements', () => ({
  createReimbursementDraft: vi.fn(),
  deleteReimbursementDraft: vi.fn(),
  deleteReimbursementDraftFile: vi.fn(),
  getReimbursementDraft: vi.fn(),
  getReimbursementAttachmentPreview: vi.fn(),
  getReimbursementDraftExcelPreview: vi.fn(),
  getNativeExcelPreviewFailure: vi.fn(),
  getOaReimbursementOptions: vi.fn(),
  listOaTravelApprovals: vi.fn(),
  listReimbursementDraftFiles: vi.fn(),
  markReimbursementDraftReviewReady: vi.fn(),
  recognizeReimbursementDraftFile: vi.fn(),
  requestReimbursementDraftExcelPreviewTicket: vi.fn(),
  replaceReimbursementRelatedApprovals: vi.fn(),
  updateReimbursementDraft: vi.fn(),
  updateReimbursementDraftFile: vi.fn(),
  uploadReimbursementDraftFile: vi.fn(),
}))
vi.mock('@/utils/dingtalk', () => ({ downloadAndOpenDingTalkDocument: vi.fn() }))

let input = manualExpenseInputFixture()

function draft(id = 'draft-1', revision = 1): ReimbursementDraft {
  return reimbursementDraftFixture({ id, revision, input, updatedAt: `2026-09-04T00:00:0${revision}Z` })
}

function serverFile(id = 'file-1'): ReimbursementDraftFile {
  return reimbursementFileFixture({ id })
}

function responseError(code: string, message: string, status = 422): Error {
  return Object.assign(new Error(message), {
    isAxiosError: true,
    response: { status, data: { error: { code, message } } },
  })
}

describe('persistent reimbursement draft store', () => {
  it.each(['unchanged', 'category', 'amount', 'proof', 'subject', 'approval'] as const)(
    'reconciles a lost ordinary expense save without hiding a changed %s', async (change) => {
      const store = useReimbursementDraftStore()
      store.reimbursementKind = 'general'
      const original = structuredClone(input)
      original.items[0]!.category = 'office'
      original.items[0]!.subjectValue = 'synthetic-office'
      store.currentDraft = { ...draft(), kind: 'general', input: original }
      const sent = structuredClone(original)
      sent.items[0]!.description = '合成费用说明'
      const readback = structuredClone(sent)
      if (change === 'category') readback.items[0]!.category = 'hospitality'
      if (change === 'amount') readback.items[0]!.amount = '44.90'
      if (change === 'proof') readback.items[0]!.paymentProofFileIds = ['synthetic-other-file']
      if (change === 'subject') readback.items[0]!.subjectValue = 'synthetic-other-subject'
      if (change === 'approval') readback.generalApprovalIds = ['synthetic-other-approval']
      vi.mocked(getReimbursementDraft).mockResolvedValueOnce({ ...draft('draft-1', 2), kind: 'general', input: readback })
      vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, items: [] })
      vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic committed response lost'))
      if (change === 'unchanged') {
        await expect(store.saveDraft(sent)).resolves.toMatchObject({ revision: 2, input: readback })
        expect(store.currentDraft?.revision).toBe(2)
        expect(store.mutationError).toBe('')
      } else {
        await expect(store.saveDraft(sent)).rejects.toThrow('Synthetic committed response lost')
        expect(store.currentDraft?.revision).toBe(1)
      }
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    },
  )

  it.each([false, true])('accepts a contract-shaped saved response, lostResponse=%s', async lostResponse => {
    const { request, readback } = savedExpenseReadbackFixture()
    const store = useReimbursementDraftStore()
    store.currentDraft = reimbursementDraftFixture({ input: request })
    store.files = [serverFile()]
    const saved = reimbursementDraftFixture({ revision: 2, input: readback })
    if (lostResponse) {
      vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic committed response lost'))
      vi.mocked(getReimbursementDraft).mockResolvedValueOnce(saved)
      vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: saved.id, revision: saved.revision, items: [serverFile()] })
    } else vi.mocked(updateReimbursementDraft).mockResolvedValueOnce(saved)
    await expect(store.saveDraft(request)).resolves.toEqual(saved)
    expect(store.revisionConflict).toBe(false)
    expect(store.currentDraft?.input.items[0]?.amount).toBe('44.80')
    expect(store.currentDraft?.input.items[0]?.receiptAttachmentFileIds).toBeUndefined()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(getReimbursementDraft).toHaveBeenCalledTimes(lostResponse ? 1 : 0)
  })

  it('keeps an unresolved write until its current server input is adopted', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = structuredClone(draft())
    const sent = structuredClone(input)
    sent.items[0]!.description = 'Synthetic disconnected edit'
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic connection lost'))
    vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback lost'))
    await expect(store.saveDraft(sent)).rejects.toThrow('Synthetic connection lost')
    const latest = structuredClone(draft('draft-1', 3))
    latest.input.items[0]!.description = 'Synthetic concurrent server edit'
    vi.mocked(getReimbursementDraft).mockResolvedValue(latest)
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({ draftId: latest.id, revision: 3, items: [] })
    expect(await store.loadDraft(latest.id, true)).toBe(true)
    // Reading a new revision alone, or acknowledging an old one, cannot drop protection.
    store.acknowledgeDraftInput(latest.id, 1)
    await expect(store.saveDraft(sent)).rejects.toThrow('报销内容已发生变化')
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    store.acknowledgeDraftInput(latest.id, 3)
    vi.mocked(updateReimbursementDraft).mockResolvedValue({ ...latest, revision: 4, input: sent })
    await store.saveDraft(sent)
    expect(updateReimbursementDraft).toHaveBeenCalledTimes(2)
    expect(store.revisionConflict).toBe(false)
    expect(store.currentDraft?.revision).toBe(4)
  })

  it.each(['save', 'file', 'preview', 'native', 'pipeline'].flatMap((operation) => [
    ['REIMBURSEMENT_DRAFT_REPLACED', { workspaceRetired: true }],
    ['REIMBURSEMENT_RECOVERY_PENDING', { recoveryPending: true }],
    ['REIMBURSEMENT_DRAFT_EXPIRED', { status: 'EXPIRED' }],
    ['REIMBURSEMENT_DRAFT_LOCKED', { status: 'LOCKED' }],
  ].map(([code, state]) => ({ operation, code: code as string, state }))))(
    'freezes $operation after authoritative $code without depending on readback', async ({ operation, code, state }) => {
      const store = useReimbursementDraftStore()
      const original = structuredClone(draft())
      store.currentDraft = original
      store.files = [serverFile()]
      const failure = responseError(code, '报销当前状态不再允许本次操作', 409)
      vi.mocked(getReimbursementDraft).mockRejectedValue(new Error('回读断线'))
      let request: Promise<unknown>
      if (operation === 'save') {
        vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(failure)
        request = store.saveDraft({ ...input, items: [{ ...input.items[0]!, description: '未保存的输入' }] })
      } else if (operation === 'file') {
        vi.mocked(updateReimbursementDraftFile).mockRejectedValueOnce(failure)
        request = store.updateFile('file-1', { attachmentKind: 'payment_proof' })
      } else if (operation === 'preview') {
        vi.mocked(getReimbursementDraftExcelPreview).mockRejectedValueOnce(failure)
        request = store.downloadExcelPreview()
      } else if (operation === 'native') {
        vi.mocked(requestReimbursementDraftExcelPreviewTicket).mockRejectedValueOnce(failure)
        request = store.openExcelPreviewInDingTalk()
      } else {
        const pipeline = store.beginFilePipeline()
        vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(failure)
        request = store.uploadFile(new File(['x'], 'ticket.jpg'), 'EXPENSE_SOURCE', 'other', true, pipeline)
      }
      await expect(request).rejects.toBe(failure)
      expect(store.currentDraft).toMatchObject(state as object)
      expect(store.currentDraft?.input).toEqual(original.input)
      expect(store.files).toEqual([serverFile()])
      expect(store.mutationError).toBe('报销当前状态不再允许本次操作')
      expect(store.busy).toBe(false)
      expect(getReimbursementDraft).not.toHaveBeenCalled()
      expect(() => store.beginFilePipeline()).toThrow()
    },
  )

  it.each(['workspaceRetired', 'recoveryPending'] as const)('stops a pipeline when readback discovers %s', async (field) => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const pipeline = store.beginFilePipeline()
    vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('上传连接中断'))
    vi.mocked(getReimbursementDraft).mockResolvedValueOnce({ ...draft(), [field]: true })
    await expect(store.uploadFile(new File(['x'], 'ticket.jpg'), 'EXPENSE_SOURCE', 'other', true, pipeline)).rejects.toThrow('上传连接中断')
    expect(store.currentDraft?.[field]).toBe(true)
    expect(store.busy).toBe(false)
    expect(await store.finishFilePipeline(pipeline)).toBe(false)
  })

  it('ignores a late replaced rejection after the session has changed', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const request = deferred<ReimbursementDraft>()
    vi.mocked(updateReimbursementDraft).mockReturnValueOnce(request.promise)
    const save = store.saveDraft(input)
    await Promise.resolve()
    store.reset()
    store.currentDraft = draft('new-session')
    request.reject(responseError('REIMBURSEMENT_DRAFT_REPLACED', '旧会话已被替换', 409))
    await expect(save).rejects.toThrow()
    expect(store.currentDraft.id).toBe('new-session')
    expect(store.currentDraft.workspaceRetired).not.toBe(true)
    expect(store.mutationError).toBe('')
  })

  it('honors irreversible retirement from an older overlapping OCR even when readback is offline', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const pipeline = store.beginFilePipeline()
    const uploadB = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
    const ocrA = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: serverFile('a') })
      .mockReturnValueOnce(uploadB.promise)
    vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(ocrA.promise)
    vi.mocked(getReimbursementDraft).mockRejectedValue(new Error('回读断线'))
    await store.uploadFile(new File(['a'], 'a.jpg'), 'ATTACHMENT_ONLY', 'other', true, pipeline)
    const recognizing = store.recognizeFile('a', 2026, pipeline).catch((error: unknown) => error)
    const uploading = store.uploadFile(new File(['b'], 'b.jpg'), 'ATTACHMENT_ONLY', 'other', true, pipeline)
    uploadB.resolve({ draftId: 'draft-1', revision: 3, file: serverFile('b') })
    await uploading
    ocrA.reject(responseError('REIMBURSEMENT_DRAFT_REPLACED', '已新开另一笔报销', 409))
    await recognizing
    expect(await store.finishFilePipeline(pipeline)).toBe(false)
    expect(store.currentDraft?.workspaceRetired).toBe(true)
    expect(store.files.map((file) => file.id)).toEqual(['a', 'b'])
    expect(store.busy).toBe(false)
  })

  it('preserves a query-date error code and clears it on a successful retry or session reset', async () => {
    const store = useReimbursementDraftStore()
    vi.mocked(listOaTravelApprovals).mockRejectedValueOnce({ isAxiosError: true, response: { data: { error: { code: 'DINGTALK_QUERY_TIME_INVALID', message: '请调整查询日期' } } } })
    await store.loadTravelApprovals()
    expect(store.travelApprovalsErrorCode).toBe('DINGTALK_QUERY_TIME_INVALID')
    expect(store.travelApprovalsError).toBe('请调整查询日期')
    const pending = deferred<Awaited<ReturnType<typeof listOaTravelApprovals>>>()
    vi.mocked(listOaTravelApprovals).mockReturnValueOnce(pending.promise)
    const retry = store.loadTravelApprovals()
    expect(store.loadingTravelApprovals).toBe(true)
    expect(store.travelApprovalsError).toBe('请调整查询日期')
    pending.resolve({ templateConfigVersion: 12, queryWindow: { from: '2026-08-01', to: '2026-08-31' }, items: [] })
    await retry
    expect(store.travelApprovalsErrorCode).toBe('')
    expect(store.travelApprovalsError).toBe('')
    store.travelApprovalsErrorCode = 'DINGTALK_QUERY_TIME_INVALID'; store.reset()
    expect(store.travelApprovalsErrorCode).toBe('')
  })

  it('retains the current draft and files when a complete read is rejected before adoption', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft('draft-1', 1)
    store.files = [serverFile('old-file')]
    const latest = { ...draft('draft-1', 5), status: 'LOCKED' as const }
    vi.mocked(getReimbursementDraft).mockResolvedValue(latest)
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({ draftId: 'draft-1', revision: 5, items: [serverFile('new-file')] })
    const shouldAdopt = vi.fn(() => false)
    expect(await store.loadDraft('draft-1', true, shouldAdopt)).toBe(false)
    expect(shouldAdopt).toHaveBeenCalledWith({ draft: latest, files: [serverFile('new-file')], pendingUploads: [] })
    expect(store.currentDraft.revision).toBe(1)
    expect(store.files.map((f) => f.id)).toEqual(['old-file'])
    expect(store.loadError).toBe('')
    expect(await store.loadDraft('draft-1', true)).toBe(true)
    expect(store.currentDraft.revision).toBe(5)
    expect(store.files.map((f) => f.id)).toEqual(['new-file'])
  })

  beforeEach(() => {
    input = manualExpenseInputFixture()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async draftId => {
      const store = useReimbursementDraftStore()
      return { draftId, revision: store.currentDraft?.revision ?? 0, items: [...store.files] }
    })
  })

  it('aborts superseded OA option loads and discards their late responses', async () => {
    const first = deferred<Awaited<ReturnType<typeof getOaReimbursementOptions>>>()
    const second = deferred<Awaited<ReturnType<typeof getOaReimbursementOptions>>>()
    const signals: AbortSignal[] = []
    vi.mocked(getOaReimbursementOptions)
      .mockImplementationOnce((options) => {
        signals.push(options!.signal!)
        return first.promise
      })
      .mockImplementationOnce((options) => {
        signals.push(options!.signal!)
        return second.promise
      })
    const store = useReimbursementDraftStore()

    const stale = store.loadReimbursementOptions()
    const current = store.loadReimbursementOptions()
    second.resolve({
      templateConfigVersion: 2,
      reimbursementProcessCode: 'PROC-2',
      companyOptions: [],
      budgetCodeOptions: [],
      travelProfiles: [],
    })
    await current
    first.resolve({
      templateConfigVersion: 1,
      reimbursementProcessCode: 'PROC-1',
      companyOptions: [],
      budgetCodeOptions: [],
      travelProfiles: [],
    })
    await stale

    expect(signals[0]?.aborted).toBe(true)
    expect(store.reimbursementOptions?.templateConfigVersion).toBe(2)
    expect(store.loadingReimbursementOptions).toBe(false)
  })

  it.each([
    { code: null, status: undefined, preserve: true },
    { code: null, status: 502, preserve: true },
    { code: null, status: 429, preserve: true },
    { code: 'DINGTALK_OPENAPI_FAILED', status: 502, preserve: true },
    { code: 'DINGTALK_RATE_LIMITED', status: 503, preserve: true },
    { code: 'DINGTALK_API_QUOTA_EXCEEDED', status: 503, preserve: true },
    { code: 'INTERNAL_ERROR', status: 500, preserve: true },
    { code: null, status: 401, preserve: false },
    { code: null, status: 403, preserve: false },
    { code: 'DINGTALK_OPENAPI_FAILED', status: 401, preserve: false },
    { code: 'DINGTALK_OPENAPI_FAILED', status: 403, preserve: false },
    { code: 'OA_TEMPLATE_CONFIRMATION_REQUIRED', status: 409, preserve: false },
    { code: 'DINGTALK_PERMISSION_MISSING', status: 403, preserve: false },
    { code: 'OA_TEMPLATE_PROCESS_CODE_INVALID', status: 400, preserve: false },
    { code: 'INVALID_SYSTEM_CONFIGURATION', status: 500, preserve: false },
  ])('preserves known options only across passive transient failures, $code/$status', async ({ code, status, preserve }) => {
    const store = useReimbursementDraftStore()
    const current = { templateConfigVersion: 12, reimbursementProcessCode: 'PROC-REIMBURSEMENT',
      companyOptions: [], budgetCodeOptions: [], travelProfiles: [] }
    store.reimbursementOptions = current
    const error = code ? responseError(code, '合成选项读取错误', status)
      : status ? Object.assign(new Error('Synthetic gateway error'), { isAxiosError: true, response: { status } })
        : new Error('Synthetic network timeout')
    vi.mocked(getOaReimbursementOptions).mockRejectedValueOnce(error)
    await store.loadReimbursementOptions({ background: true })
    expect(store.reimbursementOptions).toEqual(current)
    expect(store.reimbursementOptionsError === '').toBe(preserve)
    expect(store.loadingReimbursementOptions).toBe(false)
    expect(store.busy).toBe(false)
  })

  it.each([false, true])('reports transient read failures for explicit loading or missing options, background=%s', async (background) => {
    const store = useReimbursementDraftStore()
    if (!background) store.reimbursementOptions = {
      templateConfigVersion: 12, reimbursementProcessCode: 'PROC-REIMBURSEMENT',
      companyOptions: [], budgetCodeOptions: [], travelProfiles: [],
    }
    vi.mocked(getOaReimbursementOptions).mockRejectedValueOnce(new Error('Synthetic network timeout'))
    await store.loadReimbursementOptions({ background })
    expect(store.reimbursementOptionsError).toBe('Synthetic network timeout')
  })

  it.each([false, true])('reports quota errors for explicit loading or missing options, background=%s', async (background) => {
    const store = useReimbursementDraftStore()
    if (!background) store.reimbursementOptions = {
      templateConfigVersion: 12, reimbursementProcessCode: 'PROC-REIMBURSEMENT',
      companyOptions: [], budgetCodeOptions: [], travelProfiles: [],
    }
    vi.mocked(getOaReimbursementOptions).mockRejectedValueOnce(
      responseError('DINGTALK_API_QUOTA_EXCEEDED', '钉钉企业 API 调用额度已达上限', 503),
    )
    await store.loadReimbursementOptions({ background })
    expect(store.reimbursementOptionsErrorCode).toBe('DINGTALK_API_QUOTA_EXCEEDED')
    expect(store.reimbursementOptionsError).toContain('调用额度')
  })

  it('adopts budget options from the approval query without changing saved input or files', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = structuredClone(draft())
    store.files = [serverFile()]
    const latestOptions = {
      templateConfigVersion: 12, reimbursementProcessCode: 'PROC-REIMBURSEMENT',
      companyOptions: [], travelProfiles: [],
      budgetCodeOptions: [{ value: 'DEMO-NEW', label: '新的合成预算', key: null }],
    }
    vi.mocked(listOaTravelApprovals).mockResolvedValueOnce({
      templateConfigVersion: 12, queryWindow: { from: '2026-08-01', to: '2026-09-04' },
      items: [], reimbursementOptions: latestOptions,
    })
    await store.loadTravelApprovals()
    expect(store.reimbursementOptions).toEqual(latestOptions)
    expect(store.currentDraft).toEqual(draft())
    expect(store.files).toEqual([serverFile()])
    expect(getOaReimbursementOptions).not.toHaveBeenCalled()
  })

  it('does not let an older options response overwrite budgets from a newer approval query', async () => {
    const store = useReimbursementDraftStore()
    const pending = deferred<Awaited<ReturnType<typeof getOaReimbursementOptions>>>()
    vi.mocked(getOaReimbursementOptions).mockReturnValueOnce(pending.promise)
    const stale = store.loadReimbursementOptions()
    const latest = {
      templateConfigVersion: 12, reimbursementProcessCode: 'PROC-REIMBURSEMENT',
      companyOptions: [], travelProfiles: [], budgetCodeOptions: [{ value: 'NEW', label: '新预算', key: null }],
    }
    vi.mocked(listOaTravelApprovals).mockResolvedValueOnce({
      templateConfigVersion: 12, queryWindow: { from: '2026-08-01', to: '2026-09-04' },
      items: [], reimbursementOptions: latest,
    })
    await store.loadTravelApprovals()
    pending.resolve({ ...latest, budgetCodeOptions: [] })
    await stale
    expect(store.reimbursementOptions).toEqual(latest)
    expect(store.loadingReimbursementOptions).toBe(false)
  })

  it('does not clear a newer template rejection with an older successful approval response', async () => {
    const store = useReimbursementDraftStore()
    const pending = deferred<Awaited<ReturnType<typeof listOaTravelApprovals>>>()
    vi.mocked(listOaTravelApprovals).mockReturnValueOnce(pending.promise)
    const query = store.loadTravelApprovals()
    vi.mocked(getOaReimbursementOptions).mockRejectedValueOnce(
      responseError('OA_TEMPLATE_CONFIRMATION_REQUIRED', '模板字段结构已变化', 409),
    )
    await store.loadReimbursementOptions()
    pending.resolve({
      templateConfigVersion: 12, queryWindow: { from: '2026-08-01', to: '2026-09-04' }, items: [],
      reimbursementOptions: {
        templateConfigVersion: 12, reimbursementProcessCode: 'PROC-REIMBURSEMENT',
        companyOptions: [], budgetCodeOptions: [], travelProfiles: [],
      },
    })
    await query
    expect(store.reimbursementOptionsErrorCode).toBe('OA_TEMPLATE_CONFIRMATION_REQUIRED')
    expect(store.reimbursementOptions).toBeNull()
  })

  it('rejects approval/options version mismatches without replacing the current options', async () => {
    const store = useReimbursementDraftStore()
    vi.mocked(listOaTravelApprovals).mockResolvedValueOnce({
      templateConfigVersion: 12, queryWindow: { from: '2026-08-01', to: '2026-09-04' }, items: [],
      reimbursementOptions: {
        templateConfigVersion: 13, reimbursementProcessCode: 'PROC-REIMBURSEMENT',
        companyOptions: [], budgetCodeOptions: [], travelProfiles: [],
      },
    })
    await store.loadTravelApprovals()
    expect(store.reimbursementOptions).toBeNull()
    expect(store.travelApprovalsErrorCode).toBe('OA_TEMPLATE_CONFIGURATION_CHANGED')
  })

  it('keeps only the newest cancellable travel approval search', async () => {
    const first = deferred<Awaited<ReturnType<typeof listOaTravelApprovals>>>()
    const second = deferred<Awaited<ReturnType<typeof listOaTravelApprovals>>>()
    const signals: AbortSignal[] = []
    vi.mocked(listOaTravelApprovals)
      .mockImplementationOnce((options) => {
        signals.push(options!.signal!)
        return first.promise
      })
      .mockImplementationOnce((options) => {
        signals.push(options!.signal!)
        return second.promise
      })
    const store = useReimbursementDraftStore()

    const stale = store.loadTravelApprovals({ query: '旧查询' })
    const current = store.loadTravelApprovals({ query: '新查询' })
    second.resolve({
      templateConfigVersion: 2,
      queryWindow: { from: '2026-08-01', to: '2026-09-04' },
      items: [{
        processInstanceId: 'new-instance',
        profileKey: 'business',
        profileDisplayName: '商务出差',
        sourceProcessCode: 'PROC-TRAVEL',
        travelTypeOption: { value: 'business', label: '商务出差', key: null },
        title: '新查询结果',
        businessId: 'BIZ-2',
        startDate: '2026-09-01',
        endDate: '2026-09-02',
        createdAt: '2026-09-01T00:00:00Z',
        finishedAt: '2026-09-02T00:00:00Z',
      }],
    })
    await current
    first.resolve({
      templateConfigVersion: 1,
      queryWindow: { from: '2026-07-01', to: '2026-08-01' },
      items: [],
    })
    await stale

    expect(signals[0]?.aborted).toBe(true)
    expect(listOaTravelApprovals).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ query: '新查询', signal: expect.any(AbortSignal) }),
    )
    expect(store.travelApprovals.map((approval) => approval.processInstanceId))
      .toEqual(['new-instance'])
    expect(store.travelApprovalTemplateConfigVersion).toBe(2)
    expect(store.loadingTravelApprovals).toBe(false)
  })

  it('keeps the current detail if a prepared workspace is retired before its readback', async () => {
    const store = useReimbursementDraftStore()
    const original = draft('historical-success')
    store.currentDraft = original
    store.files = [serverFile('historical-file')]
    const prepared = draft('prepared-b')
    vi.mocked(createReimbursementDraft).mockResolvedValue(prepared)
    vi.mocked(getReimbursementDraft).mockResolvedValue({ ...prepared, workspaceRetired: true })
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({ draftId: prepared.id, revision: prepared.revision, items: [] })

    await expect(store.createDraft(input, true)).rejects.toThrow('当前报销已变化')

    expect(store.currentDraft?.id).toBe(original.id)
    expect(store.files[0]?.id).toBe('historical-file')
    expect(store.mutationError).toContain('当前报销已变化')
    expect(createReimbursementDraft).toHaveBeenCalledOnce()
  })

  it('keeps only the authoritative server file record after upload', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1',
      revision: 2,
      file: serverFile(),
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)
    const localFile = new File(['bytes'], 'local-selection.jpg', { type: 'image/jpeg' })

    await store.uploadFile(localFile)

    expect(uploadReimbursementDraftFile).toHaveBeenCalledWith(
      'draft-1',
      1,
      localFile,
      expect.objectContaining({ role: 'EXPENSE_SOURCE' }),
    )
    expect(store.currentDraft?.revision).toBe(2)
    expect(store.files).toEqual([serverFile()])
    expect(store.files[0]).not.toHaveProperty('file')
    expect(store.files[0]!.name).not.toBe(localFile.name)
  })

  it('aborts the old detail request and discards its late response', async () => {
    const firstDraft = deferred<ReimbursementDraft>()
    const firstFiles = deferred<{
      draftId: string
      revision: number
      items: ReimbursementDraftFile[]
    }>()
    const seenSignals: AbortSignal[] = []
    vi.mocked(getReimbursementDraft).mockImplementation((id, options) => {
      seenSignals.push(options!.signal!)
      return id === 'draft-a' ? firstDraft.promise : Promise.resolve(draft('draft-b', 2))
    })
    vi.mocked(listReimbursementDraftFiles).mockImplementation((id) => (
      id === 'draft-a'
        ? firstFiles.promise
        : Promise.resolve({ draftId: 'draft-b', revision: 2, items: [serverFile('file-b')] })
    ))
    const store = useReimbursementDraftStore()

    const openingA = store.loadDraft('draft-a')
    const openingB = store.loadDraft('draft-b')
    await openingB
    firstDraft.resolve(draft('draft-a'))
    firstFiles.resolve({ draftId: 'draft-a', revision: 1, items: [serverFile('file-a')] })
    await openingA

    expect(seenSignals[0]!.aborted).toBe(true)
    expect(store.currentDraft?.id).toBe('draft-b')
    expect(store.files.map((file) => file.id)).toEqual(['file-b'])
  })

  it('isolates the previous draft and tombstones a missing target while switching', async () => {
    vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft('draft-a'))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({
      draftId: 'draft-a', revision: 1, items: [serverFile('file-a')],
    })
    const store = useReimbursementDraftStore()
    await store.loadDraft('draft-a')
    vi.mocked(getReimbursementDraft).mockRejectedValueOnce(responseError(
      'REIMBURSEMENT_DRAFT_NOT_FOUND',
      '草稿不存在',
      404,
    ))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({
      draftId: 'draft-b', revision: 1, items: [],
    })

    const openingB = store.loadDraft('draft-b')

    expect(store.currentDraft).toBeNull()
    expect(store.files).toEqual([])
    await openingB
    expect(store.currentDraft).toBeNull()
    expect(store.files).toEqual([])
  })

  it('tombstones the current draft when an ordinary reload confirms it is missing', async () => {
    vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft('draft-a'))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({
      draftId: 'draft-a', revision: 1, items: [serverFile('file-a')],
    })
    const store = useReimbursementDraftStore()
    await store.loadDraft('draft-a')
    vi.mocked(getReimbursementDraft).mockRejectedValueOnce(responseError(
      'REIMBURSEMENT_DRAFT_NOT_FOUND',
      '草稿不存在',
      404,
    ))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({
      draftId: 'draft-a', revision: 1, items: [serverFile('stale-file')],
    })

    await store.loadDraft('draft-a')

    expect(store.currentDraft).toBeNull()
    expect(store.files).toEqual([])
  })

  it('does not let an older create response replace a draft opened afterward', async () => {
    const created = deferred<ReimbursementDraft>()
    vi.mocked(createReimbursementDraft).mockReturnValue(created.promise)
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft('draft-opened', 3))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-opened', revision: 3, items: [serverFile('opened-file')],
    })
    const store = useReimbursementDraftStore()

    const creating = store.createDraft(input)
    await store.loadDraft('draft-opened')
    created.resolve(draft('draft-created', 1))
    await creating

    expect(store.currentDraft?.id).toBe('draft-opened')
    expect(store.files.map((file) => file.id)).toEqual(['opened-file'])
  })

  it('keeps a pending draft load alive when an older create settles first', async () => {
    const created = deferred<ReimbursementDraft>()
    const openedDraft = deferred<ReimbursementDraft>()
    const openedFiles = deferred<Awaited<ReturnType<typeof listReimbursementDraftFiles>>>()
    let detailSignal: AbortSignal | undefined
    vi.mocked(createReimbursementDraft).mockReturnValue(created.promise)
    vi.mocked(getReimbursementDraft).mockImplementation((_draftId, options) => {
      detailSignal = options?.signal
      return openedDraft.promise
    })
    vi.mocked(listReimbursementDraftFiles).mockReturnValue(openedFiles.promise)
    const store = useReimbursementDraftStore()

    const creating = store.createDraft(input)
    const opening = store.loadDraft('draft-opened')
    created.resolve(draft('draft-created'))
    await creating

    expect(detailSignal?.aborted).toBe(false)
    openedDraft.resolve(draft('draft-opened', 3))
    openedFiles.resolve({
      draftId: 'draft-opened', revision: 3, items: [serverFile('opened-file')],
    })
    await opening

    expect(store.currentDraft?.id).toBe('draft-opened')
    expect(store.files.map((file) => file.id)).toEqual(['opened-file'])
  })

  it('discards a mutation response after the user opens another draft', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft('draft-a'))
    const saved = deferred<ReimbursementDraft>()
    vi.mocked(updateReimbursementDraft).mockReturnValue(saved.promise)
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft('draft-b', 4))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-b', revision: 4, items: [serverFile('file-b')],
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    const saving = store.saveDraft(input)
    await store.loadDraft('draft-b')
    saved.resolve(draft('draft-a', 2))
    await saving

    expect(store.currentDraft?.id).toBe('draft-b')
    expect(store.currentDraft?.revision).toBe(4)
    expect(store.files.map((file) => file.id)).toEqual(['file-b'])
  })

  it('keeps a pending new-draft load alive when an older mutation settles first', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft('draft-a'))
    const saved = deferred<ReimbursementDraft>()
    const openedDraft = deferred<ReimbursementDraft>()
    const openedFiles = deferred<Awaited<ReturnType<typeof listReimbursementDraftFiles>>>()
    let detailSignal: AbortSignal | undefined
    vi.mocked(updateReimbursementDraft).mockReturnValue(saved.promise)
    vi.mocked(getReimbursementDraft).mockImplementation((_draftId, options) => {
      detailSignal = options?.signal
      return openedDraft.promise
    })
    vi.mocked(listReimbursementDraftFiles).mockReturnValue(openedFiles.promise)
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    const saving = store.saveDraft(input)
    const opening = store.loadDraft('draft-b')
    saved.resolve(draft('draft-a', 2))
    await saving

    expect(detailSignal?.aborted).toBe(false)
    openedDraft.resolve(draft('draft-b', 4))
    openedFiles.resolve({
      draftId: 'draft-b', revision: 4, items: [serverFile('file-b')],
    })
    await opening

    expect(store.currentDraft?.id).toBe('draft-b')
    expect(store.currentDraft?.revision).toBe(4)
    expect(store.files.map((file) => file.id)).toEqual(['file-b'])
  })

  it('aborts a detail read started before a mutation and rejects its equal-revision files', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const staleDraft = deferred<ReimbursementDraft>()
    const staleFiles = deferred<{
      draftId: string
      revision: number
      items: ReimbursementDraftFile[]
    }>()
    let detailSignal: AbortSignal | undefined
    vi.mocked(getReimbursementDraft).mockImplementation((_draftId, options) => {
      detailSignal = options!.signal
      return staleDraft.promise
    })
    vi.mocked(listReimbursementDraftFiles).mockReturnValue(staleFiles.promise)
    vi.mocked(deleteReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 2, deletedFileId: 'file-1',
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)
    store.files = [serverFile()]

    const loading = store.loadDraft('draft-1')
    await store.removeFile('file-1')

    expect(detailSignal?.aborted).toBe(true)
    staleDraft.resolve(draft('draft-1', 2))
    staleFiles.resolve({
      draftId: 'draft-1',
      revision: 2,
      items: [{ ...serverFile(), status: 'DELETING' }],
    })
    await loading

    expect(deleteReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(store.currentDraft?.revision).toBe(2)
    expect(store.files).toEqual([])
    expect(store.loadingCurrentDraft).toBe(false)
  })

  it('does not let an equal-revision WRITING snapshot replace a completed upload', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const staleDraft = deferred<ReimbursementDraft>()
    const staleFiles = deferred<{
      draftId: string
      revision: number
      items: ReimbursementDraftFile[]
    }>()
    let detailSignal: AbortSignal | undefined
    vi.mocked(getReimbursementDraft).mockImplementation((_draftId, options) => {
      detailSignal = options!.signal
      return staleDraft.promise
    })
    vi.mocked(listReimbursementDraftFiles).mockReturnValue(staleFiles.promise)
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 2, file: serverFile(),
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    const loading = store.loadDraft('draft-1')
    await store.uploadFile(new File(['bytes'], '票据.jpg'))

    expect(detailSignal?.aborted).toBe(true)
    staleDraft.resolve(draft('draft-1', 2))
    staleFiles.resolve({
      draftId: 'draft-1',
      revision: 2,
      items: [{ ...serverFile(), status: 'WRITING' }],
    })
    await loading

    expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(store.currentDraft?.revision).toBe(2)
    expect(store.files[0]?.status).toBe('ACTIVE')
  })

  it('aborts a detail read started during a mutation when that mutation finishes', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const ocr = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    const staleDraft = deferred<ReimbursementDraft>()
    const staleFiles = deferred<{
      draftId: string
      revision: number
      items: ReimbursementDraftFile[]
    }>()
    let detailSignal: AbortSignal | undefined
    vi.mocked(recognizeReimbursementDraftFile).mockReturnValue(ocr.promise)
    vi.mocked(getReimbursementDraft).mockImplementation((_draftId, options) => {
      detailSignal = options!.signal
      return staleDraft.promise
    })
    vi.mocked(listReimbursementDraftFiles).mockReturnValue(staleFiles.promise)
    const store = useReimbursementDraftStore()
    await store.createDraft(input)
    store.files = [serverFile()]

    const recognizing = store.recognizeFile('file-1', 2026)
    const loading = store.loadDraft('draft-1')
    ocr.resolve({
      draftId: 'draft-1',
      revision: 2,
      file: { ...serverFile(), ocrStatus: 'COMPLETE' },
    })
    await recognizing

    expect(detailSignal?.aborted).toBe(true)
    staleDraft.resolve(draft('draft-1', 2))
    staleFiles.resolve({
      draftId: 'draft-1',
      revision: 2,
      items: [{ ...serverFile(), ocrStatus: 'RUNNING' }],
    })
    await loading

    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(store.currentDraft?.revision).toBe(2)
    expect(store.files[0]?.ocrStatus).toBe('COMPLETE')
    expect(store.loadingCurrentDraft).toBe(false)
  })

  it('serializes the next mutation behind a failed operation and uses the refreshed revision', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const staleDraft = deferred<ReimbursementDraft>()
    const staleFiles = deferred<Awaited<ReturnType<typeof listReimbursementDraftFiles>>>()
    const failure = responseError(
      'REIMBURSEMENT_STORAGE_ERROR',
      '文件物理清理失败',
      500,
    )
    vi.mocked(deleteReimbursementDraftFile).mockRejectedValue(failure)
    vi.mocked(getReimbursementDraft).mockReturnValue(staleDraft.promise)
    vi.mocked(listReimbursementDraftFiles).mockReturnValue(staleFiles.promise)
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1',
      revision: 3,
      file: { ...serverFile(), ocrStatus: 'COMPLETE' },
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)
    store.files = [serverFile()]

    const removing = store.removeFile('file-1')
    void removing.catch(() => undefined)
    await vi.waitFor(() => expect(getReimbursementDraft).toHaveBeenCalledOnce())
    const recognizing = store.recognizeFile('file-1', 2026)
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    staleDraft.resolve(draft('draft-1', 2))
    staleFiles.resolve({
      draftId: 'draft-1',
      revision: 2,
      items: [{ ...serverFile(), status: 'DELETING' }],
    })
    await expect(removing).rejects.toBe(failure)
    await recognizing

    expect(recognizeReimbursementDraftFile).toHaveBeenCalledWith(
      'draft-1', 'file-1', { expectedRevision: 2, tripYear: 2026 }, expect.any(Object),
    )
    expect(store.currentDraft?.revision).toBe(3)
    expect(store.files[0]?.status).toBe('ACTIVE')
    expect(store.files[0]?.ocrStatus).toBe('COMPLETE')
  })

  it('retries an inconsistent read only once and adopts a matching snapshot', async () => {
    vi.mocked(getReimbursementDraft)
      .mockResolvedValueOnce(draft('draft-1', 1))
      .mockResolvedValueOnce(draft('draft-1', 2))
    vi.mocked(listReimbursementDraftFiles)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, items: [serverFile()] })
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, items: [serverFile()] })
    const store = useReimbursementDraftStore()

    await store.loadDraft('draft-1')

    expect(getReimbursementDraft).toHaveBeenCalledTimes(2)
    expect(listReimbursementDraftFiles).toHaveBeenCalledTimes(2)
    expect(store.currentDraft?.revision).toBe(2)
    expect(store.files).toEqual([serverFile()])
  })

  it('refreshes after a revision conflict without replaying the write', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    vi.mocked(updateReimbursementDraft).mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 409,
        data: {
          error: {
            code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT',
            message: '报销内容版本已更新，请刷新后重试',
          },
        },
      },
    })
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft('draft-1', 3))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-1', revision: 3, items: [serverFile()],
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    await expect(store.saveDraft(input)).rejects.toBeTruthy()

    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    expect(listReimbursementDraftFiles).toHaveBeenCalledOnce()
    expect(store.currentDraft?.revision).toBe(3)
    expect(store.revisionConflict).toBe(true)
    expect(store.mutationError).toContain('核对最新报销内容')
  })

  it('flags changed business input read back after a file upload loses its response', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('上传连接中断'))
    vi.mocked(getReimbursementDraft).mockResolvedValue({ ...draft('draft-1', 2), input: {
      ...input, items: [{ ...input.items[0]!, amount: '88.88' }],
    } })
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({ draftId: 'draft-1', revision: 2, items: [] })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    await expect(store.uploadFile(new File(['proof'], 'proof.pdf'), 'ATTACHMENT_ONLY', 'itinerary'))
      .rejects.toThrow('上传连接中断')

    expect(store.currentDraft?.input.items[0]?.amount).toBe('88.88')
    expect(store.revisionConflict).toBe(true)
    expect(store.mutationError).toContain('核对最新报销内容')
  })

  it('deletes one expected revision and removes or clears its local state', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    vi.mocked(deleteReimbursementDraft).mockResolvedValue({ deletedDraftId: 'draft-1' })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)
    store.files = [serverFile()]

    await expect(store.deleteCurrentDraft()).resolves.toEqual({
      deletedDraftId: 'draft-1',
    })

    expect(deleteReimbursementDraft).toHaveBeenCalledOnce()
    expect(deleteReimbursementDraft).toHaveBeenCalledWith(
      'draft-1',
      1,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(store.currentDraft).toBeNull()
    expect(store.files).toEqual([])
  })

  it('keeps a pending new-draft load alive when an older delete settles first', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft('draft-a'))
    const deleted = deferred<Awaited<ReturnType<typeof deleteReimbursementDraft>>>()
    const openedDraft = deferred<ReimbursementDraft>()
    const openedFiles = deferred<Awaited<ReturnType<typeof listReimbursementDraftFiles>>>()
    let detailSignal: AbortSignal | undefined
    vi.mocked(deleteReimbursementDraft).mockReturnValue(deleted.promise)
    vi.mocked(getReimbursementDraft).mockImplementation((_draftId, options) => {
      detailSignal = options?.signal
      return openedDraft.promise
    })
    vi.mocked(listReimbursementDraftFiles).mockReturnValue(openedFiles.promise)
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    const deleting = store.deleteCurrentDraft()
    const opening = store.loadDraft('draft-b')
    deleted.resolve({ deletedDraftId: 'draft-a' })
    await deleting

    expect(detailSignal?.aborted).toBe(false)
    openedDraft.resolve(draft('draft-b', 4))
    openedFiles.resolve({
      draftId: 'draft-b', revision: 4, items: [serverFile('file-b')],
    })
    await opening

    expect(store.currentDraft?.id).toBe('draft-b')
    expect(store.files.map((file) => file.id)).toEqual(['file-b'])
  })

  it('clears a draft opened after its non-current deletion succeeds', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft('draft-current'))
    const deletion = deferred<Awaited<ReturnType<typeof deleteReimbursementDraft>>>()
    vi.mocked(deleteReimbursementDraft).mockReturnValue(deletion.promise)
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft('draft-target'))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-target', revision: 1, items: [serverFile('target-file')],
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    const deleting = store.deleteDraft('draft-target', 1)
    await store.loadDraft('draft-target')
    expect(store.currentDraft?.id).toBe('draft-target')

    deletion.resolve({ deletedDraftId: 'draft-target' })
    await deleting

    expect(store.currentDraft).toBeNull()
    expect(store.files).toEqual([])
  })

  it('reloads a conflicting draft deletion once without replaying DELETE', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const failure = responseError(
      'REIMBURSEMENT_DRAFT_REVISION_CONFLICT',
      '草稿已更新',
      409,
    )
    vi.mocked(deleteReimbursementDraft).mockRejectedValue(failure)
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft('draft-1', 2))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-1', revision: 2, items: [serverFile()],
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    await expect(store.deleteCurrentDraft()).rejects.toBe(failure)

    expect(deleteReimbursementDraft).toHaveBeenCalledOnce()
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    expect(listReimbursementDraftFiles).toHaveBeenCalledOnce()
    expect(store.currentDraft?.revision).toBe(2)
    expect(store.revisionConflict).toBe(true)
    expect(store.mutationError).toContain('重新删除')
  })

  it('reloads an expired authoritative draft after any draft deletion failure', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const failure = responseError(
      'REIMBURSEMENT_DRAFT_EXPIRED',
      '草稿已过期',
      409,
    )
    vi.mocked(deleteReimbursementDraft).mockRejectedValue(failure)
    vi.mocked(getReimbursementDraft).mockResolvedValue({
      ...draft('draft-1', 2), status: 'EXPIRED',
    })
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-1', revision: 2, items: [serverFile('authoritative-file')],
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)
    store.files = [serverFile('stale-file')]

    await expect(store.deleteCurrentDraft()).rejects.toBe(failure)

    expect(deleteReimbursementDraft).toHaveBeenCalledOnce()
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    expect(listReimbursementDraftFiles).toHaveBeenCalledOnce()
    expect(store.currentDraft?.revision).toBe(2)
    expect(store.currentDraft?.status).toBe('EXPIRED')
    expect(store.files.map((file) => file.id)).toEqual(['authoritative-file'])
    expect(store.revisionConflict).toBe(false)
    expect(store.mutationError).toContain('草稿已过期')
    expect(store.mutationError).toContain('已同步报销内容最新状态')
  })

  it('checks a failed deletion without altering the currently open draft', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft('draft-current'))
    const failure = responseError(
      'REIMBURSEMENT_STORAGE_ERROR',
      '删除结果确认失败',
      500,
    )
    vi.mocked(deleteReimbursementDraft).mockRejectedValue(failure)
    vi.mocked(getReimbursementDraft).mockResolvedValue({
      ...draft('draft-list', 2), status: 'EXPIRED',
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)
    store.files = [serverFile('current-file')]

    await expect(store.deleteDraft('draft-list', 1)).rejects.toBe(failure)

    expect(deleteReimbursementDraft).toHaveBeenCalledOnce()
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    expect(getReimbursementDraft).toHaveBeenCalledWith(
      'draft-list',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(listReimbursementDraftFiles).not.toHaveBeenCalled()
    expect(store.currentDraft?.id).toBe('draft-current')
    expect(store.currentDraft?.revision).toBe(1)
    expect(store.files.map((file) => file.id)).toEqual(['current-file'])
    expect(store.mutationError).toContain('删除结果确认失败')
    expect(store.mutationError).toContain('最新状态同步失败')
  })

  it('tombstones a draft opened after its non-current deletion began', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft('draft-current'))
    const deletion = deferred<Awaited<ReturnType<typeof deleteReimbursementDraft>>>()
    const failure = responseError(
      'REIMBURSEMENT_STORAGE_ERROR',
      '删除结果确认失败',
      500,
    )
    vi.mocked(deleteReimbursementDraft).mockReturnValue(deletion.promise)
    vi.mocked(getReimbursementDraft)
      .mockResolvedValueOnce(draft('draft-target'))
      .mockRejectedValueOnce(responseError(
        'REIMBURSEMENT_DRAFT_NOT_FOUND',
        '草稿不存在',
        404,
      ))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({
      draftId: 'draft-target', revision: 1, items: [serverFile('target-file')],
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    const deleting = store.deleteDraft('draft-target', 1)
    await store.loadDraft('draft-target')
    expect(store.currentDraft?.id).toBe('draft-target')
    deletion.reject(failure)

    await expect(deleting).rejects.toBe(failure)
    expect(deleteReimbursementDraft).toHaveBeenCalledOnce()
    expect(store.currentDraft).toBeNull()
    expect(store.files).toEqual([])
  })

  it('does not discard a current save when an unrelated draft is confirmed missing', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft('draft-current'))
    const saved = deferred<ReimbursementDraft>()
    const deletionFailure = responseError(
      'REIMBURSEMENT_STORAGE_ERROR',
      '删除结果确认失败',
      500,
    )
    vi.mocked(updateReimbursementDraft).mockReturnValue(saved.promise)
    vi.mocked(deleteReimbursementDraft).mockRejectedValue(deletionFailure)
    vi.mocked(getReimbursementDraft).mockRejectedValue(responseError(
      'REIMBURSEMENT_DRAFT_NOT_FOUND',
      '草稿不存在',
      404,
    ))
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    const saving = store.saveDraft(input)
    await expect(store.deleteDraft('draft-list', 1)).rejects.toBe(deletionFailure)
    saved.resolve(draft('draft-current', 2))
    await saving

    expect(store.currentDraft?.id).toBe('draft-current')
    expect(store.currentDraft?.revision).toBe(2)
  })

  it('ignores a late deletion check after that draft is removed', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft('draft-current'))
    const staleSummary = deferred<ReimbursementDraft>()
    const deletionFailure = responseError(
      'REIMBURSEMENT_STORAGE_ERROR',
      '删除结果确认失败',
      500,
    )
    vi.mocked(deleteReimbursementDraft)
      .mockRejectedValueOnce(deletionFailure)
      .mockResolvedValueOnce({ deletedDraftId: 'draft-list' })
    vi.mocked(getReimbursementDraft).mockReturnValue(staleSummary.promise)
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    const staleDeletion = store.deleteDraft('draft-list', 1)
    await vi.waitFor(() => expect(getReimbursementDraft).toHaveBeenCalledOnce())
    await store.deleteDraft('draft-list', 1)
    staleSummary.resolve(draft('draft-list', 1))
    await expect(staleDeletion).rejects.toBe(deletionFailure)

    expect(store.currentDraft?.id).toBe('draft-current')
  })

  it('tombstones a missing current draft without accepting a stale detail read', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const failure = responseError(
      'REIMBURSEMENT_STORAGE_ERROR',
      '删除结果确认失败',
      500,
    )
    const staleDraft = deferred<ReimbursementDraft>()
    const staleFiles = deferred<Awaited<ReturnType<typeof listReimbursementDraftFiles>>>()
    vi.mocked(deleteReimbursementDraft).mockRejectedValue(failure)
    vi.mocked(getReimbursementDraft)
      .mockReturnValueOnce(staleDraft.promise)
      .mockRejectedValueOnce(responseError(
        'REIMBURSEMENT_DRAFT_NOT_FOUND',
        '草稿不存在',
        404,
      ))
    vi.mocked(listReimbursementDraftFiles)
      .mockReturnValueOnce(staleFiles.promise)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 1, items: [] })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)
    store.files = [serverFile('local-file')]

    const loading = store.loadDraft('draft-1')
    await expect(store.deleteCurrentDraft()).rejects.toBe(failure)

    expect(deleteReimbursementDraft).toHaveBeenCalledOnce()
    expect(store.currentDraft).toBeNull()
    expect(store.files).toEqual([])

    staleDraft.resolve(draft('draft-1', 1))
    staleFiles.resolve({
      draftId: 'draft-1', revision: 1, items: [serverFile('stale-file')],
    })
    await loading

    expect(store.currentDraft).toBeNull()
    expect(store.files).toEqual([])
  })

  it.each((['receiptAttachmentFileIds', 'waybillFileIds'] as const).flatMap(field =>
    [false, true].flatMap(changed => [
      { field, changed, remaining: [] as string[] }, { field, changed, remaining: ['file-2'] },
    ]),
  ))('compares $field after a lost deletion response, changed=$changed remaining=$remaining', async ({ field, changed, remaining }) => {
    const { before, readback: after } = deletedReceiptReadbackFixture(remaining)
    if (field === 'waybillFileIds') {
      for (const state of [before, after]) {
        const { receiptAttachmentFileIds, ...item } = state.items[0]!
        state.items[0] = { ...item, category: 'employee_welfare', welfareType: 'express',
          ...(receiptAttachmentFileIds ? { waybillFileIds: receiptAttachmentFileIds } : {}) }
      }
    }
    if (changed) after.items[0]!.amount = '88.88'
    vi.mocked(createReimbursementDraft).mockResolvedValue({ ...draft(), input: before })
    vi.mocked(deleteReimbursementDraftFile).mockRejectedValueOnce(new Error('response lost'))
    vi.mocked(getReimbursementDraft).mockResolvedValue({ ...draft('draft-1', 2), input: after })
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({ draftId: 'draft-1', revision: 2,
      items: remaining.map((id) => ({ ...serverFile(id), role: 'ATTACHMENT_ONLY' })) })
    const store = useReimbursementDraftStore()
    await store.createDraft(before)
    store.files = ['file-1', ...remaining].map((id) => ({ ...serverFile(id), role: 'ATTACHMENT_ONLY' }))
    await expect(store.removeFile('file-1')).rejects.toThrow('response lost')
    expect(store.currentDraft?.input.items[0]?.[field]).toEqual(remaining.length ? remaining : undefined)
    expect(store.revisionConflict).toBe(changed)
    expect(store.currentDraft?.input.items[0]?.amount).toBe(changed ? '88.88' : '44.89')
    expect(deleteReimbursementDraftFile).toHaveBeenCalledOnce()
  })

  it('reloads a deleting file after any remove failure without replaying DELETE', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const failure = responseError(
      'REIMBURSEMENT_STORAGE_ERROR',
      '文件物理清理失败',
      500,
    )
    vi.mocked(deleteReimbursementDraftFile).mockRejectedValue(failure)
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft('draft-1', 2))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-1',
      revision: 2,
      items: [{ ...serverFile(), status: 'DELETING' }],
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)
    store.files = [serverFile()]

    await expect(store.removeFile('file-1')).rejects.toBe(failure)

    expect(deleteReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    expect(listReimbursementDraftFiles).toHaveBeenCalledOnce()
    expect(store.currentDraft?.revision).toBe(2)
    expect(store.files[0]?.status).toBe('DELETING')
    expect(store.revisionConflict).toBe(false)
    expect(store.mutationError).toContain('文件物理清理失败')
    expect(store.mutationError).toContain('已同步报销内容最新状态')
  })

  it('reloads authoritative state after an upload failure without replaying upload', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    vi.mocked(uploadReimbursementDraftFile).mockRejectedValue(responseError(
      'PROCESS_RESOURCE_LIMIT',
      '票据文件处理超过资源限制',
    ))
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft('draft-1', 2))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-1', revision: 2, items: [serverFile('reserved-file')],
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    await expect(store.uploadFile(new File(['bytes'], '票据.jpg'))).rejects.toBeTruthy()

    expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    expect(listReimbursementDraftFiles).toHaveBeenCalledOnce()
    expect(store.currentDraft?.revision).toBe(2)
    expect(store.files.map((file) => file.id)).toEqual(['reserved-file'])
    expect(store.mutationError).toContain('票据文件处理超过资源限制')
    expect(store.mutationError).toContain('已同步报销内容最新状态')
  })

  it.each([
    { matching: true, staleRevision: false, departmentChanged: false, recovered: true },
    { matching: true, staleRevision: true, departmentChanged: false, recovered: true },
    { matching: false, staleRevision: false, departmentChanged: false, recovered: false },
    { matching: true, staleRevision: false, departmentChanged: true, recovered: false },
    { matching: true, staleRevision: false, departmentChanged: false, recovered: false, renamed: true },
    { matching: true, staleRevision: false, departmentChanged: false, recovered: false, wrongAssociationMode: true },
    { matching: true, staleRevision: false, departmentChanged: false, recovered: true,
      pickedName: '合成"对账".png', persistedName: '合成%22对账%22.png' },
    { matching: true, staleRevision: false, departmentChanged: false, recovered: true,
      pickedName: '合成\r\n对账.png', persistedName: '合成%0D%0A对账.png' },
    { matching: true, staleRevision: false, departmentChanged: false, recovered: false,
      pickedName: '合成"对账".png', persistedName: '合成改名%22对账%22.png' },
  ])('recovers only a matching upload on an unchanged draft %j', async ({
    matching, staleRevision, departmentChanged, recovered, renamed, wrongAssociationMode, pickedName, persistedName,
  }) => {
    const operation = 'a'.repeat(32)
    const file = new File(['bytes'], pickedName ?? '凭证.png')
    const stored = { ...serverFile('stored-proof'), name: persistedName ?? (renamed ? '合成改名.png' : file.name), sizeBytes: file.size,
      role: 'ATTACHMENT_ONLY' as const, attachmentKind: wrongAssociationMode ? 'itinerary' as const : 'payment_proof' as const,
      uploadOperationId: matching ? operation : 'b'.repeat(32) }
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const failure = staleRevision
      ? responseError('REIMBURSEMENT_DRAFT_REVISION_CONFLICT', '报销内容已更新', 409)
      : new Error('response lost')
    vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(failure)
    const readback = draft('draft-1', 2)
    if (departmentChanged) readback.department = { id: 'other-dept', name: '另一部门' }
    vi.mocked(getReimbursementDraft).mockResolvedValue(readback)
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({ draftId: 'draft-1', revision: 2, items: [stored] })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    const result = store.uploadFile(file, 'ATTACHMENT_ONLY', stored.attachmentKind, false, undefined, Boolean(wrongAssociationMode), operation)
    if (recovered) {
      await expect(result).resolves.toEqual({ draftId: 'draft-1', revision: 2, file: stored })
      expect(store.mutationError).toBe('')
    } else await expect(result).rejects.toBe(failure)
    expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
  })

  it.each(['saved', 'other-file-value', 'concurrent-expense'] as const)(
    'reconciles material edits only when the normalized readback matches (%s)', async (outcome) => {
      const store = useReimbursementDraftStore()
      const original = { ...serverFile(), role: 'ATTACHMENT_ONLY' as const, attachmentKind: 'payment_proof' as const }
      store.currentDraft = draft()
      store.files = [original]
      const failure = new Error('response lost')
      vi.mocked(updateReimbursementDraftFile).mockRejectedValueOnce(failure)
      const readback = structuredClone(draft('draft-1', 2))
      if (outcome === 'concurrent-expense') readback.input.items[0]!.description = '另一处编辑的合成费用'
      const saved = { ...original, materialEdits: { kind: 'payment_proof' as const,
        amount: outcome === 'other-file-value' ? '43.00' : '41.50', date: null } }
      vi.mocked(getReimbursementDraft).mockResolvedValueOnce(readback)
      vi.mocked(listReimbursementDraftFiles)
        .mockResolvedValueOnce({ draftId: readback.id, revision: 1, items: [original] })
        .mockResolvedValueOnce({ draftId: readback.id, revision: 2, items: [saved] })
      const promise = store.updateFile(original.id, { materialEdits: { kind: 'payment_proof', amount: '41.5', date: null } })
      if (outcome === 'saved') {
        await expect(promise).resolves.toEqual({ draftId: readback.id, revision: 2, file: saved })
        expect(store.mutationError).toBe('')
      } else await expect(promise).rejects.toBe(failure)
      expect(store.revisionConflict).toBe(outcome === 'concurrent-expense')
      expect(store.files).toEqual([saved])
      expect(updateReimbursementDraftFile).toHaveBeenCalledOnce()
    },
  )

  it('accepts the expected detachment after a lost material purpose response', async () => {
    const store = useReimbursementDraftStore()
    const original = { ...serverFile(), role: 'ATTACHMENT_ONLY' as const, attachmentKind: 'payment_proof' as const }
    const before = structuredClone(draft())
    before.input.items[0]!.paymentProofFileIds = [original.id]
    store.currentDraft = before
    store.files = [original]
    const readback = structuredClone(before)
    readback.revision = 2
    delete readback.input.items[0]!.paymentProofFileIds
    const saved = { ...original, attachmentKind: 'other' as const, materialClassification: {
      status: 'confirmed' as const, kind: 'other' as const, pageCount: 1, reason: null,
    } }
    vi.mocked(updateReimbursementDraftFile).mockRejectedValueOnce(new Error('response lost'))
    vi.mocked(getReimbursementDraft).mockResolvedValueOnce(readback)
    vi.mocked(listReimbursementDraftFiles)
      .mockResolvedValueOnce({ draftId: readback.id, revision: 1, items: [original] })
      .mockResolvedValueOnce({ draftId: readback.id, revision: 2, items: [saved] })
    await expect(store.updateFile(original.id, { attachmentKind: 'other' }))
      .resolves.toEqual({ draftId: readback.id, revision: 2, file: saved })
    expect(store.revisionConflict).toBe(false)
    expect(store.currentDraft?.input.items[0]?.paymentProofFileIds).toBeUndefined()
  })

  it('rejects a stale material edit even when a lost autosave readback advances the revision', async () => {
    const store = useReimbursementDraftStore()
    const before = structuredClone(draft())
    const proof = { ...serverFile(), role: 'ATTACHMENT_ONLY' as const, attachmentKind: 'payment_proof' as const }
    store.currentDraft = before
    store.files = [proof]
    const sent = structuredClone(before.input)
    sent.items[0]!.description = '本页试图保存的费用说明'
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic response lost'))
    vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback lost'))
    await expect(store.saveDraft(sent)).rejects.toThrow('Synthetic response lost')
    const newer = { ...before, revision: 3, input: sent }
    const updated = { ...proof, materialEdits: { kind: 'payment_proof' as const, amount: '43.00' } }
    vi.mocked(getReimbursementDraft).mockResolvedValue(newer)
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({ draftId: newer.id, revision: 3, items: [updated] })
    await expect(store.updateFile(proof.id, { materialEdits: { kind: 'payment_proof', amount: '41.50' } }))
      .rejects.toThrow('材料信息已变化')
    expect(updateReimbursementDraftFile).not.toHaveBeenCalled()
    expect(store.files).toEqual([updated])
  })

  it('reloads authoritative state after an OCR failure without replaying OCR', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    vi.mocked(recognizeReimbursementDraftFile).mockRejectedValue(responseError(
      'OCR_TIMEOUT',
      '票据识别超时，请手工填写',
      504,
    ))
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft('draft-1', 2))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-1', revision: 2, items: [{
        ...serverFile(), ocrStatus: 'FAILED',
      }],
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    await expect(store.recognizeFile('file-1', 2026)).rejects.toBeTruthy()

    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    expect(listReimbursementDraftFiles).toHaveBeenCalledOnce()
    expect(store.currentDraft?.revision).toBe(2)
    expect(store.files[0]?.ocrStatus).toBe('FAILED')
    expect(store.mutationError).toContain('票据识别超时，请手工填写')
    expect(store.mutationError).toContain('已同步报销内容最新状态')
  })

  it('reloads and retries OCR once when its draft revision changed', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    vi.mocked(recognizeReimbursementDraftFile)
      .mockRejectedValueOnce(responseError(
        'REIMBURSEMENT_DRAFT_REVISION_CONFLICT',
        '报销内容版本已更新，请刷新后重试',
        409,
      ))
      .mockResolvedValueOnce({
        draftId: 'draft-1',
        revision: 3,
        file: { ...serverFile(), ocrStatus: 'COMPLETE' },
      })
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft('draft-1', 2))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-1', revision: 2, items: [serverFile()],
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    await expect(store.recognizeFile('file-1', 2026)).resolves.toMatchObject({ revision: 3 })

    expect(recognizeReimbursementDraftFile).toHaveBeenCalledTimes(2)
    expect(vi.mocked(recognizeReimbursementDraftFile).mock.calls.map((call) => call[2].expectedRevision))
      .toEqual([1, 2])
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    expect(listReimbursementDraftFiles).toHaveBeenCalledOnce()
    expect(store.currentDraft?.revision).toBe(3)
    expect(store.files[0]?.ocrStatus).toBe('COMPLETE')
    expect(store.revisionConflict).toBe(false)
    expect(store.mutationError).toBe('')
  })

  it.each(['existing result', 'explicit rejection', 'intervening revision'] as const)(
    'does not adopt an OCR readback after %s', async scenario => {
      const store = useReimbursementDraftStore()
      store.currentDraft = draft()
      const complete: ReimbursementDraftFile = { ...serverFile(), ocrStatus: 'COMPLETE' }
      store.files = [scenario === 'existing result' ? complete : serverFile()]
      const failure = scenario === 'explicit rejection'
        ? responseError('REIMBURSEMENT_FILE_OCR_NOT_ALLOWED', '当前用途不支持重新识别', 409)
        : new Error('识别响应丢失')
      const revision = scenario === 'intervening revision' ? 3 : 2
      vi.mocked(recognizeReimbursementDraftFile).mockRejectedValueOnce(failure)
      vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft('draft-1', revision))
      vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision, items: [complete] })

      await expect(store.recognizeFile(complete.id)).rejects.toBe(failure)

      expect(store.files).toEqual([complete])
      expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
    },
  )

  it('keeps a lost OCR request unconfirmed if a manual itinerary edit revealed an older OCR date', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const ocrResult: ItineraryOcrResult = {
      fileId: 'file-1', kind: 'itinerary', version: 2, status: 'recognized', source: 'pdf_text',
      pageCount: 1, processedPageCount: 1, complete: false, warnings: ['ITINERARY_AMOUNT_NEEDS_REVIEW'], error: null,
      summary: { currency: 'CNY', amount: null, startDate: '2026-11-22', endDate: null, invoiceNumbers: [], orderNumbers: [] },
      trips: [],
    }
    const previous: ReimbursementDraftFile = {
      ...serverFile(), role: 'ATTACHMENT_ONLY', attachmentKind: 'itinerary', ocrStatus: 'COMPLETE', ocrResult,
      materialEdits: { kind: 'itinerary', startDate: '2026-11-25' },
    }
    // On readback the corrected manual start date lets the older OCR end date appear again.
    const edited: ReimbursementDraftFile = {
      ...previous, materialEdits: { kind: 'itinerary', startDate: '2026-11-22' },
      ocrResult: { ...ocrResult, summary: { ...ocrResult.summary, endDate: '2026-11-23' } },
    }
    store.files = [previous]
    const failure = new Error('识别响应丢失')
    vi.mocked(recognizeReimbursementDraftFile).mockRejectedValueOnce(failure)
    vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft('draft-1', 2))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, items: [edited] })

    await expect(store.recognizeFile(edited.id)).rejects.toBe(failure)
    expect(store.files).toEqual([edited])
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
  })

  it.each([false, true])('distinguishes a new classification failure from manual confirmation, confirmed=%s', async confirmed => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const previous: ReimbursementDraftFile = {
      ...serverFile(), role: 'ATTACHMENT_ONLY', ocrStatus: 'FAILED',
      materialClassification: { status: 'needs_confirmation', kind: 'unknown', reason: null, pageCount: 1,
        error: { message: '无法读取材料版面', code: 'OCR_FAILED', requestId: 'synthetic-previous-attempt' } },
    }
    const current: ReimbursementDraftFile = { ...previous, materialClassification: confirmed
      ? { status: 'confirmed', kind: 'other', reason: null, pageCount: 1 }
      : { status: 'needs_confirmation', kind: 'unknown', reason: null, pageCount: 1,
        error: { message: '无法读取材料版面', code: 'OCR_FAILED', requestId: 'synthetic-current-attempt' } } }
    store.files = [previous]
    const failure = new Error('识别响应丢失')
    vi.mocked(recognizeReimbursementDraftFile).mockRejectedValueOnce(failure)
    vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft('draft-1', 2))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, items: [current] })

    const request = store.recognizeFile(current.id)
    if (confirmed) await expect(request).rejects.toBe(failure)
    else await expect(request).resolves.toMatchObject({ file: current })
    expect(store.files).toEqual([current])
  })

  it('stops after one OCR conflict retry and exposes the refreshed state', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const conflict = responseError(
      'REIMBURSEMENT_DRAFT_REVISION_CONFLICT',
      '报销内容版本已更新，请刷新后重试',
      409,
    )
    vi.mocked(recognizeReimbursementDraftFile).mockRejectedValue(conflict)
    vi.mocked(getReimbursementDraft)
      .mockResolvedValueOnce(draft('draft-1', 2))
      .mockResolvedValueOnce(draft('draft-1', 3))
    vi.mocked(listReimbursementDraftFiles)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, items: [serverFile()] })
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, items: [serverFile()] })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    await expect(store.recognizeFile('file-1', 2026)).rejects.toBe(conflict)

    expect(recognizeReimbursementDraftFile).toHaveBeenCalledTimes(2)
    expect(getReimbursementDraft).toHaveBeenCalledTimes(2)
    expect(listReimbursementDraftFiles).toHaveBeenCalledTimes(2)
    expect(store.currentDraft?.revision).toBe(3)
    expect(store.revisionConflict).toBe(true)
    expect(store.mutationError).toContain('操作期间已更新')
    expect(store.mutationError).not.toContain('其他页面')
  })

  it('reset aborts in-flight upload and ignores a late successful response', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const upload = deferred<{
      draftId: string
      revision: number
      file: ReimbursementDraftFile
    }>()
    let uploadSignal: AbortSignal | undefined
    vi.mocked(uploadReimbursementDraftFile).mockImplementation(
      (_draftId, _revision, _file, options) => {
        uploadSignal = options!.signal
        return upload.promise
      },
    )
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    const pending = store.uploadFile(new File(['bytes'], '票据.jpg'))
    store.reset()
    upload.resolve({ draftId: 'draft-1', revision: 2, file: serverFile() })
    await pending

    expect(uploadSignal?.aborted).toBe(true)
    expect(store.currentDraft).toBeNull()
    expect(store.files).toEqual([])
    expect(store.pendingMutations).toBe(0)
  })

  it('does not let an upload from before reset clear a newer upload state', async () => {
    vi.mocked(createReimbursementDraft)
      .mockResolvedValueOnce(draft('draft-a'))
      .mockResolvedValueOnce(draft('draft-b'))
    const firstUpload = deferred<{
      draftId: string
      revision: number
      file: ReimbursementDraftFile
    }>()
    const secondUpload = deferred<{
      draftId: string
      revision: number
      file: ReimbursementDraftFile
    }>()
    vi.mocked(uploadReimbursementDraftFile)
      .mockReturnValueOnce(firstUpload.promise)
      .mockReturnValueOnce(secondUpload.promise)
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    const stale = store.uploadFile(new File(['old'], 'old.jpg'))
    store.reset()
    await store.createDraft(input)
    const current = store.uploadFile(new File(['new'], 'new.jpg'))
    firstUpload.resolve({ draftId: 'draft-a', revision: 2, file: serverFile('old') })
    await stale

    expect(store.uploading).toBe(true)
    secondUpload.resolve({ draftId: 'draft-b', revision: 2, file: serverFile('new') })
    await current
    expect(store.uploading).toBe(false)
    expect(store.currentDraft?.id).toBe('draft-b')
    expect(store.files.map((file) => file.id)).toEqual(['new'])
  })

  it('discards a late Excel preview after reset instead of downloading it', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const preview = deferred<{ blob: Blob; filename: string }>()
    vi.mocked(getReimbursementDraftExcelPreview).mockReturnValue(preview.promise)
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    const pending = store.downloadExcelPreview()
    store.reset()
    preview.resolve({ blob: new Blob(['xlsx']), filename: 'preview.xlsx' })
    await pending

    expect(downloadBlob).not.toHaveBeenCalled()
    expect(store.downloadingPreview).toBe(false)
  })

  it('keeps the newer native preview busy when a superseded download completes and honors cancellation', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const download = deferred<Awaited<ReturnType<typeof getReimbursementDraftExcelPreview>>>()
    const ticket = deferred<Awaited<ReturnType<typeof requestReimbursementDraftExcelPreviewTicket>>>()
    vi.mocked(getReimbursementDraftExcelPreview).mockReturnValueOnce(download.promise)
    vi.mocked(requestReimbursementDraftExcelPreviewTicket).mockReturnValueOnce(ticket.promise)
    const cancel = new AbortController()
    const first = store.downloadExcelPreview()
    const second = store.openExcelPreviewInDingTalk(false, cancel.signal)
    expect(vi.mocked(getReimbursementDraftExcelPreview).mock.calls[0]![2]?.signal?.aborted).toBe(true)
    download.resolve({ blob: new Blob(), filename: 'superseded.xlsx' })
    await first
    expect(downloadBlob).not.toHaveBeenCalled()
    expect(store.downloadingPreview).toBe(true)
    cancel.abort()
    ticket.resolve({ downloadUrl: '/synthetic.xlsx', downloadToken: 'cancelled-ticket', fileType: 'xlsx' })
    await expect(second).rejects.toMatchObject({ name: 'AbortError' })
    expect(downloadAndOpenDingTalkDocument).not.toHaveBeenCalled()
    expect(getNativeExcelPreviewFailure).not.toHaveBeenCalled()
    expect(store.downloadingPreview).toBe(false)
    expect(store.mutationError).toBe('')
  })

  it('ignores a late native failure report after opening an attachment preview', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const checking = deferred<void>()
    const report = deferred<ReportedApiError>()
    const attachment = deferred<Blob>()
    vi.mocked(requestReimbursementDraftExcelPreviewTicket).mockResolvedValueOnce({
      downloadUrl: '/synthetic.xlsx', downloadToken: 'synthetic-ticket', fileType: 'xlsx',
    })
    vi.mocked(downloadAndOpenDingTalkDocument).mockRejectedValueOnce(new Error('下载失败'))
    vi.mocked(getNativeExcelPreviewFailure).mockImplementationOnce(() => {
      checking.resolve()
      return report.promise
    })
    vi.mocked(getReimbursementAttachmentPreview).mockReturnValueOnce(attachment.promise)
    const native = store.openExcelPreviewInDingTalk()
    await checking.promise
    const current = store.readAttachmentPreview('bundle', new AbortController().signal)
    report.resolve(new ReportedApiError('REIMBURSEMENT_DRAFT_REVISION_CONFLICT', '旧预览冲突', 'old-preview'))
    await expect(native).rejects.toMatchObject({ name: 'AbortError' })
    expect(store.downloadingPreview).toBe(true)
    expect(getReimbursementDraft).not.toHaveBeenCalled()
    expect(store.mutationError).toBe('')
    const pdf = new Blob()
    attachment.resolve(pdf)
    await expect(current).resolves.toBe(pdf)
    expect(store.downloadingPreview).toBe(false)
  })

  it.each(['recover', 'fail-again', 'cancel', 'excel', 'invalid-source'] as const)(
    'handles an unavailable bundle preview with a bounded retry (%s)', async scenario => {
      const store = useReimbursementDraftStore()
      store.currentDraft = draft('draft-1', 4)
      const controller = new AbortController()
      const kind = scenario === 'excel' ? 'excel' : 'bundle'
      const code = scenario === 'invalid-source' ? 'REIMBURSEMENT_BUNDLE_SOURCE_INVALID' : 'DOCUMENT_PREVIEW_UNAVAILABLE'
      const error = new ReportedApiError(code, '暂时无法预览', 'synthetic-preview-unavailable')
      const preview = vi.mocked(getReimbursementAttachmentPreview).mockReset().mockImplementationOnce(async () => {
        if (scenario === 'cancel') controller.abort()
        throw error
      })
      const pdf = new Blob(['%PDF-1.7'], { type: 'application/pdf' })
      if (scenario === 'recover') preview.mockResolvedValueOnce(pdf)
      if (scenario === 'fail-again') preview.mockRejectedValueOnce(error)

      const result = store.readAttachmentPreview(kind, controller.signal)
      if (scenario === 'recover') await expect(result).resolves.toBe(pdf)
      else if (scenario === 'cancel') await expect(result).rejects.toMatchObject({ name: 'AbortError' })
      else await expect(result).rejects.toBe(error)

      const retried = scenario === 'recover' || scenario === 'fail-again'
      expect(preview).toHaveBeenCalledTimes(retried ? 2 : 1)
      if (retried) expect(preview.mock.calls[1]).toEqual(preview.mock.calls[0])
      expect(preview.mock.calls[0]?.slice(0, 3)).toEqual(['draft-1', 4, kind])
      expect(store.downloadingPreview).toBe(false)
    },
  )

  it.each(['attachment', 'native'])('handles cancellation triggered by adopting a newer revision during %s preview', async mode => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const dialog = new AbortController()
    const stop = watch(() => store.currentDraft?.revision, () => dialog.abort(), { flush: 'sync' })
    const conflict = new ReportedApiError('REIMBURSEMENT_DRAFT_REVISION_CONFLICT', '报销已更新', 'preview-conflict')
    vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft('draft-1', 2))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, items: [] })
    try {
      if (mode === 'attachment') {
        vi.mocked(getReimbursementAttachmentPreview).mockRejectedValueOnce(conflict)
        await expect(store.readAttachmentPreview('excel', dialog.signal)).rejects.toBe(conflict)
      } else {
        vi.mocked(requestReimbursementDraftExcelPreviewTicket).mockRejectedValueOnce(conflict)
        await expect(store.openExcelPreviewInDingTalk(false, dialog.signal)).rejects.toBe(conflict)
      }
      expect(dialog.signal.aborted).toBe(true)
      expect(store.currentDraft?.revision).toBe(2)
      expect(store.downloadingPreview).toBe(false)
      expect(store.revisionConflict).toBe(mode === 'attachment')
      if (mode === 'attachment') expect(store.mutationError).toContain('请求编号 preview-conflict')
      else expect(store.mutationError).toBe('')
    } finally { stop() }
  })

  it('opens a mobile Excel ticket with DingTalk native APIs and no browser navigation', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    vi.mocked(requestReimbursementDraftExcelPreviewTicket).mockResolvedValue({
      downloadUrl: '/api/reimbursements/drafts/draft-1/excel-preview/native',
      downloadToken: 'signed-ticket',
      fileType: 'xlsx',
    })
    vi.mocked(downloadAndOpenDingTalkDocument).mockResolvedValue(undefined)
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    await store.openExcelPreviewInDingTalk()

    expect(requestReimbursementDraftExcelPreviewTicket).toHaveBeenCalledWith(
      'draft-1',
      1,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
    expect(downloadAndOpenDingTalkDocument).toHaveBeenCalledWith({
      url: 'http://localhost/api/reimbursements/drafts/draft-1/excel-preview/native',
      headers: { 'X-Reimbursement-Download-Token': 'signed-ticket' },
      fileType: 'xlsx',
      signal: expect.any(AbortSignal),
      isCurrent: expect.any(Function),
    })
  })

  it.each([false, true])('reports a conflicted preview reference without replaying it, mobile=%s', async (mobile) => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    const error = {
      isAxiosError: true,
      response: {
        status: 409,
        data: {
          requestId: 'synthetic-preview-conflict',
          error: {
            code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT',
            message: '草稿已更新',
          },
        },
      },
    }
    if (mobile) {
      vi.mocked(requestReimbursementDraftExcelPreviewTicket).mockResolvedValueOnce({
        downloadUrl: '/synthetic.xlsx', downloadToken: 'synthetic-ticket', fileType: 'xlsx',
      })
      vi.mocked(downloadAndOpenDingTalkDocument).mockRejectedValueOnce(new Error('下载失败'))
      vi.mocked(getNativeExcelPreviewFailure).mockResolvedValueOnce(new ReportedApiError(
        error.response.data.error.code, error.response.data.error.message, error.response.data.requestId,
      ))
    } else {
      vi.mocked(getReimbursementDraftExcelPreview).mockRejectedValueOnce(error)
    }
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft('draft-1', 2))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-1', revision: 2, items: [serverFile()],
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    await expect(mobile ? store.openExcelPreviewInDingTalk() : store.downloadExcelPreview()).rejects.toBeTruthy()

    expect(getReimbursementDraftExcelPreview).toHaveBeenCalledTimes(mobile ? 0 : 1)
    expect(downloadAndOpenDingTalkDocument).toHaveBeenCalledTimes(mobile ? 1 : 0)
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    expect(listReimbursementDraftFiles).toHaveBeenCalledOnce()
    expect(downloadBlob).not.toHaveBeenCalled()
    expect(store.currentDraft?.revision).toBe(2)
    expect(store.revisionConflict).toBe(true)
    expect(store.mutationError).toContain('请求编号 synthetic-preview-conflict')
  })

  it.each(['desktop', 'mobile-ticket', 'mobile-download'] as const)(
    'refreshes budget options after a general expense preview fails at %s', async (mode) => {
      const store = useReimbursementDraftStore()
      store.reimbursementKind = 'general'
      store.currentDraft = { ...draft(), kind: 'general' }
      const options = {
        templateConfigVersion: 12, reimbursementProcessCode: 'PROC-REIMBURSEMENT',
        companyOptions: [], travelProfiles: [],
        budgetCodeOptions: [{ value: 'DEMO-NEW', label: '新预算', key: null }],
      }
      store.reimbursementOptions = {
        ...options, budgetCodeOptions: [{ value: input.budgetCodeValue, label: '原预算', key: null }],
      }
      vi.mocked(getOaReimbursementOptions).mockResolvedValue(options)
      const error = responseError('REIMBURSEMENT_BUDGET_OPTION_INVALID', '请选择有效的预算代码')
      if (mode === 'desktop') {
        vi.mocked(getReimbursementDraftExcelPreview).mockRejectedValueOnce(error)
        await expect(store.downloadExcelPreview()).rejects.toBe(error)
      } else if (mode === 'mobile-ticket') {
        vi.mocked(requestReimbursementDraftExcelPreviewTicket).mockRejectedValueOnce(error)
        await expect(store.openExcelPreviewInDingTalk()).rejects.toBe(error)
      } else {
        vi.mocked(requestReimbursementDraftExcelPreviewTicket).mockResolvedValueOnce({
          downloadUrl: '/synthetic.xlsx', downloadToken: 'synthetic', fileType: 'xlsx',
        })
        const nativeError = new Error('文件下载失败')
        vi.mocked(downloadAndOpenDingTalkDocument).mockRejectedValueOnce(nativeError)
        vi.mocked(getNativeExcelPreviewFailure).mockResolvedValueOnce(null)
        await expect(store.openExcelPreviewInDingTalk()).rejects.toBe(nativeError)
      }
      expect(getOaReimbursementOptions).toHaveBeenCalledOnce()
      expect(getOaReimbursementOptions).toHaveBeenCalledWith({
        kind: 'general', storedOnly: true, signal: expect.any(AbortSignal),
      })
      expect(store.reimbursementOptions?.budgetCodeOptions).toEqual(options.budgetCodeOptions)
      expect(store.currentDraft?.input.budgetCodeValue).toBe(input.budgetCodeValue)
    },
  )

  it.each([
    { status: 'DRAFT', code: 'DINGTALK_RATE_LIMITED' },
    { status: 'LOCKED', code: 'REIMBURSEMENT_BUDGET_OPTION_INVALID' },
  ] as const)('leaves saved options alone on a $status preview error ($code)', async ({ status, code }) => {
    const store = useReimbursementDraftStore()
    store.reimbursementKind = 'general'
    store.currentDraft = { ...draft(), kind: 'general', status }
    const error = responseError(code, '预览暂不可用')
    vi.mocked(getReimbursementDraftExcelPreview).mockRejectedValueOnce(error)

    await expect(store.downloadExcelPreview()).rejects.toBe(error)

    expect(getOaReimbursementOptions).not.toHaveBeenCalled()
    expect(store.currentDraft?.status).toBe(status)
    expect(store.mutationError).toContain('预览暂不可用')
  })

  it.each(['desktop', 'mobile'] as const)('syncs a renamed general budget after successful %s Excel preview', async (mode) => {
    const store = useReimbursementDraftStore()
    store.reimbursementKind = 'general'
    store.currentDraft = { ...draft(), kind: 'general' }
    const budget = { value: input.budgetCodeValue, label: '更新后的预算完整名称', key: null }
    const options = {
      templateConfigVersion: 12, reimbursementProcessCode: 'PROC-REIMBURSEMENT',
      companyOptions: [], travelProfiles: [], budgetCodeOptions: [budget],
    }
    store.reimbursementOptions = { ...options, budgetCodeOptions: [{ ...budget, label: '原预算名称' }] }
    vi.mocked(getOaReimbursementOptions).mockResolvedValueOnce(options)
    if (mode === 'desktop') {
      vi.mocked(getReimbursementDraftExcelPreview).mockResolvedValueOnce({ blob: new Blob(), filename: '更新后的预算完整名称.xlsx' })
      await store.downloadExcelPreview()
      expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), '更新后的预算完整名称.xlsx')
    } else {
      vi.mocked(requestReimbursementDraftExcelPreviewTicket).mockResolvedValueOnce({
        downloadUrl: '/synthetic.xlsx', downloadToken: 'synthetic', fileType: 'xlsx',
      })
      vi.mocked(downloadAndOpenDingTalkDocument).mockResolvedValueOnce()
      await store.openExcelPreviewInDingTalk()
      expect(downloadAndOpenDingTalkDocument).toHaveBeenCalledOnce()
    }
    expect(getOaReimbursementOptions).toHaveBeenCalledOnce()
    expect(getOaReimbursementOptions).toHaveBeenCalledWith({
      kind: 'general', storedOnly: true, signal: expect.any(AbortSignal),
    })
    expect(store.reimbursementOptions?.budgetCodeOptions).toEqual([budget])
    expect(store.currentDraft?.input.budgetCodeValue).toBe(budget.value)
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
  })

  it.each([
    ['DINGTALK_API_QUOTA_EXCEEDED', '钉钉企业 API 调用额度已达上限，请联系管理员'],
    ['INTERNAL_ERROR', '服务暂时不可用'],
  ])('shows native download %s and its reference without repeating a Schema read', async (code, message) => {
    const store = useReimbursementDraftStore()
    store.reimbursementKind = 'general'
    store.currentDraft = { ...draft(), kind: 'general' }
    const ticket = { downloadUrl: '/synthetic.xlsx', downloadToken: 'synthetic-ticket', fileType: 'xlsx' as const }
    vi.mocked(requestReimbursementDraftExcelPreviewTicket).mockResolvedValueOnce(ticket)
    vi.mocked(downloadAndOpenDingTalkDocument).mockRejectedValueOnce(new Error('下载失败'))
    const error = new ReportedApiError(code, message, 'synthetic-native-ref')
    vi.mocked(getNativeExcelPreviewFailure).mockResolvedValueOnce(error)

    await expect(store.openExcelPreviewInDingTalk()).rejects.toBe(error)

    expect(getNativeExcelPreviewFailure).toHaveBeenCalledExactlyOnceWith(
      'draft-1', ticket.downloadToken, expect.any(AbortSignal),
    )
    expect(store.mutationError).toBe(`${error.message}（请求编号 synthetic-native-ref）`)
    expect(downloadAndOpenDingTalkDocument).toHaveBeenCalledOnce()
    expect(getOaReimbursementOptions).not.toHaveBeenCalled()
  })

  it('sends each operation with the latest adopted revision', async () => {
    vi.mocked(createReimbursementDraft).mockResolvedValue(draft())
    vi.mocked(replaceReimbursementRelatedApprovals).mockResolvedValue(draft('draft-1', 2))
    vi.mocked(markReimbursementDraftReviewReady).mockResolvedValue({
      ...draft('draft-1', 3), status: 'REVIEW_READY',
    })
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 4, file: serverFile(),
    })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 5, file: {
        ...serverFile(), ocrStatus: 'COMPLETE',
      },
    })
    vi.mocked(deleteReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 6, deletedFileId: 'file-1',
    })
    const store = useReimbursementDraftStore()
    await store.createDraft(input)

    await store.saveRelatedApprovals([])
    await store.markReviewReady()
    store.files = [serverFile()]
    await store.updateFile('file-1', { role: 'ATTACHMENT_ONLY' })
    await store.recognizeFile('file-1', 2026)
    await store.removeFile('file-1')

    expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledWith(
      'draft-1', 1, [], expect.anything(),
    )
    expect(markReimbursementDraftReviewReady).toHaveBeenCalledWith(
      'draft-1', 2, expect.anything(),
    )
    expect(updateReimbursementDraftFile).toHaveBeenCalledWith(
      'draft-1',
      'file-1',
      { expectedRevision: 3, role: 'ATTACHMENT_ONLY' },
      expect.anything(),
    )
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledWith(
      'draft-1',
      'file-1',
      { expectedRevision: 4, tripYear: 2026 },
      expect.anything(),
    )
    expect(deleteReimbursementDraftFile).toHaveBeenCalledWith(
      'draft-1', 'file-1', 5, expect.anything(),
    )
    expect(store.currentDraft?.revision).toBe(6)
    expect(store.files).toEqual([])
  })

  it('overlaps one batch upload with one initial OCR and merges an older different-file result without lowering revision', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const pipeline = store.beginFilePipeline()
    const uploadB = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
    const ocrA = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: serverFile('a') })
      .mockReturnValueOnce(uploadB.promise)
    vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(ocrA.promise)
    await store.uploadFile(new File(['a'], 'a.jpg'), 'ATTACHMENT_ONLY', 'other', true, pipeline)
    const recognizing = store.recognizeFile('a', 2026, pipeline)
    const uploading = store.uploadFile(new File(['b'], 'b.jpg'), 'ATTACHMENT_ONLY', 'other', true, pipeline)
    expect(store.pendingMutations).toBe(2)
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledWith('draft-1', 'a', {
      expectedRevision: 2, tripYear: 2026, allowUploadOverlap: true,
    }, expect.any(Object))
    await expect(store.recognizeFile('a', 2026, pipeline)).rejects.toThrow('逐份识别')
    await expect(store.uploadFile(new File(['c'], 'c.jpg'), 'ATTACHMENT_ONLY', 'other', true, pipeline)).rejects.toThrow('正在上传')
    await expect(store.saveDraft(input)).rejects.toThrow('本批文件')
    await expect(store.removeFile('a')).rejects.toThrow('本批文件')
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    uploadB.resolve({ draftId: 'draft-1', revision: 3, file: serverFile('b') })
    await uploading
    ocrA.resolve({ draftId: 'draft-1', revision: 2, file: { ...serverFile('a'), ocrStatus: 'COMPLETE' } })
    await recognizing
    expect(store.currentDraft!.revision).toBe(3)
    expect(store.files.find((file) => file.id === 'a')!.ocrStatus).toBe('COMPLETE')
    expect(store.files.map((file) => file.id)).toEqual(['a', 'b'])
    expect(store.busy).toBe(true)
    await expect(store.recognizeFile('a', 2026, pipeline)).rejects.toThrow('新文件')
    await expect(store.finishFilePipeline(pipeline)).resolves.toBe(true)
    expect(store.busy).toBe(false)
  })

  it.each(['unavailable', 'changed-purpose', 'unchanged'] as const)(
    'does not trust a newer revision from initial OCR without matching the batch readback (%s)', async outcome => {
      const store = useReimbursementDraftStore()
      store.currentDraft = draft()
      const batch = store.beginFilePipeline()
      const file = { ...serverFile('a'), ocrStatus: 'COMPLETE' as const }
      vi.mocked(uploadReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: serverFile('a') })
      vi.mocked(recognizeReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, file })
      await store.uploadFile(new File(['a'], 'a.jpg'), 'ATTACHMENT_ONLY', 'other', true, batch)
      await store.recognizeFile('a', undefined, batch)
      expect(store.currentDraft.revision).toBe(2)
      vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft('draft-1', 3))
      if (outcome === 'unavailable') vi.mocked(listReimbursementDraftFiles).mockRejectedValueOnce(new Error('清单暂不可用'))
      else vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({
        draftId: 'draft-1', revision: 3,
        items: [outcome === 'changed-purpose' ? { ...file, role: 'ATTACHMENT_ONLY' } : file],
      })
      expect(await store.finishFilePipeline(batch)).toBe(outcome === 'unchanged')
      expect(store.revisionConflict).toBe(outcome !== 'unchanged')
      expect(store.currentDraft.revision).toBe(outcome === 'unchanged' ? 3 : 2)
      expect(store.busy).toBe(false)
    },
  )

  it('keeps a failed batch retryable when only in-flight progress changes at the same revision', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const batch = store.beginFilePipeline()
    const file = new File(['a'], 'a.jpg')
    const pending = [{ id: 'writing', name: 'b.jpg', status: 'WRITING' as const }]
    vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('上传超时'))
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft())
    vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({
      draftId: 'draft-1', revision: 1, items: [], pendingUploads: pending,
    })
    await expect(store.uploadFile(file, 'ATTACHMENT_ONLY', 'other', true, batch)).rejects.toThrow('上传超时')
    expect(await store.finishFilePipeline(batch)).toBe(true)
    expect(store.revisionConflict).toBe(false)
    expect(store.pendingUploads).toEqual(pending)
  })

  it('keeps a failed upload revision local to its batch until both lanes settle and files are verified', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const pipeline = store.beginFilePipeline()
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: serverFile('a') })
      .mockRejectedValueOnce(new Error('上传中断'))
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 4, file: serverFile('c') })
    const ocrA = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(ocrA.promise)
    vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft('draft-1', 3)).mockResolvedValueOnce(draft('draft-1', 4))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 4,
      items: [{ ...serverFile('a'), ocrStatus: 'FAILED' }, serverFile('c')] })
    await store.uploadFile(new File(['a'], 'a.jpg'), 'ATTACHMENT_ONLY', 'other', true, pipeline)
    const recognizing = store.recognizeFile('a', undefined, pipeline).catch(() => undefined)
    await expect(store.uploadFile(new File(['b'], 'b.jpg'), 'ATTACHMENT_ONLY', 'other', true, pipeline)).rejects.toThrow('上传中断')
    expect(store.currentDraft!.revision).toBe(2)
    expect(listReimbursementDraftFiles).not.toHaveBeenCalled()
    await store.uploadFile(new File(['c'], 'c.jpg'), 'ATTACHMENT_ONLY', 'other', true, pipeline)
    expect(vi.mocked(uploadReimbursementDraftFile).mock.calls[2]![1]).toBe(3)
    expect(store.currentDraft!.revision).toBe(2)
    ocrA.reject(new Error('识别失败'))
    await recognizing
    expect(listReimbursementDraftFiles).not.toHaveBeenCalled()
    await expect(store.finishFilePipeline(pipeline)).resolves.toBe(true)
    expect(store.currentDraft!.revision).toBe(4)
    expect(listReimbursementDraftFiles).toHaveBeenCalledOnce()
    expect(store.files.find((file) => file.id === 'a')!.ocrStatus).toBe('FAILED')
    expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(3)
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
  })

  it('aborts both batch lanes on cancellation and ignores late results even after returning to the same draft', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const pipeline = store.beginFilePipeline()
    const uploadB = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
    const ocrA = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: serverFile('a') })
      .mockReturnValueOnce(uploadB.promise)
    vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(ocrA.promise)
    await store.uploadFile(new File(['a'], 'a.jpg'), 'ATTACHMENT_ONLY', 'other', true, pipeline)
    const recognizing = store.recognizeFile('a', undefined, pipeline)
    const uploading = store.uploadFile(new File(['b'], 'b.jpg'), 'ATTACHMENT_ONLY', 'other', true, pipeline)
    store.cancelFilePipeline(pipeline)
    expect(vi.mocked(uploadReimbursementDraftFile).mock.calls[1]![3]!.signal!.aborted).toBe(true)
    expect(vi.mocked(recognizeReimbursementDraftFile).mock.calls[0]![3]!.signal!.aborted).toBe(true)
    store.currentDraft = draft('draft-1', 7)
    store.files = [serverFile('new-session')]
    uploadB.resolve({ draftId: 'draft-1', revision: 8, file: serverFile('b') })
    ocrA.resolve({ draftId: 'draft-1', revision: 8, file: { ...serverFile('a'), ocrStatus: 'COMPLETE' } })
    await Promise.all([recognizing, uploading])
    expect(store.currentDraft!.revision).toBe(7)
    expect(store.files.map((file) => file.id)).toEqual(['new-session'])
    expect(store.pendingMutations).toBe(0)
    await expect(store.finishFilePipeline(pipeline)).resolves.toBe(false)
  })

  it('stops the batch instead of using a revision refresh to accept changed form input', async () => {
    const store = useReimbursementDraftStore()
    store.currentDraft = draft()
    const pipeline = store.beginFilePipeline()
    vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('网络中断'))
    vi.mocked(getReimbursementDraft).mockResolvedValueOnce({ ...draft('draft-1', 2), input: { ...input, companyValue: '另一公司' } })
    await expect(store.uploadFile(new File(['a'], 'a.jpg'), 'ATTACHMENT_ONLY', 'other', true, pipeline)).rejects.toThrow('网络中断')
    expect(store.isFilePipelineActive(pipeline)).toBe(false)
    expect(store.currentDraft!.input.companyValue).toBe('北京')
    expect(store.mutationError).toContain('报销内容已发生变化')
    await expect(store.uploadFile(new File(['b'], 'b.jpg'), 'ATTACHMENT_ONLY', 'other', true, pipeline)).rejects.toThrow('已取消')
    expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
  })
})
