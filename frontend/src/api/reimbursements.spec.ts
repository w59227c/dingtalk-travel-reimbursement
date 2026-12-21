import { beforeEach, describe, expect, it, vi } from 'vitest'

import { apiErrorCode } from '@/api/errors'
import { http } from '@/api/http'
import {
  createReimbursementDraft,
  deleteReimbursementDraft,
  deleteReimbursementDraftFile,
  getOaReimbursementSubmission,
  getOaReimbursementSubmissionForDraft,
  getReimbursementDraft,
  getReimbursementFileContent,
  getReimbursementPdfPreviewPage,
  getReimbursementDraftExcelPreview,
  getReimbursementAttachmentPreview,
  replaceGeneralApprovals,
  getOaReimbursementOptions,
  listOaTravelApprovals,
  getGeneralApprovalTemplates,
  getSavedGeneralApprovals,
  listGeneralApprovals,
  listReimbursementDraftFiles,
  listWorkspaceReimbursements,
  markReimbursementDraftReviewReady,
  openReimbursementWorkspace,
  recognizeReimbursementDraftFile,
  requestReimbursementDraftExcelPreviewTicket,
  replaceReimbursementRelatedApprovals,
  submitOaReimbursement,
  updateReimbursementDraft,
  updateReimbursementDraftFile,
  uploadReimbursementDraftFile,
} from '@/api/reimbursements'
import type { ReimbursementDraftInput } from '@/types/reimbursements'

vi.mock('@/api/http', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/api/http')>(),
  http: {
    delete: vi.fn(),
    get: vi.fn(),
    patch: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
  },
}))

const input: ReimbursementDraftInput = {
  ocrDispositionVersion: 1,
  companyValue: '北京',
  budgetCodeValue: 'DEMO-001',
  project: { mode: 'manual', text: '示例项目' },
  trip: null,
  dismissedOcrFileIds: [],
  items: [{
    category: 'other',
    date: '2026-09-01',
    displayDate: '2026-09-01',
    description: '打车费',
    amount: '44.89',
    receiptCount: 1,
  }],
}

describe('persistent reimbursement API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('separates explicit approval refresh from passive option reuse', async () => {
    vi.mocked(http.get).mockResolvedValue({ data: { data: {} } })
    const signal = new AbortController().signal
    await getGeneralApprovalTemplates(signal, true)
    expect(http.get).toHaveBeenLastCalledWith('/oa/general-approvals', {
      params: { from: undefined, to: undefined, q: undefined, cursor: undefined,
        processCode: undefined, refresh: true }, timeout: 120_000, signal,
    })
    await listGeneralApprovals({ processCode: 'synthetic-category', cursor: 'synthetic-cursor' }, signal)
    expect(http.get).toHaveBeenLastCalledWith('/oa/general-approvals', {
      params: { from: undefined, to: undefined, q: undefined, cursor: 'synthetic-cursor',
        processCode: 'synthetic-category' }, timeout: 120_000, signal,
    })
    await getOaReimbursementOptions({ kind: 'general', reuseRecent: true, signal })
    expect(http.get).toHaveBeenLastCalledWith('/oa/reimbursements/options', {
      params: { kind: 'general', reuseRecent: true }, signal,
    })
    await getOaReimbursementOptions({ kind: 'general', background: true, signal })
    expect(http.get).toHaveBeenLastCalledWith('/oa/reimbursements/options', {
      params: { kind: 'general', background: true }, signal,
    })
    await getOaReimbursementOptions({ kind: 'general', storedOnly: true, signal })
    expect(http.get).toHaveBeenLastCalledWith('/oa/reimbursements/options', {
      params: { kind: 'general', storedOnly: true }, signal,
    })
  })

  it('requests a short-lived native Excel download ticket', async () => {
    const ticket = {
      downloadUrl: '/api/reimbursements/drafts/draft%2F%E4%B8%80/excel-preview/native',
      downloadToken: 'signed-ticket',
      fileType: 'xlsx' as const,
    }
    vi.mocked(http.post).mockResolvedValue({ data: { data: ticket } })

    await expect(requestReimbursementDraftExcelPreviewTicket('draft/一', 9)).resolves.toBe(ticket)
    expect(http.post).toHaveBeenCalledWith(
      '/reimbursements/drafts/draft%2F%E4%B8%80/excel-preview-ticket',
      { expectedRevision: 9 },
      { signal: undefined, timeout: 60_000 },
    )
  })

  it('allows time for general approval checks on save and Excel generation only', async () => {
    const signal = new AbortController().signal
    vi.mocked(http.put).mockResolvedValueOnce({ data: { data: {} } })
    await replaceGeneralApprovals('draft', 1, ['first'], signal)
    expect(http.put).toHaveBeenCalledWith('/reimbursements/drafts/draft/general-approvals',
      { expectedRevision: 1, instanceIds: ['first'] }, { signal, timeout: 210_000 })
    const pdf = { data: new Blob([], { type: 'application/pdf' }), headers: {} }
    vi.mocked(http.post).mockResolvedValueOnce(pdf).mockResolvedValueOnce(pdf).mockResolvedValueOnce(pdf)
    await getReimbursementDraftExcelPreview('draft', 2, { signal, hasGeneralApprovals: true })
    await getReimbursementAttachmentPreview('draft', 2, 'excel', signal, true)
    await getReimbursementAttachmentPreview('draft', 2, 'bundle', signal, true)
    expect(vi.mocked(http.post).mock.calls.map(call => call[2]?.timeout)).toEqual([255_000, 255_000, 60_000])
  })

  it('preserves saved approval diagnostics and still accepts responses containing summaries alone', async () => {
    const failures = [{ processInstanceId: 'synthetic-approval', code: 'DINGTALK_PERMISSION_MISSING',
      message: '钉钉应用权限不足，请联系管理员' }]
    vi.mocked(http.get)
      .mockResolvedValueOnce({ data: { data: [], failures, requestId: 'synthetic-original' } })
      .mockResolvedValueOnce({ data: { data: [] } })
    const signal = new AbortController().signal
    await expect(getSavedGeneralApprovals('draft/一', ['first', 'second'], signal)).resolves.toEqual({
      items: [], failures, requestId: 'synthetic-original',
    })
    expect(http.get).toHaveBeenCalledWith('/reimbursements/drafts/draft%2F%E4%B8%80/general-approvals', {
      params: new URLSearchParams('instanceId=first&instanceId=second'), timeout: 60_000, signal,
    })
    await expect(getSavedGeneralApprovals('draft/一', ['second'], signal)).resolves.toEqual({
      items: [], failures: [], requestId: undefined,
    })
  })

  it('fetches an original attachment as a blob through the authenticated API client', async () => {
    const blob = new Blob(['pdf'], { type: 'application/pdf' })
    const signal = new AbortController().signal
    vi.mocked(http.get).mockResolvedValue({ data: blob })
    await expect(getReimbursementFileContent('draft/1', 'file 2', { signal })).resolves.toBe(blob)
    expect(http.get).toHaveBeenCalledWith('/reimbursements/drafts/draft%2F1/files/file%202/content', {
      responseType: 'blob', signal, timeout: 60_000,
    })
  })

  it('fetches a rendered PDF page and validates its pagination headers', async () => {
    const blob = new Blob(['png'], { type: 'image/png' })
    const signal = new AbortController().signal
    vi.mocked(http.get).mockResolvedValue({
      data: blob,
      headers: { 'x-pdf-page-count': '3', 'x-pdf-page-number': '2' },
    })

    await expect(getReimbursementPdfPreviewPage(
      'draft/1', 'file 2', 2, { signal },
    )).resolves.toEqual({ blob, pageNumber: 2, pageCount: 3 })
    expect(http.get).toHaveBeenCalledWith(
      '/reimbursements/drafts/draft%2F1/files/file%202/preview/pages/2',
      { responseType: 'blob', signal, timeout: 60_000 },
    )
  })

  it('loads strongly typed OA options and travel approvals with cancellation', async () => {
    const signal = new AbortController().signal
    const options = {
      templateConfigVersion: 12,
      reimbursementProcessCode: 'PROC-REIMBURSEMENT',
      companyOptions: [{ value: '北京', label: '北京公司', key: 'beijing' }],
      budgetCodeOptions: [{ value: 'DEMO-001', label: '示例项目', key: null }],
      travelProfiles: [{
        profileKey: 'business',
        displayName: '商务出差',
        processCode: 'PROC-TRAVEL',
        schemaFingerprint: 'a'.repeat(64),
        travelTypeOption: { value: 'business', label: '商务出差', key: null },
      }],
    }
    const approvals = {
      templateConfigVersion: 12,
      queryWindow: { from: '2026-08-01', to: '2026-09-04' },
      items: [{
        processInstanceId: 'instance-1',
        profileKey: 'business',
        profileDisplayName: '商务出差',
        sourceProcessCode: 'PROC-TRAVEL',
        travelTypeOption: { value: 'business', label: '商务出差', key: null },
        title: '合肥出差',
        businessId: 'BIZ-1',
        startDate: '2026-08-10',
        endDate: '2026-08-12',
        createdAt: '2026-08-01T08:00:00+08:00',
        finishedAt: '2026-08-02T08:00:00+08:00',
      }],
    }
    vi.mocked(http.get)
      .mockResolvedValueOnce({ data: { data: options } })
      .mockResolvedValueOnce({ data: { data: approvals } })

    await expect(getOaReimbursementOptions({ signal })).resolves.toBe(options)
    await expect(listOaTravelApprovals({
      from: '2026-08-01',
      to: '2026-09-04',
      query: '合肥',
      signal,
    })).resolves.toBe(approvals)

    expect(http.get).toHaveBeenNthCalledWith(1, '/oa/reimbursements/options', { signal })
    expect(http.get).toHaveBeenNthCalledWith(2, '/oa/travel-approvals', {
      params: { from: '2026-08-01', to: '2026-09-04', q: '合肥' },
      signal,
      timeout: 60_000,
    })
  })

  it('normalizes create, list, detail and revision-checked draft responses', async () => {
    const controller = new AbortController()
    const created = { id: 'draft/一', revision: 1 }
    vi.mocked(http.post).mockResolvedValue({ data: { data: created } })
    vi.mocked(http.get)
      .mockResolvedValueOnce({ data: { data: { items: [], total: 0 } } })
      .mockResolvedValueOnce({ data: { data: created } })
    vi.mocked(http.put).mockResolvedValue({ data: { data: { ...created, revision: 2 } } })

    await expect(createReimbursementDraft(input, { signal: controller.signal }))
      .resolves.toBe(created)
    await listWorkspaceReimbursements({ kind: 'general', signal: controller.signal })
    const selection = { workspaceVersion: 'a'.repeat(64), expectedRevision: created.revision }
    await openReimbursementWorkspace(created.id, selection, {
      kind: 'general', signal: controller.signal, reimbursementContext: 'synthetic-context',
    })
    await getReimbursementDraft('draft/一', { signal: controller.signal })
    await updateReimbursementDraft('draft/一', 1, input, { signal: controller.signal })

    expect(http.post).toHaveBeenCalledWith(
      '/reimbursements/drafts',
      { expectedRevision: 0, input },
      { signal: controller.signal },
    )
    expect(http.get).toHaveBeenNthCalledWith(1, '/reimbursements/workspace', {
      params: { kind: 'general' },
      signal: controller.signal,
    })
    expect(http.post).toHaveBeenCalledWith(
      '/reimbursements/workspace/open',
      { draftId: created.id, kind: 'general', ...selection },
      { signal: controller.signal, headers: { 'X-Reimbursement-Context': 'synthetic-context' } },
    )
    expect(http.get).toHaveBeenNthCalledWith(
      2,
      '/reimbursements/drafts/draft%2F%E4%B8%80',
      { signal: controller.signal },
    )
    expect(http.put).toHaveBeenCalledWith(
      '/reimbursements/drafts/draft%2F%E4%B8%80',
      { expectedRevision: 1, input },
      { signal: controller.signal },
    )
  })

  it('sends only verified-selection identifiers and the original query window', async () => {
    vi.mocked(http.put).mockResolvedValue({ data: { data: { id: 'draft-1', revision: 4 } } })
    const selections = [{
      processInstanceId: 'instance-1',
      profileKey: 'business',
      queryWindow: { from: '2026-08-01', to: '2026-09-04' },
    }]

    await replaceReimbursementRelatedApprovals('draft-1', 3, selections)

    expect(http.put).toHaveBeenCalledWith(
      '/reimbursements/drafts/draft-1/related-approvals',
      { expectedRevision: 3, selections },
      { signal: undefined, timeout: 60_000 },
    )
  })

  it('marks exactly one expected draft revision ready for review', async () => {
    vi.mocked(http.post).mockResolvedValue({
      data: { data: { id: 'draft-1', revision: 8, status: 'REVIEW_READY' } },
    })

    await markReimbursementDraftReviewReady('draft-1', 7)

    expect(http.post).toHaveBeenCalledWith(
      '/reimbursements/drafts/draft-1/review',
      { expectedRevision: 7 },
      { signal: undefined, timeout: 210_000 },
    )
  })

  it('deletes exactly one expected draft revision', async () => {
    const signal = new AbortController().signal
    const deleted = { deletedDraftId: 'draft/一' }
    vi.mocked(http.delete).mockResolvedValue({ data: { data: deleted } })

    await expect(deleteReimbursementDraft('draft/一', 7, { signal })).resolves.toBe(deleted)

    expect(http.delete).toHaveBeenCalledWith(
      '/reimbursements/drafts/draft%2F%E4%B8%80',
      { params: { expectedRevision: 7 }, signal },
    )
  })

  it('uploads one transient File without manually setting multipart content type', async () => {
    vi.mocked(http.post).mockResolvedValue({
      data: { data: { draftId: 'draft-1', revision: 2, file: { id: 'server-file-1' } } },
    })
    const file = new File(['image'], '票据.jpg', { type: 'image/jpeg' })

    await uploadReimbursementDraftFile('draft-1', 1, file, {
      role: 'ATTACHMENT_ONLY',
    })

    const call = vi.mocked(http.post).mock.calls[0]!
    expect(call[0]).toBe('/reimbursements/drafts/draft-1/files')
    expect(call[1]).toBeInstanceOf(FormData)
    expect((call[1] as FormData).getAll('files[]')).toEqual([file])
    expect(call[2]).toMatchObject({
      params: { expectedRevision: 1, role: 'ATTACHMENT_ONLY', attachmentKind: 'other' },
      timeout: 360_000,
    })
    expect(call[2]).not.toHaveProperty('headers.Content-Type')
  })

  it('normalizes file list, patch, delete and OCR endpoints', async () => {
    const signal = new AbortController().signal
    vi.mocked(http.get).mockResolvedValue({
      data: { data: { draftId: 'draft/1', revision: 3, items: [] } },
    })
    vi.mocked(http.patch).mockResolvedValue({
      data: { data: { draftId: 'draft/1', revision: 4, file: { id: 'file/1' } } },
    })
    vi.mocked(http.delete).mockResolvedValue({
      data: { data: { draftId: 'draft/1', revision: 5, deletedFileId: 'file/1' } },
    })
    vi.mocked(http.post).mockResolvedValue({
      data: { data: { draftId: 'draft/1', revision: 6, file: { id: 'file/1' } } },
    })

    await listReimbursementDraftFiles('draft/1', { signal })
    await updateReimbursementDraftFile(
      'draft/1',
      'file/1',
      { expectedRevision: 3, role: 'EXPENSE_SOURCE' },
      { signal },
    )
    await deleteReimbursementDraftFile('draft/1', 'file/1', 4, { signal })
    await recognizeReimbursementDraftFile(
      'draft/1',
      'file/1',
      { expectedRevision: 5, tripYear: 2026 },
      { signal },
    )

    const encodedFileUrl = '/reimbursements/drafts/draft%2F1/files/file%2F1'
    expect(http.get).toHaveBeenCalledWith(
      '/reimbursements/drafts/draft%2F1/files',
      { signal },
    )
    expect(http.patch).toHaveBeenCalledWith(
      encodedFileUrl,
      { expectedRevision: 3, role: 'EXPENSE_SOURCE' },
      { signal },
    )
    expect(http.delete).toHaveBeenCalledWith(encodedFileUrl, {
      params: { expectedRevision: 4 },
      signal,
    })
    expect(http.post).toHaveBeenCalledWith(
      `${encodedFileUrl}/ocr`,
      { expectedRevision: 5, tripYear: 2026 },
      { signal, timeout: 360_000 },
    )
  })

  it('returns an Excel preview blob with the safe server filename', async () => {
    const blob = new Blob(['xlsx'])
    vi.mocked(http.post).mockResolvedValue({
      data: blob,
      headers: {
        'content-disposition':
          `attachment; filename*=UTF-8''${encodeURIComponent('差旅费报销单-预览.xlsx')}`,
      },
    })

    await expect(getReimbursementDraftExcelPreview('draft-1', 9)).resolves.toEqual({
      blob,
      filename: '差旅费报销单-预览.xlsx',
    })
    expect(http.post).toHaveBeenCalledWith(
      '/reimbursements/drafts/draft-1/excel-preview',
      { expectedRevision: 9 },
      {
        responseType: 'blob',
        signal: undefined,
        timeout: 60_000,
      },
    )
  })

  it('normalizes a blob-wrapped preview error back into the API envelope', async () => {
    const conflict = Object.assign(new Error('Request failed with status code 409'), {
      isAxiosError: true,
      response: {
        status: 409,
        data: new Blob([JSON.stringify({
          error: {
            code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT',
            message: '草稿已更新',
          },
        })], { type: 'application/json' }),
      },
    })
    vi.mocked(http.post).mockRejectedValue(conflict)

    const caught = await getReimbursementDraftExcelPreview('draft-1', 9)
      .catch((error: unknown) => error)

    expect(caught).toBe(conflict)
    expect(apiErrorCode(caught)).toBe('REIMBURSEMENT_DRAFT_REVISION_CONFLICT')
  })

  it.each([undefined, '44.89'])('submits one exact draft revision and confirmed total (%s) with a UUID key', async (expectedTotalAmount) => {
    const signal = new AbortController().signal
    const queued = {
      submissionId: 'submission/一',
      draftId: 'draft/一',
      status: 'QUEUED',
      statusVersion: 1,
      attemptCount: 0,
      processInstanceId: null,
      businessId: null,
      approvalUrl: null,
      error: null,
      pollAfterMs: 1_500,
      createdAt: '2026-09-04T00:00:00Z',
      updatedAt: '2026-09-04T00:00:00Z',
      submittedAt: null,
    } as const
    vi.mocked(http.post).mockResolvedValue({ data: { data: queued } })
    vi.mocked(http.get).mockResolvedValue({ data: { data: queued } })

    await expect(submitOaReimbursement(
      'draft/一',
      7,
      '123e4567-e89b-42d3-a456-426614174000',
      { signal, expectedTotalAmount },
    )).resolves.toBe(queued)
    await expect(getOaReimbursementSubmission('submission/一', { signal }))
      .resolves.toBe(queued)
    await expect(getOaReimbursementSubmissionForDraft('draft/一', { signal }))
      .resolves.toBe(queued)

    expect(http.post).toHaveBeenCalledWith(
      '/oa/reimbursements/draft%2F%E4%B8%80/submit',
      { expectedRevision: 7, ...(expectedTotalAmount === undefined ? {} : { expectedTotalAmount }) },
      {
        headers: { 'Idempotency-Key': '123e4567-e89b-42d3-a456-426614174000' },
        signal,
        timeout: 210_000,
      },
    )
    expect(http.get).toHaveBeenCalledWith(
      '/oa/reimbursements/submissions/submission%2F%E4%B8%80',
      { signal },
    )
    expect(http.get).toHaveBeenCalledWith(
      '/oa/reimbursements/drafts/draft%2F%E4%B8%80/submission',
      { signal },
    )
  })
})
