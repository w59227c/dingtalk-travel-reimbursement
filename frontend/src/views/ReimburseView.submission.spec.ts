import {
  ExpenseItemsCardStub,
  ExpenseSummaryCardStub,
  TravelApprovalSelectorStub,
  TripSubsidyCardStub,
  activeFile,
  baseInput,
  linkedApproval,
  mountView,
  observeScrollIntoView,
  openHistoryDialog,
  openReviewStep,
  options,
  saveCurrent,
  selectPaymentProofs,
  selection,
  server,
  sessions,
  setupReimburseViewTest,
  visibleButton,
} from './ReimburseView.test-support'
import { ElMessageBox } from 'element-plus'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { deferred } from '@/tests/deferred'
import {
  emptyTravelInputFixture,
  noSubsidyReceiptInputFixture as canonicalNoSubsidyInput,
  reimbursementDraftFixture as makeDraft,
  reimbursementFileFixture,
  reimbursementSubmissionFixture as submissionResult,
} from '@/tests/fixtures/reimbursements'
import { getPublicConfig } from '@/api/auth'
import { ReportedApiError } from '@/api/errors'
import { calculateTotals } from '@/api/expenses'
import {
  correctReimbursementDepartment,
  createReimbursementDraft,
  deleteReimbursementDraftFile,
  clearReimbursementDraftFiles,
  getOaReimbursementOptions,
  getOaReimbursementSubmission,
  getOaReimbursementSubmissionForDraft,
  recheckOaReimbursementSubmission,
  getReimbursementDraft,
  getReimbursementAttachmentPreview,
  listReimbursementDraftFiles,
  listReimbursementSubmissionHistory,
  listWorkspaceReimbursements,
  recognizeReimbursementDraftFile,
  recoverReimbursementDraft,
  markReimbursementDraftReviewReady,
  replaceReimbursementRelatedApprovals,
  submitOaReimbursement,
  updateReimbursementDraft,
  uploadReimbursementDraftFile,
} from '@/api/reimbursements'
import { useAuthStore } from '@/stores/auth'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import type { ReimbursementDraft, ReimbursementSubmission } from '@/types/reimbursements'
import { shortNotice } from '@/utils/shortNotice'

describe('ReimburseView single-form OA flow', () => {
  setupReimburseViewTest()

  it.each([false, true])('checks the files the employee saw before confirming submission, mobile=%s', async mobile => {
    vi.useFakeTimers()
    const input = canonicalNoSubsidyInput()
    input.accountingSourceVerified = true
    server.draft = makeDraft({ input, relatedApprovals: [linkedApproval], relatedApprovalCount: 1 })
    const { wrapper, drafts } = await mountView(undefined, false, mobile, true)
    try {
      await openReviewStep(wrapper, mobile)
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockImplementationOnce(async () => {
        // A second tab's attachment was finalized after this page's last read.
        server.files.push(reimbursementFileFixture({ id: 'other', name: '补充证明.pdf', role: 'ATTACHMENT_ONLY', sortOrder: 1 }))
        return 'confirm' as never
      })
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      expect(drafts.revisionConflict).toBe(true)
      expect(wrapper.text()).toContain('核对最新报销内容')
      await visibleButton(wrapper, '核对最新报销内容').trigger('click')
      await flushPromises()
      expect(drafts.files).toEqual(server.files)
      expect(drafts.revisionConflict).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['added', 'removed'].map(change => ({ mobile, change }))))(
    'requires a fresh review when another page $change an attachment during initial OCR, mobile=$mobile',
    async ({ mobile, change }) => {
      vi.useFakeTimers()
      const input = canonicalNoSubsidyInput()
      input.accountingSourceVerified = true
      server.draft = makeDraft({ input, relatedApprovals: [linkedApproval], relatedApprovalCount: 1, revision: 4 })
      const other = reimbursementFileFixture({ id: 'other', role: 'ATTACHMENT_ONLY', name: '补充材料.pdf', sortOrder: 1 })
      const uploaded = reimbursementFileFixture({ id: 'new', role: 'ATTACHMENT_ONLY', name: '本批材料.jpg', sortOrder: 2 })
      if (change === 'removed') server.files.push(other)
      vi.mocked(uploadReimbursementDraftFile).mockImplementationOnce(async (draftId, revision) => {
        server.draft = { ...server.draft, revision: revision + 1 }
        server.files.push(uploaded)
        return { draftId, revision: server.draft.revision, file: uploaded }
      })
      vi.mocked(recognizeReimbursementDraftFile).mockImplementationOnce(async (draftId, id, request) => {
        expect(request.allowUploadOverlap).toBe(true)
        const file = { ...uploaded, id, ocrStatus: 'COMPLETE' as const }
        server.draft = { ...server.draft, revision: 6 }
        server.files = change === 'removed' ? [activeFile, file] : [activeFile, other, file]
        return { draftId, revision: 6, file }
      })
      const { wrapper, drafts, expense } = await mountView(undefined, true, mobile, true)
      try {
        if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
        expense.items[0]!.description = '保留本地编辑'
        const picker = wrapper.get('[data-testid="durable-expense-input"]')
        Object.defineProperty(picker.element, 'files', { configurable: true, value: [new File(['photo'], uploaded.name)] })
        await picker.trigger('change')
        await flushPromises()
        await vi.advanceTimersByTimeAsync(750)
        expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
        expect(drafts.revisionConflict).toBe(true)
        expect(expense.items[0]!.description).toBe('保留本地编辑')
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
        expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled()
        expect(submitOaReimbursement).not.toHaveBeenCalled()
        vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
        await visibleButton(wrapper, '核对最新报销内容').trigger('click')
        await flushPromises()
        expect(drafts.revisionConflict).toBe(false)
        expect(drafts.files).toEqual(server.files)
        expect(drafts.currentDraft?.revision).toBe(6)
        expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('submits the reverted budget after losing both save and readback, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const input = canonicalNoSubsidyInput()
    delete input.editingState
    input.items[0] = { ...input.items[0]!, category: 'office', subjectValue: 'synthetic-subject', transportType: 'other', requiresItinerary: false }
    server.draft = makeDraft({ kind: 'general', input })
    server.files = [{ ...activeFile, ocrStatus: 'COMPLETE' }]
    vi.mocked(getOaReimbursementOptions).mockResolvedValue({
      ...options, travelProfiles: [],
      budgetCodeOptions: [...options.budgetCodeOptions, { value: 'DEMO-002', label: '合成项目', key: null }],
      subjectOptions: [{ value: 'synthetic-subject', label: '办公费', key: null, categoryId: 'office' }],
    })
    const { wrapper } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision, data) => {
        server.draft = { ...server.draft, revision: revision + 1, input: { ...structuredClone(data), trips: [], generalApprovalIds: [] } }
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback unavailable'))
        throw new Error('Synthetic response lost')
      })
      const budget = wrapper.findAllComponents({ name: 'ElSelect' }).find(c => c.props('modelValue') === 'DEMO-001')!
      budget.vm.$emit('update:modelValue', 'DEMO-002')
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(server.draft.input.budgetCodeValue).toBe('DEMO-002')
      budget.vm.$emit('update:modelValue', 'DEMO-001')
      await nextTick()
      const pending = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(pending)
      expect(pending.defaultPrevented).toBe(true)
      await visibleButton(wrapper, '重试保存').trigger('click')
      await flushPromises()
      const saved = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(saved)
      expect(saved.defaultPrevented).toBe(false)
      await openReviewStep(wrapper, mobile)
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(server.draft.input.budgetCodeValue).toBe('DEMO-001')
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows the draft conflict and focuses recovery after closing an outdated attachment, mobile=%s', async (mobile) => {
    server.draft.input = canonicalNoSubsidyInput()
    const response = deferred<Blob>()
    const read = vi.mocked(getReimbursementAttachmentPreview).mockReturnValueOnce(response.promise)
    const { wrapper, drafts } = await mountView(undefined, false, mobile, true)
    try {
      await openReviewStep(wrapper, mobile)
      const trigger = wrapper.get<HTMLButtonElement>(`[data-testid="${mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'}"]`)
      trigger.element.focus()
      await trigger.trigger('click')
      await flushPromises()
      expect(read).toHaveBeenCalledWith(server.draft.id, server.draft.revision, 'excel', expect.any(AbortSignal), false)
      const revision = server.draft.revision + 1
      server.draft = { ...server.draft, revision }
      response.reject({ isAxiosError: true, response: { status: 409, data: {
        requestId: 'synthetic-preview-conflict',
        error: { code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT', message: '报销内容已更新' },
      } } })
      await flushPromises()
      expect(drafts.currentDraft?.revision).toBe(revision)
      expect(drafts.revisionConflict).toBe(true)
      expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('报销内容已更新，请核对最新报销内容')
      expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('synthetic-preview-conflict')
      const dialog = wrapper.getComponent({ name: 'ReviewAttachmentPreview' })
      expect(dialog.props('modelValue')).toBe(false)
      dialog.vm.$emit('closed')
      await nextTick()
      expect(document.activeElement).toBe(visibleButton(wrapper, '核对最新报销内容').element)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['travel', 'general'].map(kind => ({ mobile, kind }))))(
    'keeps a failed local upload through department correction and retry, kind=$kind mobile=$mobile', async ({ mobile, kind }) => {
      const target = { id: '200', name: '第二部门' }
      const proof = { ...activeFile, id: 'payment-existing', name: 'existing-payment.pdf',
        role: 'ATTACHMENT_ONLY' as const, attachmentKind: 'payment_proof' as const,
        ocrStatus: 'NOT_REQUESTED' as const }
      const input = canonicalNoSubsidyInput()
      input.accountingSourceVerified = false
      input.items[0]!.amount = '600.00'
      input.items[0]!.paymentProofFileIds = [proof.id]
      server.draft = makeDraft({ kind: kind as 'travel' | 'general', input,
        relatedApprovals: [], relatedApprovalCount: 0 })
      server.files = [activeFile, proof]
      vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('合成补充材料上传失败'))
      vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, value) => {
        server.draft = { ...server.draft, revision: revision + 1, input: structuredClone(value) }
        return server.draft
      })
      vi.mocked(correctReimbursementDepartment).mockImplementation(async (_id, revision) => {
        server.draft = { ...server.draft, department: target, revision: revision + 1,
          relatedApprovals: kind === 'travel' ? [{ ...linkedApproval, originatorDepartmentId: target.id }] : [],
          input: { ...server.draft.input, accountingSourceVerified: kind === 'travel' } }
        return { draft: server.draft, selectedDepartment: target }
      })
      const { wrapper, drafts, expense } = await mountView(auth => {
        auth.session!.departments.push(target)
        useReimbursementDraftStore().reimbursementKind = kind as 'travel' | 'general'
      }, true, mobile)
      try {
        await visibleButton(wrapper, '关联付款凭证').trigger('click')
        await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
        const upload = wrapper.get<HTMLInputElement>('[data-testid="durable-payment-proof-input"]')
        const originalFile = new File(['synthetic'], 'failed-additional.pdf', { type: 'application/pdf' })
        Object.defineProperty(upload.element, 'files', { configurable: true, value: [originalFile] })
        await upload.trigger('change'); await flushPromises()
        await wrapper.get('.material-association-footer .el-button:not(.el-button--primary)').trigger('click')
        await flushPromises()
        const card = () => wrapper.findComponent({ name: 'ExpenseItemsCard' }).vm as unknown as {
          hasUnpersistedFailedUploads: boolean; batchFiles: Array<{ name: string; source?: File }>
        }
        expect(card().hasUnpersistedFailedUploads).toBe(true)
        if (kind === 'general') {
          await visibleButton(wrapper, '更换部门').trigger('click')
          wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', target.id)
          await nextTick()
          await visibleButton(wrapper, '确认更换').trigger('click')
        } else {
          drafts.travelApprovals = [{ ...linkedApproval, originatorDepartmentId: target.id } as never]
          wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
        }
        await flushPromises()
        expect(correctReimbursementDepartment).toHaveBeenCalled()
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(drafts.currentDraft?.department).toEqual(target)
        expect(drafts.files.map(f => f.id)).toEqual(['file-1', proof.id])
        expect(expense.items[0]?.paymentProofFileIds).toEqual([proof.id])
        expect(card().hasUnpersistedFailedUploads).toBe(true)
        expect(card().batchFiles.find(f => f.name === originalFile.name)?.source).toBe(originalFile)
        expect(wrapper.get('[data-testid="batch-progress"]').text()).toContain(originalFile.name)
        const retryFile = { ...proof, id: 'retried-payment', name: originalFile.name }
        vi.mocked(uploadReimbursementDraftFile).mockImplementationOnce(async (_id, revision) => {
          server.draft = { ...server.draft, revision: revision + 1 }
          server.files.push(retryFile)
          return { draftId: _id, revision: server.draft.revision, file: retryFile }
        })
        await wrapper.get('[data-testid="batch-progress"]').findAll('button').find(b => b.text() === '重试上传')!.trigger('click')
        await flushPromises()
        expect(card().hasUnpersistedFailedUploads).toBe(false)
        expect(drafts.files.map(f => f.id)).toContain(retryFile.id)
        expect(expense.items[0]?.paymentProofFileIds).toEqual([proof.id])
        await selectPaymentProofs(wrapper, [proof.id, retryFile.id])
        expect(expense.items[0]?.paymentProofFileIds).toEqual([proof.id, retryFile.id])
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).flatMap(kind =>
    [false, true].map(newManual => ({ mobile, kind, newManual })))))(
    'retries a failed manual-row proof after department correction, kind=$kind mobile=$mobile new=$newManual',
    async ({ mobile, kind, newManual }) => {
      vi.useFakeTimers()
      const target = { id: '200', name: '第二部门' }
      const input = canonicalNoSubsidyInput()
      input.accountingSourceVerified = false
      const item = { ...input.items[0]!, sourceFileId: undefined, description: '合成手工费用', amount: '600.00',
        subjectValue: kind === 'general' ? 'synthetic-local' : undefined }
      input.items = newManual ? [] : [item]
      server.draft = makeDraft({ kind, input, relatedApprovals: [], relatedApprovalCount: 0,
        totals: { expenseTotal: '600.00', subsidyTotal: '0.00', totalAmount: '600.00', receiptCount: 1,
          uppercaseAmount: '陆佰元整', subsidy: null } })
      server.files = []
      vi.mocked(calculateTotals).mockResolvedValue(server.draft.totals)
      if (kind === 'general') vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [],
        subjectOptions: [{ value: 'synthetic-local', label: '交通费', categoryId: 'local_transport', key: null }] })
      vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('合成付款凭证上传失败'))
      vi.mocked(uploadReimbursementDraftFile).mockImplementationOnce(async (id, revision, file) => {
        const proof = { ...activeFile, id: 'retry-proof', name: file.name, role: 'ATTACHMENT_ONLY' as const,
          attachmentKind: 'payment_proof' as const, ocrStatus: 'NOT_REQUESTED' as const }
        server.draft = { ...server.draft, revision: revision + 1 }
        server.files.push(proof)
        return { draftId: id, revision: revision + 1, file: proof }
      })
      vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, value) => {
        server.draft = { ...server.draft, revision: revision + 1, input: { ...structuredClone(value),
          accountingSourceVerified: server.draft.input.accountingSourceVerified } }
        return server.draft
      })
      vi.mocked(correctReimbursementDepartment).mockImplementation(async (_id, revision) => {
        server.draft = { ...server.draft, department: target, revision: revision + 1,
          relatedApprovals: kind === 'travel' ? [{ ...linkedApproval, originatorDepartmentId: target.id }] : [],
          relatedApprovalCount: kind === 'travel' ? 1 : 0,
          input: { ...server.draft.input, accountingSourceVerified: kind === 'travel' } }
        return { draft: server.draft, selectedDepartment: target }
      })
      const { wrapper, drafts, expense } = await mountView(auth => {
        auth.session!.departments.push(target)
        useReimbursementDraftStore().reimbursementKind = kind
      }, true, mobile, false, true)
      try {
        if (newManual) {
          expense.upsertManualItem({ category: 'local_transport', description: '合成手工费用', date: '2026-09-01',
            displayDate: '2026-09-01', amount: '600.00', receiptCount: 1,
            subjectValue: kind === 'general' ? 'synthetic-local' : undefined })
          await nextTick()
          await vi.advanceTimersByTimeAsync(650)
          expect(server.draft.input.items).toHaveLength(1)
        }
        const originalId = expense.items[0]!.id
        await visibleButton(wrapper, '关联付款凭证').trigger('click')
        await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
        const source = new File(['synthetic'], 'failed-manual-payment.pdf', { type: 'application/pdf' })
        const fileInput = wrapper.get<HTMLInputElement>('[data-testid="durable-payment-proof-input"]')
        Object.defineProperty(fileInput.element, 'files', { configurable: true, value: [source] })
        await fileInput.trigger('change'); await flushPromises()
        await wrapper.get('.material-association-footer .el-button:not(.el-button--primary)').trigger('click')
        await flushPromises()
        const state = () => wrapper.findComponent({ name: 'ExpenseItemsCard' }).vm as unknown as {
          hasUnpersistedFailedUploads: boolean; batchFiles: Array<{ name: string; source?: File; target?: { itemId: string } }>
        }
        expect(state().hasUnpersistedFailedUploads).toBe(true)
        expect(state().batchFiles[0]?.target?.itemId).toBe(originalId)
        if (kind === 'general') {
          await visibleButton(wrapper, '更换部门').trigger('click')
          wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', target.id)
          await nextTick(); await visibleButton(wrapper, '确认更换').trigger('click')
        } else {
          drafts.travelApprovals = [{ ...linkedApproval, originatorDepartmentId: target.id, profileDisplayName: '合成出差',
            travelTypeOption: { value: 'business', label: '出差' }, companyOption: { value: '北京', label: '北京分公司', key: null },
            budgetCodeOption: { value: 'DEMO-001', label: '示例项目', key: null } } as never]
          await flushPromises()
          await wrapper.get('[data-testid="travel-approval-section"]').get<HTMLInputElement>('input[type=checkbox]').setValue(true)
        }
        await flushPromises()
        expect(drafts.currentDraft?.department).toEqual(target)
        expect(expense.items[0]!.id).toBe(originalId)
        expect(state().batchFiles.find(f => f.name === source.name)?.source).toBe(source)
        const row = wrapper.findAll('[data-testid="batch-file"]').find(f => f.text().includes(source.name))!
        await row.findAll('button').find(b => b.text() === '重试上传')!.trigger('click'); await flushPromises()
        expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(2)
        expect(state().hasUnpersistedFailedUploads).toBe(false)
        expect(expense.items[0]).toMatchObject({ description: '合成手工费用', amount: '600.00' })
        expect(drafts.files.some(file => file.id === 'retry-proof')).toBe(true)
        expect(expense.items[0]?.paymentProofFileIds ?? []).toEqual([])
        await selectPaymentProofs(wrapper, ['retry-proof'])
        expect(expense.items[0]?.paymentProofFileIds).toEqual(['retry-proof'])
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each(([false, true] as const).flatMap((mobile) =>
    (['QUEUED', 'FAILED_RETRYABLE', 'MANUAL_REVIEW'] as const).flatMap((status) =>
      (['legacy', 'missing_calendar'] as const).map((kind) => ({ mobile, status, kind })),
    ),
  ))('shows frozen totals and receipt counts for a locked $kind/$status claim, mobile=$mobile', async ({ mobile, status, kind }) => {
    vi.useFakeTimers()
    const trip = kind === 'legacy'
      ? { tripType: 'internal' as const, startDate: '2026-09-01', startTime: '09:00',
        endDate: '2026-09-02', endTime: '18:00', confirmedEffectiveDays: '2.0', policyConfirmed: true }
      : { tripType: 'same_city_project' as const, startDate: '2026-09-01', startTime: '09:00',
        endDate: '2026-09-02', endTime: '18:00', attendanceDates: ['2026-09-01', '2026-09-02'] }
    server.draft = makeDraft({ status: 'LOCKED', lockedAt: '2026-09-04T00:01:00Z',
      relatedApprovalCount: 1, relatedApprovals: [structuredClone(linkedApproval)],
      input: { ...structuredClone(baseInput), trip, items: [{ ...baseInput.items[0]!, receiptCount: 2 }] },
      totals: { ...makeDraft().totals, subsidyTotal: '200.00', totalAmount: '244.89', receiptCount: 2 } })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status }))
    vi.mocked(getOaReimbursementSubmission).mockResolvedValue(submissionResult({ status }))
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile, true)
    try {
      expense.attendanceCalendar = { years: [], days: {} }
      await openReviewStep(wrapper, mobile)
      await vi.advanceTimersByTimeAsync(650)
      expect(expense.calculationsCurrent).toBe(true)
      expect(wrapper.get('.grand-total strong').text()).toBe('¥244.89')
      expect(wrapper.findAll('.totals-grid > div')[1]!.get('strong').text()).toBe('¥200.00')
      expect(wrapper.findAll('.totals-grid > div')[2]!.get('strong').text()).toBe('2 张')
      if (mobile) expect(wrapper.get('.mobile-footer-total strong').text()).toBe('¥244.89')
      expect(wrapper.findAll('button').some((button) => button.text().trim() === '重新计算')).toBe(false)
      const preview = vi.spyOn(drafts, 'readAttachmentPreview').mockResolvedValue(undefined)
      await wrapper.get<HTMLButtonElement>(`[data-testid="${mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'}"]`).trigger('click')
      await flushPromises()
      expect(preview).toHaveBeenCalledExactlyOnceWith('excel', expect.any(AbortSignal))
      expect(calculateTotals).not.toHaveBeenCalled()
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => [
    { mobile, status: 409, code: 'OA_DELEGATED_FIELDS_NOT_CONFIGURED', message: '请联系管理员配置代报字段' },
    { mobile, status: 504, code: 'OA_GENERAL_APPROVAL_CHECK_TIMEOUT', message: '核对关联审批超时，请稍后重试' },
  ]))('keeps a definite $status rejection in the submission card, mobile=$mobile', async ({ mobile, status, code, message }) => {
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    server.draft = makeDraft({
      input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
    })
    const requestId = 'synthetic-submit-rejection'
    vi.mocked(submitOaReimbursement).mockRejectedValueOnce({
      isAxiosError: true, response: { status, data: { error: { code, message }, requestId } },
    })
    const { wrapper } = await mountView(undefined, false, mobile, true)
    try {
      await openReviewStep(wrapper, mobile)
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      await vi.dynamicImportSettled()
      const card = wrapper.get('[data-testid="submission-status"]')
      expect(card.text()).toContain(message)
      expect(card.text()).toContain(`请求编号 ${requestId}`)
      expect(card.text()).not.toContain('重试本次提交')
      expect(card.text()).not.toContain('刷新提交进度')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('recalculates and permits confirmation again after a total-change rejection, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    server.draft.input = canonicalNoSubsidyInput()
    server.draft.input.accountingSourceVerified = true
    server.draft.relatedApprovals = [structuredClone(linkedApproval)]
    server.draft.relatedApprovalCount = 1
    const { wrapper, expense } = await mountView(undefined, false, mobile, true)
    try {
      server.draft.totals = { ...server.draft.totals, subsidyTotal: '300.00', totalAmount: '344.89' }
      expense.includeSubsidy = true
      vi.mocked(calculateTotals).mockResolvedValue(server.draft.totals)
      await expense.refreshCalculations()
      await openReviewStep(wrapper, mobile)
      vi.mocked(submitOaReimbursement).mockImplementationOnce(async () => {
        server.draft.input.accountingSourceVerified = true
        server.draft.totals = { ...server.draft.totals, subsidyTotal: '600.00', totalAmount: '644.89' }
        vi.mocked(calculateTotals).mockResolvedValue(server.draft.totals)
        throw { isAxiosError: true, response: { status: 409,
          data: { error: { code: 'REIMBURSEMENT_TOTAL_CHANGED', message: '报销金额已更新，请重新计算并核对最新金额后提交' } } } }
      })
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('报销金额已更新，请重新计算并核对最新金额后提交')
      expect(wrapper.get('.grand-total strong').text()).toBe('¥644.89')
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
      expect(vi.mocked(submitOaReimbursement).mock.calls[0]?.[3]?.expectedTotalAmount).toBe('344.89')
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(submitOaReimbursement).toHaveBeenCalledTimes(2)
      expect(vi.mocked(submitOaReimbursement).mock.calls[1]?.[3]?.expectedTotalAmount).toBe('644.89')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('requires current subsidy totals and recovers after recalculation, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    server.draft.input = canonicalNoSubsidyInput()
    server.draft.input.accountingSourceVerified = true
    server.draft.relatedApprovals = [structuredClone(linkedApproval)]
    server.draft.relatedApprovalCount = 1
    const { wrapper, expense } = await mountView(undefined, false, mobile, true)
    try {
      vi.mocked(calculateTotals).mockRejectedValue(new Error('synthetic calculator unavailable'))
      expense.includeSubsidy = true
      await openReviewStep(wrapper, mobile)
      await nextTick()
      expect(visibleButton(wrapper, '提交 OA').element.disabled).toBe(true)
      await vi.advanceTimersByTimeAsync(300)
      await flushPromises()
      expect(expense.calculationError).toBeTruthy()
      expect(wrapper.get('.grand-total strong').text()).toBe('待计算')
      if (mobile) expect(wrapper.get('.mobile-footer-total strong').text()).toBe('待计算')
      expect(visibleButton(wrapper, '提交 OA').element.disabled).toBe(true)
      expect(wrapper.get<HTMLButtonElement>(`[data-testid="${mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'}"]`).element.disabled).toBe(true)
      expect(confirm).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()

      server.draft.totals = { ...server.draft.totals, subsidyTotal: '300.00', totalAmount: '344.89' }
      vi.mocked(calculateTotals).mockResolvedValue(server.draft.totals)
      await visibleButton(wrapper, '重新计算').trigger('click')
      await flushPromises()
      expect(wrapper.get('.grand-total strong').text()).toBe('¥344.89')
      expect(visibleButton(wrapper, '提交 OA').element.disabled).toBe(false)
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('blocks a changed review even when the amount is identical, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    server.draft.input = canonicalNoSubsidyInput()
    server.draft.input.accountingSourceVerified = true
    server.draft.relatedApprovals = [structuredClone(linkedApproval)]
    server.draft.relatedApprovalCount = 1
    const { wrapper } = await mountView(undefined, false, mobile, true)
    try {
      vi.mocked(markReimbursementDraftReviewReady).mockImplementationOnce(async () => {
        const input = structuredClone(server.draft.input)
        input.items[0]!.description = '其他页面修改的合成说明'
        server.draft = { ...server.draft, input, status: 'REVIEW_READY', revision: server.draft.revision + 1 }
        return server.draft
      })
      await openReviewStep(wrapper, mobile)
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(markReimbursementDraftReviewReady).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('核对最新报销内容')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('requires another confirmation when server review changes the totals, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    server.draft.input = canonicalNoSubsidyInput()
    server.draft.input.accountingSourceVerified = true
    server.draft.relatedApprovals = [structuredClone(linkedApproval)]
    server.draft.relatedApprovalCount = 1
    const { wrapper } = await mountView(undefined, false, mobile, true)
    try {
      vi.mocked(markReimbursementDraftReviewReady).mockImplementationOnce(async () => {
        server.draft = { ...server.draft, status: 'REVIEW_READY', revision: server.draft.revision + 1,
          totals: { ...server.draft.totals, expenseTotal: '50.00', totalAmount: '50.00' } }
        server.draft.input.accountingSourceVerified = true
        server.draft.input.items[0]!.amount = '50.00'
        return server.draft
      })
      await openReviewStep(wrapper, mobile)
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('报销金额已更新，请核对最新金额后重新提交')
      expect(wrapper.get('.grand-total strong').text()).toBe('¥50.00')
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows accounting and approved dates before submission and links back to approvals, mobile=%s', async (mobile) => {
    server.draft.input = canonicalNoSubsidyInput()
    server.draft.relatedApprovals = [structuredClone(linkedApproval)]
    server.draft.relatedApprovalCount = 1
    const { wrapper } = await mountView(undefined, false, mobile)
    if (mobile) await wrapper.findAll('.mobile-step-nav button')[3]!.trigger('click')
    const overview = wrapper.get('[data-testid="review-overview"]')
    expect(overview.text()).toContain(options.companyOptions[0]!.label)
    expect(overview.text()).toContain(options.budgetCodeOptions[0]!.label)
    expect(overview.text()).toContain(server.draft.relatedApprovals[0]!.startDate)
    expect(overview.text()).toContain(server.draft.relatedApprovals[0]!.endDate)
    expect(overview.text()).toContain('已关联 1 张审批')
    await overview.get('button').trigger('click')
    if (mobile) expect(wrapper.findAll('.mobile-step-nav button')[0]!.attributes('aria-current')).toBe('step')
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('keeps the material edit visible but read-only on an expense conflict, mobile=%s', async mobile => {
    server.draft.input = canonicalNoSubsidyInput()
    server.files = [activeFile, reimbursementFileFixture({
      id: 'proof', name: '合成材料.pdf', role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof',
    })]
    const { wrapper, drafts } = await mountView(undefined, true, mobile)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      await wrapper.get('[data-testid="edit-reimbursement-material"]').trigger('click')
      await flushPromises()
      const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find(c => c.props('title') === '编辑')!
      await dialog.get('input[aria-label="付款金额"]').setValue('40.50')
      const input = structuredClone(server.draft.input)
      input.items[0]!.description = '另一页面修改的说明'
      server.draft = { ...server.draft, status: 'REVIEW_READY', revision: 2, input }
      await visibleButton(dialog, '保存').trigger('click')
      await flushPromises()
      expect(drafts.revisionConflict).toBe(true)
      expect(dialog.props('modelValue')).toBe(true)
      const amount = dialog.get<HTMLInputElement>('input[aria-label="付款金额"]')
      expect(amount.element.value).toBe('40.50')
      expect(amount.element.disabled).toBe(true)
      expect(dialog.text()).toContain('核对最新报销内容')
      drafts.reset()
      await flushPromises()
      expect(wrapper.text()).not.toContain('合成材料.pdf')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('does not clear a newer file list after a lost save and readback, mobile=%s', async mobile => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, expense } = await mountView(undefined, true, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async () => {
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback unavailable'))
        throw new Error('Synthetic save failed')
      })
      expense.items[0]!.description = '本页输入'
      await nextTick()
      await vi.advanceTimersByTimeAsync(850)
      await flushPromises()
      server.draft = { ...server.draft, revision: 2 }
      server.files.push({ ...activeFile, id: 'second-proof', role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof' })
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
      await visibleButton(wrapper, '清空文件').trigger('click')
      await flushPromises()
      expect(clearReimbursementDraftFiles).not.toHaveBeenCalled()
      expect(confirm).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('核对最新报销内容')
      expect(expense.items[0]?.description).toBe('本页输入')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('rechecks material changes during clear confirmation, mobile=%s', async mobile => {
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts, expense } = await mountView(undefined, true, mobile)
    try {
      const confirmed = deferred<void>()
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockReturnValue(confirmed.promise as never)
      await visibleButton(wrapper, '清空文件').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      // Initial recognition can change file metadata without moving the revision.
      server.files = server.files.map(file => ({ ...file, ocrStatus: 'FAILED' }))
      confirmed.resolve()
      await flushPromises()
      expect(drafts.files[0]?.ocrStatus).toBe('FAILED')
      expect(clearReimbursementDraftFiles).not.toHaveBeenCalled()
      expect(expense.items[0]?.sourceFileId).toBe(activeFile.id)
      expect(drafts.processingFiles).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each(['success', 'failure'] as const)('clears slow uploaded files without autosaving deleted references (%s)', async (outcome) => {
    vi.useFakeTimers()
    server.files = [activeFile, { ...activeFile, id: 'file-2', name: '第二张发票.pdf' }]
    server.draft.input.items.push({ ...baseInput.items[0]!, sourceFileId: 'file-2' })
    const lastDeletion = deferred<void>()
    const invalidReferences: string[] = []
    const errorMessage = '费用明细引用的票据文件无效，请刷新后重试'
    vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, input) => {
      const live = new Set(server.files.map((file) => file.id))
      const references = [...input.items.flatMap((item) => [item.sourceFileId,
        ...(item.itineraryFileIds ?? []), ...(item.paymentProofFileIds ?? [])]), ...(input.dismissedOcrFileIds ?? [])]
      const missing = references.filter((id): id is string => Boolean(id) && !live.has(id!))
      if (missing.length) {
        invalidReferences.push(...missing)
        throw new Error(errorMessage)
      }
      server.draft = { ...server.draft, revision: revision + 1, input: structuredClone(input) }
      return server.draft
    })
    vi.mocked(clearReimbursementDraftFiles).mockImplementation(async (draftId, revision) => {
      server.files = server.files.filter((file) => file.id === 'file-2').map((file) => ({ ...file, status: 'DELETING' }))
      server.draft = { ...server.draft, revision: revision + 1, input: {
        ...server.draft.input, items: [],
      } }
      await lastDeletion.promise
      server.files = []
      return { draftId, deletedFileIds: ['file-1', 'file-2'], revision: revision + 1 }
    })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const { wrapper, drafts, expense } = await mountView(undefined, true)
    try {
      await visibleButton(wrapper, '清空文件').trigger('click')
      await flushPromises()
      expect(clearReimbursementDraftFiles).toHaveBeenCalledOnce()
      expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
      expect(drafts.processingFiles).toBe(true)
      // The save timer fires while the last DELETE still owns the mutation queue.
      await vi.advanceTimersByTimeAsync(650)
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      await expect(saveCurrent(wrapper)).rejects.toThrow('请等待材料处理完成')
      if (outcome === 'success') lastDeletion.resolve()
      else lastDeletion.reject(new Error('删除连接中断'))
      await flushPromises()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(drafts.files.map((file) => file.id)).toEqual(outcome === 'success' ? [] : ['file-2'])
      expect(expense.items).toEqual([])
      expect(invalidReferences).toEqual([])
      expect(drafts.mutationError).toBe('')
      expect(wrapper.text()).not.toContain(errorMessage)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    } finally { lastDeletion.resolve(); wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).flatMap(kind => ['remove', 'retry'].map(resolution => ({ mobile, kind, resolution })))))(
    'blocks incomplete local uploads until $resolution without losing existing material, mobile=$mobile kind=$kind', async ({ mobile, kind, resolution }) => {
      vi.useFakeTimers()
      const proof = { ...activeFile, id: 'existing-payment', name: '已有付款凭证.pdf', role: 'ATTACHMENT_ONLY' as const, attachmentKind: 'payment_proof' as const, ocrStatus: 'NOT_REQUESTED' as const }
      const input = canonicalNoSubsidyInput()
      input.accountingSourceVerified = true
      input.items[0]!.amount = '600.00'; input.items[0]!.paymentProofFileIds = [proof.id]
      server.draft = makeDraft({ kind, input, relatedApprovals: kind === 'travel' ? [linkedApproval] : [], relatedApprovalCount: kind === 'travel' ? 1 : 0,
        totals: { expenseTotal: '600.00', subsidyTotal: '0.00', totalAmount: '600.00', receiptCount: 1, uppercaseAmount: '陆佰元整', subsidy: null } })
      server.files = [activeFile, proof]
      vi.mocked(calculateTotals).mockResolvedValue(server.draft.totals)
      vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('合成补传网络失败'))
      if (kind === 'general') {
        server.draft.input.items[0]!.subjectValue = 'synthetic-local'
        vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [], subjectOptions: [
          { value: 'synthetic-local', label: '交通费', categoryId: 'local_transport', key: null },
        ] })
      }
      vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, value) => {
        server.draft = { ...server.draft, revision: revision + 1, input: { ...structuredClone(value), ...(kind === 'travel' ? { accountingSourceVerified: true } : {}) } }
        return server.draft
      })
      const { wrapper, drafts, router } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = kind }, true, mobile)
      try {
        await wrapper.findAll('button').find(button => button.text() === '关联付款凭证')!.trigger('click')
        await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
        const fileInput = wrapper.get<HTMLInputElement>('[data-testid="durable-payment-proof-input"]')
        Object.defineProperty(fileInput.element, 'files', { configurable: true, value: [new File(['synthetic'], '待重试付款.pdf', { type: 'application/pdf' })] })
        await fileInput.trigger('change'); await flushPromises()
        await wrapper.get('.material-association-footer .el-button:not(.el-button--primary)').trigger('click')
        await openReviewStep(wrapper, mobile); await flushPromises()
        expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('尚未上传成功')
        expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
        await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
        expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled(); expect(submitOaReimbursement).not.toHaveBeenCalled()
        expect(wrapper.get('[data-testid="local-upload-failure"]').text()).toContain('去处理失败文件')
        const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); expect(event.defaultPrevented).toBe(true)
        await router.push(mobile ? '/m/settings' : '/admin/settings'); expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
        await visibleButton(wrapper, '去处理失败文件').trigger('click'); await flushPromises()
        const row = wrapper.findAll('[data-testid="batch-file"]').find(entry => entry.text().includes('待重试付款.pdf'))!
        if (resolution === 'remove') await row.findAll('button').find(button => button.text() === '移除')!.trigger('click')
        else {
          vi.mocked(uploadReimbursementDraftFile).mockImplementationOnce(async (id, revision) => {
            server.draft = { ...server.draft, revision: revision + 1 }
            const file = { ...proof, id: 'retried-payment', name: '待重试付款.pdf' }; server.files = [...server.files, file]
            return { draftId: id, revision: revision + 1, file }
          })
          await row.findAll('button').find(button => button.text() === '重试上传')!.trigger('click'); await flushPromises()
          expect(server.draft.input.items[0]?.paymentProofFileIds).toEqual([proof.id])
          await selectPaymentProofs(wrapper, [proof.id, 'retried-payment'])
          await vi.advanceTimersByTimeAsync(650)
          expect(server.draft.input.items[0]?.paymentProofFileIds).toEqual([proof.id, 'retried-payment'])
        }
        await openReviewStep(wrapper, mobile)
        if (resolution === 'remove') await vi.advanceTimersByTimeAsync(650)
        expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('')
        expect(drafts.files.some(file => file.id === proof.id)).toBe(true)
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled(); expect(submitOaReimbursement).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => [
    { category: 'office' as const, amount: '500.01', transportType: 'other' as const },
    { category: 'lodging' as const, amount: '50.00', transportType: 'other' as const },
    { category: 'local_transport' as const, amount: '50.00', transportType: 'ride_hailing' as const },
  ].map(item => ({ ...item, mobile }))))(
    'allows ordinary Excel preview with missing $category evidence while protecting submission and unlinked materials, mobile=$mobile',
    async ({ mobile, category, amount, transportType }) => {
      server.draft = makeDraft({ kind: 'general', input: { ...baseInput, items: [{
        category, subjectValue: 'synthetic-subject', date: '2026-09-01', displayDate: '9月1日',
        description: '费用字段完整但证明待补', amount, receiptCount: 1, transportType,
        requiresItinerary: transportType === 'ride_hailing',
      }] } })
      server.files = [{ ...activeFile, role: 'ATTACHMENT_ONLY', attachmentKind: 'other' }]
      vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [], subjectOptions: [
        { value: 'synthetic-subject', label: '合成科目', key: null, categoryId: category },
      ] })
      const { wrapper, drafts } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
      try {
        await openReviewStep(wrapper, mobile)
        expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('')
        expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
        expect(submitOaReimbursement).not.toHaveBeenCalled()
        drafts.files[0]!.attachmentKind = 'payment_proof'
        await flushPromises()
        expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('待关联材料')
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => [
    'REIMBURSEMENT_BUDGET_OPTION_INVALID', 'DINGTALK_RATE_LIMITED', 'DINGTALK_API_QUOTA_EXCEEDED',
  ].map(code => ({ mobile, code }))))('keeps editing after budget retirement and a $code review error, mobile=$mobile', async ({ mobile, code }) => {
    vi.useFakeTimers()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const input = canonicalNoSubsidyInput()
    delete input.editingState
    input.items[0] = { ...input.items[0]!, category: 'office', subjectValue: 'synthetic-subject',
      date: '2026-09-01', displayDate: '2026-09-01', transportType: 'other', requiresItinerary: false }
    server.draft = makeDraft({ kind: 'general', input })
    server.files = [{ ...activeFile, role: 'ATTACHMENT_ONLY', attachmentKind: 'other' }]
    const generalOptions = { ...options, travelProfiles: [], subjectOptions: [
      { value: 'synthetic-subject', label: '办公费', key: null, categoryId: 'office' as const },
    ] }
    vi.mocked(getOaReimbursementOptions).mockResolvedValue(generalOptions)
    const activeBudget = { value: 'DEMO-002', label: 'DEMO-002 · 可用项目', key: null }
    vi.mocked(markReimbursementDraftReviewReady).mockImplementationOnce(async () => {
      vi.mocked(getOaReimbursementOptions).mockImplementation(async query => {
        if (query?.storedOnly) return { ...generalOptions, budgetCodeOptions: [activeBudget] }
        throw new ReportedApiError('DINGTALK_API_QUOTA_EXCEEDED', '钉钉接口已达额度', 'synthetic-quota')
      })
      throw new ReportedApiError(code, '核对未完成，请检查报销选项', 'synthetic-budget')
    })
    const { wrapper, drafts, expense } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      await openReviewStep(wrapper, mobile)
      await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
      expect(markReimbursementDraftReviewReady).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      expect(getOaReimbursementOptions).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: 'general', storedOnly: true,
      }))
      expect(drafts.reimbursementOptions?.budgetCodeOptions).toEqual([activeBudget])
      expect(drafts.reimbursementOptionsError).toBe('')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)

      expense.items[0]!.description = '预算待重选时继续修改费用说明'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650); await flushPromises()
      expect(server.draft.input.items[0]!.description).toBe('预算待重选时继续修改费用说明')
      expect(server.draft.input.budgetCodeValue).toBe(input.budgetCodeValue)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('retries subject confirmation if the category changes again before saving, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const input = canonicalNoSubsidyInput()
    delete input.editingState
    input.items[0] = { ...input.items[0]!, category: 'office', subjectValue: 'synthetic-subject',
      date: '2026-09-01', displayDate: '2026-09-01', transportType: 'other', requiresItinerary: false }
    server.draft = makeDraft({ kind: 'general', input })
    server.files = [{ ...activeFile, role: 'ATTACHMENT_ONLY', attachmentKind: 'other' }]
    const priorOption = { value: 'synthetic-subject', label: '办公费', key: null, categoryId: 'office' as const }
    const generalOptions = { ...options, travelProfiles: [], subjectOptions: [priorOption] }
    vi.mocked(getOaReimbursementOptions).mockResolvedValue(generalOptions)
    vi.mocked(markReimbursementDraftReviewReady).mockImplementationOnce(async () => {
      vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...generalOptions, subjectOptions: [
        { ...priorOption, label: '招待费', categoryId: 'hospitality' },
      ] })
      throw new ReportedApiError('REIMBURSEMENT_SUBJECT_CATEGORY_CHANGED', '第 1 笔费用的科目类别已更新', 'synthetic-category')
    })
    vi.mocked(updateReimbursementDraft).mockImplementationOnce(async () => {
      vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...generalOptions, subjectOptions: [
        { ...priorOption, label: '通讯费', categoryId: 'communications' },
      ] })
      throw new ReportedApiError('REIMBURSEMENT_SUBJECT_CATEGORY_CHANGED', '第 1 笔费用的科目类别已更新', 'synthetic-save')
    })
    const { wrapper, expense } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, true, mobile)
    try {
      await openReviewStep(wrapper, mobile)
      await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('科目类别已更新')
      expect(server.draft.input.items[0]!.category).toBe('office')
      expect(updateReimbursementDraft).not.toHaveBeenCalled()

      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      const saveEditedCategory = async () => {
        const edit = wrapper.findAll('[data-testid="edit-expense-item"]').find(button => button.isVisible())!
        await edit.trigger('click'); await flushPromises()
        const editor = wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '编辑费用明细')!
        await visibleButton(editor, '保存').trigger('click'); await flushPromises()
        await vi.advanceTimersByTimeAsync(650); await flushPromises()
      }
      await saveEditedCategory()
      expect(updateReimbursementDraft).toHaveBeenCalledTimes(1)
      expect(server.draft.input.items[0]!.category).toBe('office')
      expect(expense.items[0]!.category).toBe('hospitality')
      expect(expense.itemReadinessError).toContain('科目类别已更新')

      await saveEditedCategory()
      expect(updateReimbursementDraft).toHaveBeenCalledTimes(2)
      expect(server.draft.input.items[0]).toMatchObject({ category: 'communications', subjectValue: priorOption.value,
        amount: input.items[0]!.amount, description: input.items[0]!.description })

      await openReviewStep(wrapper, mobile)
      await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('requires another confirmation if a newly saved line was classified differently, mobile=%s', async (mobile) => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const input = canonicalNoSubsidyInput()
    delete input.editingState
    input.items[0] = { ...input.items[0]!, category: 'office', subjectValue: 'synthetic-existing', transportType: 'other' }
    server.draft = makeDraft({ kind: 'general', input })
    server.files = [{ ...activeFile, role: 'ATTACHMENT_ONLY', attachmentKind: 'other' }]
    const oldOption = { value: 'synthetic-subject', label: '办公费', key: null, categoryId: 'office' as const }
    const existingOption = { ...oldOption, value: 'synthetic-existing', label: '日常办公费' }
    const generalOptions = { ...options, travelProfiles: [], subjectOptions: [existingOption, oldOption] }
    vi.mocked(getOaReimbursementOptions).mockResolvedValue(generalOptions)
    vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision, saved) => {
      server.draft = { ...server.draft, revision: revision + 1, status: 'DRAFT', input: {
        ...structuredClone(saved), items: [{ ...saved.items[0]!, category: 'hospitality' }],
      } }
      vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...generalOptions, subjectOptions: [
        existingOption, { ...oldOption, label: '招待费', categoryId: 'hospitality' },
      ] })
      return structuredClone(server.draft)
    })
    const { wrapper, expense } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      expect(expense.changeItemCategory(expense.items[0]!.id, oldOption.value)).toBe(true)
      await openReviewStep(wrapper, mobile)
      await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('费用科目类别已更新，请核对科目和所需材料后重新提交')
      expect(expense.items[0]!.category).toBe('hospitality')
      await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps editing and preview available while the OA worker is disabled, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, expense } = await mountView(() => {
      useReimbursementSubmissionStore().oaSubmissionEnabled = false
    }, false, mobile)
    try {
      const status = wrapper.get('.submission-status.actionable-alert')
      expect(status.text()).toContain('OA 提交服务未开启，可继续填写')
      expect(status.find('.el-alert__icon').exists()).toBe(true)
      expect(status.element.closest('[data-testid="mobile-review-step"]')).toBeTruthy()
      expect(status.isVisible()).toBe(!mobile)
      await openReviewStep(wrapper, mobile)
      await flushPromises()
      expect(status.isVisible()).toBe(true)
      expect(wrapper.text()).not.toContain('基础服务已就绪')
      expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('')
      expense.items[0]!.amount = '46.00'
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(updateReimbursementDraft).toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      const refresh = visibleButton(wrapper, '刷新服务状态')
      const refreshButton = refresh.element as HTMLButtonElement
      refreshButton.focus()
      vi.mocked(getPublicConfig).mockRejectedValueOnce(new Error('读取 OA 服务状态超时'))
      await refresh.trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-testid="oa-service-refresh-error"]').text()).toContain('读取 OA 服务状态超时')
      expect(status.text()).toContain('OA 提交服务未开启')
      expect(document.activeElement).toBe(refreshButton)
      const submit = visibleButton(wrapper, '提交 OA').element
      if (mobile) {
        const footer = wrapper.get('.mobile-step-footer-dock').element
        vi.spyOn(footer, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 400, 320, 160))
      }
      vi.spyOn(submit, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, mobile ? 440 : 100, 100, 32))
      await refresh.trigger('click')
      await flushPromises()
      expect(getPublicConfig).toHaveBeenCalledTimes(2)
      expect(wrapper.find('[data-testid="oa-service-refresh-error"]').exists()).toBe(false)
      expect(wrapper.find('.submission-status.actionable-alert').exists()).toBe(false)
      expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeUndefined()
      expect(document.activeElement).toBe(submit)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps the OA service notice with a tracked submission, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult())
    const { wrapper } = await mountView(() => {
      useReimbursementSubmissionStore().oaSubmissionEnabled = false
    }, false, mobile)
    try {
      const status = wrapper.get('[data-testid="oa-service-notice"]')
      expect(status.isVisible()).toBe(true)
      expect(status.element.closest('[data-testid="mobile-review-step"]')).toBeNull()
      expect(status.text()).toContain('请保留本次提交并稍后核对')
      expect(wrapper.get('[data-testid="submission-status"]').isVisible()).toBe(true)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('groups missing proofs with individual actions and keeps preview/editing available, mobile=%s', async (mobile) => {
    const input = canonicalNoSubsidyInput()
    const expenseWithReceipt = input.items[0]!
    expenseWithReceipt.amount = '600.00'
    input.items.push({
      category: 'lodging', date: '2026-08-31', displayDate: '8月31日',
      description: '住宿费', amount: '580.00', receiptCount: 1,
    })
    server.draft = makeDraft({ input })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      await openReviewStep(wrapper, mobile)
      const checklist = wrapper.get('[data-testid="material-checklist"]')
      expect(checklist.findAll('.el-alert--warning')).toHaveLength(1)
      expect(checklist.text()).toContain('还有 2 笔费用需补材料')
      const rows = checklist.findAll('[role="listitem"]')
      expect(rows.map(row => row.text())).toEqual([
        expect.stringContaining('住宿费 · ¥580.00 · 缺付款凭证、住宿明细'),
        expect.stringContaining('缺付款凭证'),
      ])
      expect(rows.map(row => row.get('button').text())).toEqual(['去补齐', '去补齐'])
      expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('')
      expense.items.pop()
      drafts.files.push({ ...activeFile, id: 'payment-1', role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof', status: 'WRITING' })
      expense.items[0]!.paymentProofFileIds = ['payment-1']
      await nextTick()
      expect(checklist.text()).toContain('还有 1 笔费用需补材料')
      expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
      drafts.files[1]!.status = 'ACTIVE'
      await nextTick()
      expect(wrapper.find('[data-testid="material-checklist"]').exists()).toBe(false)
      expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeUndefined()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('groups unconfirmed materials and keeps blocking until all are resolved, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    await openReviewStep(wrapper, mobile)
    drafts.files.push(
      { ...activeFile, id: 'unknown-1', name: '待确认文件.pdf', role: 'ATTACHMENT_ONLY', attachmentKind: 'other',
        materialClassification: { status: 'needs_confirmation', kind: 'unknown', reason: '请确认用途', pageCount: 1 } },
      { ...activeFile, id: 'unknown-2', name: '多页票据.pdf', role: 'ATTACHMENT_ONLY', attachmentKind: 'other',
        materialClassification: { status: 'needs_confirmation', kind: 'unknown', reason: '需上传单页发票', reasonCode: 'single_page_required', pageCount: 2 } },
    )
    await nextTick()
    const checklist = wrapper.get('[data-testid="material-checklist"]')
    expect(checklist.findAll('.el-alert--warning')).toHaveLength(1)
    expect(checklist.text()).toContain('2 份材料待处理，处理后才能预览报销单或提交 OA。')
    const rows = checklist.findAll('[role="listitem"]')
    expect(rows.map(row => row.get('.material-checklist-detail').text().replace(/\s+/g, ' '))).toEqual([
      '待确认文件.pdf · 材料用途待确认',
      '多页票据.pdf · 需上传单页发票',
    ])
    expect(rows.map(row => row.get('button').text())).toEqual(['去处理', '去处理'])
    expect(rows.map(row => row.get('button').attributes('aria-label'))).toEqual([
      '去处理 待确认文件.pdf', '去处理 多页票据.pdf',
    ])
    expect(checklist.text()).not.toContain('请先处理上面列出的材料，再提交 OA。')
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('请先处理全部待确认或未完成的材料')
    expect(expense.items).toHaveLength(1)
    rows[0]!.get('button').element.focus()
    drafts.files[1]!.materialClassification!.status = 'confirmed'
    await flushPromises()
    expect(checklist.text()).toContain('1 份材料待处理，处理后才能预览报销单或提交 OA。')
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
    expect(document.activeElement).toBe(rows[1]!.get('button').element)
    drafts.files[2]!.materialClassification!.status = 'confirmed'
    await flushPromises()
    expect(document.activeElement).toBe(wrapper.get('[data-testid="bundle-preview-button"]').element)
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1000)
    await flushPromises()
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('')
    wrapper.unmount()
  })

  it.each([false, true])('blocks preview and submission for a terminal OCR source with no disposition, mobile=%s', async (mobile) => {
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    await openReviewStep(wrapper, mobile)
    drafts.files.push({
      ...activeFile,
      id: 'unresolved-1',
      name: '待处理票据.pdf',
      ocrStatus: 'FAILED',
    })
    await nextTick()

    const checklist = wrapper.get('[data-testid="material-checklist"]')
    expect(checklist.text()).toContain('1 份材料待处理，处理后才能预览报销单或提交 OA。')
    expect(checklist.text()).toContain('待处理票据.pdf')
    expect(checklist.text()).toContain('票据尚未加入费用明细')
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('请先处理全部待确认或未完成的材料')
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => [
    ['itinerary', 'itineraryFileIds'], ['payment_proof', 'paymentProofFileIds'], ['hotel_bill', 'hotelBillFileIds'],
  ].map(([kind, field]) => ({ mobile, kind, field }))))('blocks unassociated $kind for preview and submit until associated (mobile=$mobile)', async ({ mobile, kind, field }) => {
    vi.useFakeTimers()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile, true)
    await openReviewStep(wrapper, mobile)
    drafts.files.push({ ...activeFile, id: 'unlinked-proof', role: 'ATTACHMENT_ONLY',
      attachmentKind: kind as 'itinerary' | 'payment_proof' | 'hotel_bill' })
    await nextTick()
    const checklist = wrapper.get('[data-testid="material-checklist"]')
    expect(checklist.get('.el-alert--warning').text()).toContain('尚未关联费用')
    const excel = wrapper.get<HTMLButtonElement>(`[data-testid="${mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'}"]`)
    expect(excel.attributes('disabled')).toBeDefined()
    const descriptionId = excel.attributes('aria-describedby')
    expect(descriptionId).toBeTruthy()
    expect(checklist.get(`[id="${descriptionId}"]`).text()).toContain('处理后才能预览报销单')
    expect(wrapper.find('.excel-download-action .field-error').exists()).toBe(false)
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
    Object.assign(expense.items[0]!, { [field!]: ['unlinked-proof'] })
    await vi.advanceTimersByTimeAsync(1000)
    await flushPromises()
    expect(wrapper.find('[data-testid="material-checklist"]').exists()).toBe(false)
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeUndefined()
    expect(excel.attributes('disabled')).toBeUndefined()
    expect(excel.attributes('aria-describedby')).toBeUndefined()
    wrapper.unmount()
  })

  it.each([false, true])('allows immediate manual refresh during submission polling backoff, mobile=%s', async mobile => {
    vi.useFakeTimers()
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ pollAfterMs: 1500 }))
    vi.mocked(getOaReimbursementSubmission)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(submissionResult({ status: 'UPLOADING', statusVersion: 2, pollAfterMs: 1500 }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      await vi.advanceTimersByTimeAsync(3000)
      expect(getOaReimbursementSubmission).toHaveBeenCalledOnce()
      await visibleButton(wrapper, '刷新提交进度').trigger('click')
      await flushPromises()
      expect(getOaReimbursementSubmission).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1500)
      expect(getOaReimbursementSubmission).toHaveBeenCalledTimes(3)
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it('restores queued work without polling a disabled worker and refreshes safely after service recovery', async () => {
    vi.useFakeTimers()
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult())
    vi.mocked(getOaReimbursementSubmission).mockResolvedValue(submissionResult())
    const { wrapper } = await mountView(() => {
      useReimbursementSubmissionStore().oaSubmissionEnabled = false
    })
    expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('等待 OA 提交服务开启，尚未发起审批')
    expect(wrapper.find('[data-testid="autosave-status"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="workspace-status"]').text()).toBe('已锁定')
    expect(wrapper.text()).not.toContain('返回报销')
    expect(wrapper.text()).not.toContain('重新填写')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(getOaReimbursementSubmission).not.toHaveBeenCalled()
    await visibleButton(wrapper, '刷新提交进度').trigger('click')
    await flushPromises()
    expect(getPublicConfig).toHaveBeenCalledOnce()
    expect(getOaReimbursementSubmission).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(getOaReimbursementSubmission).toHaveBeenCalledTimes(2)
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => (['attachment', 'payment_proof'] as const).flatMap((kind) => [false, true].map((timeout) => ({ mobile, kind, timeout })))))(
    'keeps native file selection and proof target during budget refresh, mobile=$mobile kind=$kind timeout=$timeout', async ({ mobile, kind, timeout }) => {
    server.draft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovals: [linkedApproval], relatedApprovalCount: 1 })
    if (kind === 'payment_proof') server.draft.input.items[0]!.amount = '600.00'
    const { wrapper, drafts, expense } = await mountView(undefined, true, mobile)
    const pendingOptions = deferred<Awaited<ReturnType<typeof getOaReimbursementOptions>>>()
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    const selectedFile = new File(['synthetic-proof'], 'native-selected.pdf', { type: 'application/pdf' })
    vi.mocked(getOaReimbursementOptions).mockReturnValueOnce(pendingOptions.promise)
    vi.mocked(uploadReimbursementDraftFile).mockImplementationOnce(async (id, revision) => {
      const file = { ...activeFile, id: 'native-selected', name: selectedFile.name,
        role: 'ATTACHMENT_ONLY' as const, ocrStatus: 'NOT_REQUESTED' as const,
        attachmentKind: kind === 'payment_proof' ? 'payment_proof' as const : 'other' as const }
      server.draft = { ...server.draft, revision: revision + 1 }
      server.files = [...server.files, file]
      return { draftId: id, revision: revision + 1, file }
    })
    try {
      if (kind === 'payment_proof') {
        await wrapper.findAll('button').find((button) => button.text() === '关联付款凭证')!.trigger('click')
        await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
      } else {
        vi.mocked(recognizeReimbursementDraftFile).mockImplementationOnce(async (draftId, id, request) => {
          const file = server.files.find(entry => entry.id === id)!
          file.ocrStatus = 'COMPLETE'
          return { draftId, revision: request.expectedRevision, file }
        })
        await visibleButton(wrapper, '上传报销材料').trigger('click')
      }
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      if (timeout) {
        pendingOptions.reject(new Error('Synthetic background network timeout'))
        await flushPromises()
      }
      const input = wrapper.get<HTMLInputElement>(kind === 'payment_proof'
        ? '[data-testid="durable-payment-proof-input"]' : '[data-testid="durable-expense-input"]')
      Object.defineProperty(input.element, 'files', { configurable: true, value: [selectedFile] })
      await input.trigger('change')
      await flushPromises()
      expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
      expect(recognizeReimbursementDraftFile).toHaveBeenCalledTimes(kind === 'payment_proof' ? 0 : 1)
      expect(drafts.files.some((file) => file.name === selectedFile.name)).toBe(true)
      if (kind === 'payment_proof') {
        expect(expense.items[0]!.paymentProofFileIds ?? []).toEqual([])
        const picker = wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '关联付款凭证')!
        expect(picker.props('modelValue')).toBe(true)
        expect(picker.findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')).toEqual(['native-selected'])
        await wrapper.get('.material-association-footer .el-button--primary').trigger('click')
        expect(expense.items[0]!.paymentProofFileIds).toEqual(['native-selected'])
      }
    } finally {
      pendingOptions.resolve(options)
      await flushPromises()
      wrapper.unmount()
      if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
      else Reflect.deleteProperty(document, 'visibilityState')
    }
  })

  it.each([false, true])('keeps editing after completed manual receipt clearing loses its response, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    delete server.draft.input.items[0]!.sourceFileId
    server.draft.input.items[0]!.receiptAttachmentFileIds = ['file-1']
    server.files = [{ ...activeFile, role: 'ATTACHMENT_ONLY', ocrStatus: 'NOT_REQUESTED' }]
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    vi.mocked(clearReimbursementDraftFiles).mockImplementationOnce(async () => {
      const input = structuredClone(server.draft.input)
      delete input.items[0]!.receiptAttachmentFileIds
      server.draft = { ...server.draft, revision: server.draft.revision + 1, input }
      server.files = []
      throw new Error('删除响应连接中断')
    })
    const { wrapper, expense, drafts } = await mountView(undefined, true, mobile)
    if (mobile) await wrapper.findAll('.mobile-step-nav button')[2]!.trigger('click')
    await visibleButton(wrapper, '清空文件').trigger('click')
    await flushPromises()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(clearReimbursementDraftFiles).toHaveBeenCalledOnce()
    expect(drafts.revisionConflict).toBe(false)
    expect(wrapper.text()).not.toContain('报销内容已更新，请核对最新报销内容')
    expect(visibleButton(wrapper, '手动添加').attributes('disabled')).toBeUndefined()
    expect(expense.items[0]?.receiptAttachmentFileIds ?? []).toEqual([])
    expect(server.draft.input.items[0]?.amount).toBe('44.89')
    wrapper.unmount()
  })

  it.each([false, true])(
    'shows template replacement beside submission instead of an endless save wait (mobile=%s)',
    async (mobile) => {
      vi.useFakeTimers()
      server.draft.input = canonicalNoSubsidyInput()
      server.draft.template.configVersion = 11
      const { wrapper } = await mountView(undefined, false, mobile)
      await vi.advanceTimersByTimeAsync(1_000)
      await flushPromises()

      expect(wrapper.find('[data-testid="autosave-status"]').exists()).toBe(false)
      const recovery = wrapper.get('[data-testid="template-recovery-panel"]')
      expect(recovery.isVisible()).toBe(true)
      expect(recovery.text()).toContain('OA 表单已更新')
      expect(recovery.text()).toContain('此单已无法保存或提交')
      expect(recovery.find('button').text()).toBe('按新表单重新填写')

      if (mobile) {
        await wrapper.findAll('.mobile-step-nav button')[3]!.trigger('click')
        expect(wrapper.get('.mobile-step-footer .el-button--primary').text())
          .toBe('按新表单重新填写')
      }
      wrapper.unmount()
    },
  )

  it.each([false, true])('restores the actual submission if another page locks the outdated form, mobile=%s', async (mobile) => {
    server.draft.template.configVersion = 11
    vi.spyOn(ElMessageBox, 'confirm').mockImplementationOnce(async () => {
      server.draft = makeDraft({ status: 'LOCKED', revision: 5, template: server.draft.template })
      return 'confirm' as never
    })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'VERIFYING' }))
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    await visibleButton(wrapper, '按新表单重新填写').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.status).toBe('LOCKED')
    expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('审批已发起，正在核验')
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('previews frozen locked subsidies with historical overlaps without saving, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId, tripType: 'business' as const,
      startDate: '2026-09-01', startTime: '09:00', endDate: '2026-09-03', endTime: '18:00',
      excludedPeriods: [
        { startDate: '2026-09-01', startTime: '18:00', endDate: '2026-09-03', endTime: '09:00' },
        { startDate: '2026-09-02', startTime: '18:00', endDate: '2026-09-03', endTime: '09:00' },
      ],
    }
    server.draft = makeDraft({
      status: 'LOCKED', lockedAt: '2026-09-04T00:01:00Z', relatedApprovalCount: 1,
      relatedApprovals: [{ ...linkedApproval, startDate: trip.startDate, endDate: trip.endDate }],
      input: {
        ...baseInput, trips: [trip],
        editingState: { includeSubsidy: true, trip, trips: [trip] },
      },
      totals: { ...makeDraft().totals, subsidyTotal: '200.00', totalAmount: '244.89' },
    })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile, true)
    const preview = vi.spyOn(drafts, 'readAttachmentPreview')
      .mockResolvedValue(undefined)
    await openReviewStep(wrapper, mobile)
    await vi.advanceTimersByTimeAsync(650)
    expect(expense.tripPayloads()).toEqual([])
    expect(wrapper.get('.grand-total strong').text()).toBe('¥244.89')
    if (mobile) expect(wrapper.get('.mobile-footer-total strong').text()).toBe('¥244.89')
    expect(wrapper.findComponent({ name: 'ExpenseSummaryCard' }).props('previewDisabledReason')).toBe('')
    expect(wrapper.findComponent({ name: 'ExpenseSummaryCard' }).props('beforePreview')).toBeUndefined()
    await wrapper.get<HTMLButtonElement>(`[data-testid="${mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'}"]`).trigger('click')
    await flushPromises()
    expect(preview).toHaveBeenCalledExactlyOnceWith('excel', expect.any(AbortSignal))
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    expect(calculateTotals).not.toHaveBeenCalled()
    expect(expense.displaySubsidyTotal).toBe('200.00')
    wrapper.unmount()
  })

  it.each([false, true])('previews locked attendance dates without reformatting, recalculating or saving, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId, tripType: 'same_city_project' as const,
      startDate: linkedApproval.startDate, startTime: '09:00', endDate: linkedApproval.endDate, endTime: '18:00',
      attendanceDates: [linkedApproval.startDate, linkedApproval.endDate],
    }
    server.draft = makeDraft({
      status: 'LOCKED', lockedAt: '2026-09-04T00:01:00Z', relatedApprovalCount: 1,
      relatedApprovals: [linkedApproval],
      input: { ...structuredClone(baseInput), trip: null, trips: [trip], editingState: { includeSubsidy: true, trip, trips: [trip] } },
      totals: { ...makeDraft().totals, subsidyTotal: '100.00', totalAmount: '144.89' },
    })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile, true)
    const preview = vi.spyOn(drafts, 'readAttachmentPreview').mockResolvedValue(undefined)
    await openReviewStep(wrapper, mobile)
    await vi.advanceTimersByTimeAsync(650)
    expect(expense.subsidyTrips[0]!.attendanceDates).toEqual(trip.attendanceDates)
    expect(wrapper.findComponent({ name: 'ExpenseSummaryCard' }).props('previewDisabledReason')).toBe('')
    expect(wrapper.findComponent({ name: 'ExpenseSummaryCard' }).props('beforePreview')).toBeUndefined()
    await wrapper.get<HTMLButtonElement>(`[data-testid="${mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'}"]`).trigger('click')
    await flushPromises()
    expect(preview).toHaveBeenCalledExactlyOnceWith('excel', expect.any(AbortSignal))
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    expect(calculateTotals).not.toHaveBeenCalled()
    expect(expense.displaySubsidyTotal).toBe('100.00')
    expect(expense.subsidyTrips[0]!.attendanceDates).toEqual(trip.attendanceDates)
    wrapper.unmount()
  })

  it.each([false, true])('explains invalid subsidy ranges beside Excel preview until repaired, mobile=%s', async (mobile) => {
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expense.includeSubsidy = true
    Object.assign(expense.trip, {
      startDate: '2026-09-01', endDate: '2026-09-03', excludedPeriods: [{
        startDate: '2026-09-01', startTime: '09:00', endDate: '', endTime: '18:00',
      }],
    })
    await nextTick()
    const summary = wrapper.findComponent(ExpenseSummaryCardStub)
    expect(summary.props('previewDisabledReason')).toBe('请补齐每个非补助时段的日期和出发时段')
    expense.trip.excludedPeriods[0]!.endDate = '2026-09-04'
    await nextTick()
    expect(summary.props('previewDisabledReason')).toBe('非补助时段必须在本项出差时段内')
    expense.trip.excludedPeriods[0]!.endDate = '2026-09-03'
    await nextTick()
    expect(summary.props('previewDisabledReason')).not.toContain('非补助时段')
    expect(expense.tripPayload()?.excludedPeriods).toHaveLength(1)
    expense.trip.excludedPeriods.push({
      startDate: '2026-09-02', startTime: '18:00', endDate: '2026-09-03', endTime: '09:00',
    })
    await nextTick()
    expect(summary.props('previewDisabledReason')).toContain('非补助时段 1 与时段 2 重叠')
    expect(expense.tripPayloads()).toEqual([])
    expense.trip.excludedPeriods.pop()
    await nextTick()
    expect(summary.props('previewDisabledReason')).not.toContain('重叠')
    wrapper.unmount()
  })

  it('does not revive an OCR row deleted while a save is in flight', async () => {
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pending.promise)
    const { wrapper, expense } = await mountView()
    const saving = saveCurrent(wrapper)
    await vi.waitFor(() => expect(updateReimbursementDraft).toHaveBeenCalledOnce())
    const input = vi.mocked(updateReimbursementDraft).mock.calls[0]![2]
    expense.removeItem('ocr-file-1')
    pending.resolve(makeDraft({ revision: 2, input }))
    await saving
    expect(expense.items).toEqual([])
    expect(vi.mocked(updateReimbursementDraft).mock.lastCall?.[2]).toEqual(expect.objectContaining({
      items: [], dismissedOcrFileIds: ['file-1'],
    }))
    wrapper.unmount()
  })

  it.each([false, true])('announces background submission failures without interrupting the page, mobile=%s', async (mobile) => {
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    const scroll = observeScrollIntoView()
    const submission = useReimbursementSubmissionStore()
    submission.activeDraftId = 'another-draft'
    submission.submission = submissionResult({ draftId: 'another-draft', status: 'FAILED_FINAL', pollAfterMs: 0 })
    await flushPromises()
    expect(wrapper.find('[data-testid="reimbursement-attention"]').exists()).toBe(false)
    drafts.currentDraft = { ...drafts.currentDraft!, status: 'LOCKED', revision: 5 }
    submission.activeDraftId = drafts.currentDraft.id
    submission.submission = submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 })
    await flushPromises()
    expect(wrapper.get('[data-testid="reimbursement-attention"]').text()).toContain('审批未发起')
    expect(scroll).not.toHaveBeenCalled()
    await visibleButton(wrapper, '查看并处理').trigger('click')
    await flushPromises()
    expect(scroll.mock.contexts.at(-1)).toBe(wrapper.get('[data-attention-target="submission"]').element)
    wrapper.unmount()
  })

  it.each([false, true])('locates an explicit submission validation failure, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true }, relatedApprovalCount: 1, relatedApprovals: [linkedApproval] })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    vi.mocked(markReimbursementDraftReviewReady).mockRejectedValueOnce(new Error('服务器复核暂时失败'))
    const { wrapper } = await mountView(undefined, false, mobile)
    const scroll = observeScrollIntoView()
    await openReviewStep(wrapper, mobile)
    await visibleButton(wrapper, '提交 OA').trigger('click')
    await flushPromises()
    expect(markReimbursementDraftReviewReady).toHaveBeenCalledOnce()
    expect(wrapper.get('[data-attention-target="workspace"]').text()).toContain('服务器复核暂时失败')
    expect(scroll.mock.contexts.at(-1)).toBe(wrapper.get('[data-attention-target="workspace"]').element)
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(createReimbursementDraft).toHaveBeenCalledOnce()
    expect(wrapper.find('[data-attention-target="workspace"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="reimbursement-attention"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('uses the returned submission phase directly after confirming, mobile=%s', async mobile => {
    server.draft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovalCount: 1, relatedApprovals: [linkedApproval] })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    vi.mocked(submitOaReimbursement).mockResolvedValueOnce(submissionResult({
      status: 'VERIFYING', processInstanceId: 'synthetic-oa', pollAfterMs: 0,
    }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      await openReviewStep(wrapper, mobile)
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
      expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('审批已发起，正在核验')
      expect(document.body.textContent).not.toContain('正在生成材料并提交 OA')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('locates incomplete fee input instead of leaving the user on review, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true }, relatedApprovalCount: 1, relatedApprovals: [linkedApproval] })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    const scroll = observeScrollIntoView()
    expense.items[0]!.amount = ''
    await openReviewStep(wrapper, mobile)
    await visibleButton(wrapper, '提交 OA').trigger('click')
    await flushPromises()
    expect(scroll).toHaveBeenCalled()
    expect((scroll.mock.contexts.at(-1) as HTMLElement).closest('#reimbursement-step-2')).not.toBeNull()
    if (mobile) expect(wrapper.findAll('.mobile-step-nav button')[2]!.attributes('aria-current')).toBe('step')
    expect(expense.items[0]?.amount).toBe('')
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('offers an in-page retry when locked-submission discovery fails before an idempotency key exists', async () => {
    const { wrapper } = await mountView()
    const submission = useReimbursementSubmissionStore()
    submission.activeDraftId = 'draft-1'
    submission.idempotencyKey = null
    submission.submission = null
    submission.requestError = '提交记录恢复失败，请稍后重试'
    submission.requestAction = 'discover'
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult())
    await nextTick()
    await vi.dynamicImportSettled()

    await visibleButton(wrapper, '重新查找提交记录').trigger('click')
    await flushPromises()

    expect(getOaReimbursementSubmissionForDraft).toHaveBeenCalledWith(
      'draft-1',
      { signal: expect.any(AbortSignal) },
    )
    expect((submission.submission as ReimbursementSubmission | null)?.submissionId).toBe('submission-1')
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => [false, true].map((withMaterials) => ({ mobile, withMaterials }))))(
    'shows and submits the correct files for a subsidy-only claim, mobile=$mobile, materials=$withMaterials',
    async ({ mobile, withMaterials }) => {
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
      const restoredTrip = {
        relatedApprovalId: linkedApproval.processInstanceId, tripType: 'business' as const,
        startDate: linkedApproval.startDate, startTime: '09:00',
        endDate: linkedApproval.endDate, endTime: '18:00', policyConfirmed: false,
      }
      const totals = {
        expenseTotal: '0.00', subsidyTotal: '300.00', totalAmount: '300.00', receiptCount: 0,
        uppercaseAmount: '叁佰元整', subsidy: null, subsidies: [{
          relatedApprovalId: linkedApproval.processInstanceId, tripType: 'business' as const,
          calendarDays: 3, effectiveDays: '3.0', dailyRate: '100.00', total: '300.00',
        }],
      }
      server.draft = makeDraft({
        input: {
          ...structuredClone(baseInput), accountingSourceVerified: true, items: [], trip: null, trips: [restoredTrip],
          editingState: { includeSubsidy: true, trip: restoredTrip, trips: [restoredTrip] },
        },
        totals, relatedApprovalCount: 1, relatedApprovals: [linkedApproval],
      })
      server.files = withMaterials ? [{ ...activeFile, role: 'ATTACHMENT_ONLY', ocrStatus: 'NOT_REQUESTED' }] : []
      vi.mocked(calculateTotals).mockResolvedValue(totals)
      const { wrapper, expense, router, drafts } = await mountView(undefined, false, mobile)
      await expense.refreshCalculations()
      await flushPromises()
      await openReviewStep(wrapper, mobile)
      expect(expense.items).toHaveLength(0)
      const attachments = wrapper.get('[data-testid="submission-attachments"]')
      expect(attachments.findAll('li').map((row) => row.text()))
        .toEqual(withMaterials ? ['票据汇总.pdf', '报销单.xlsx'] : ['报销单.xlsx'])
      drafts.pendingUploads = [{ id: 'uploading', name: '演示材料.pdf', status: 'WRITING' }]
      await nextTick()
      expect(wrapper.get('[data-testid="material-checklist"]').text()).toContain('还有 1 份材料尚未完成上传，暂不能预览报销单或提交 OA。')
      expect(visibleButton(wrapper, '去查看上传进度').exists()).toBe(true)
      expect(attachments.text()).not.toContain('材料上传完成后会显示附件清单。')
      expect(attachments.findAll('li')).toHaveLength(0)
      drafts.pendingUploads = []
      const savedFiles = drafts.files
      drafts.files = [...savedFiles, { ...activeFile, id: 'server-upload', status: 'WRITING' }]
      await nextTick()
      expect(attachments.text()).toContain('材料上传完成后会显示附件清单。')
      expect(attachments.findAll('li')).toHaveLength(0)
      drafts.files = savedFiles
      await nextTick()
      expense.categoryLoadError = '费用类别暂不可用'
      expense.categories = []
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledWith(
        expect.stringContaining(withMaterials ? '生成票据汇总 PDF 和报销单 Excel' : '生成报销单 Excel'),
        '提交报销申请', expect.anything(),
      )
      expect(markReimbursementDraftReviewReady).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
      expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
      wrapper.unmount()
    },
  )

  it.each([false, true].flatMap(mobile => [false, true].map(general => ({ mobile, general }))))(
    'hides preview for a blank claim and guides submission to expenses, mobile=$mobile general=$general',
    async ({ mobile, general }) => {
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
      const warn = vi.spyOn(shortNotice, 'warning').mockImplementation(() => undefined)
      const scroll = observeScrollIntoView()
      const kind = general ? 'general' : 'travel'
      const input = emptyTravelInputFixture()
      if (general) delete input.editingState
      server.draft = makeDraft({
        kind,
        input,
        totals: { ...makeDraft().totals, expenseTotal: '0.00', totalAmount: '0.00', receiptCount: 0 },
      })
      server.files = []
      const { wrapper } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = kind }, false, mobile, true)
      try {
        await openReviewStep(wrapper, mobile)
        const review = wrapper.get('[data-testid="mobile-review-step"]')
        const materialPanel = wrapper.get('[data-testid="mobile-material-step"]')
        const message = general ? '请添加费用明细' : '请添加费用明细或申请有效的出差补助'
        expect(review.find('[data-testid="submission-attachments"]').exists()).toBe(false)
        expect(review.find('[data-testid="excel-preview-button"], [data-testid="mobile-excel-preview-button"]').exists()).toBe(false)
        expect(review.find('.excel-download-action .field-error').exists()).toBe(false)
        expect(warn).not.toHaveBeenCalled()
        await visibleButton(wrapper, '提交 OA').trigger('click')
        await flushPromises()
        expect(warn).toHaveBeenCalledExactlyOnceWith(message)
        expect(getReimbursementAttachmentPreview).not.toHaveBeenCalled()
        expect(materialPanel.element.contains(scroll.mock.contexts.at(-1) as Node)).toBe(true)
        expect(scroll).toHaveBeenLastCalledWith({ behavior: 'smooth', block: mobile ? 'start' : 'center' })
        expect(materialPanel.isVisible()).toBe(true)
        expect(confirm).not.toHaveBeenCalled()
        expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled()
        expect(submitOaReimbursement).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it('saves input and travel selections before review and submits only once on double click', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const { wrapper } = await mountView()
    vi.mocked(updateReimbursementDraft).mockClear()
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()
    const submit = visibleButton(wrapper, '提交 OA')
    await Promise.all([submit.trigger('click'), submit.trigger('click')])
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    expect(updateReimbursementDraft).toHaveBeenCalled()
    expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledWith('draft-1', expect.any(Number), [selection], { signal: expect.any(AbortSignal) })
    expect(markReimbursementDraftReviewReady).toHaveBeenCalledWith('draft-1', expect.any(Number), { signal: expect.any(AbortSignal) })
    expect(submitOaReimbursement).toHaveBeenCalledOnce()
    expect(vi.mocked(submitOaReimbursement).mock.calls[0]?.[0]).toBe('draft-1')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    wrapper.unmount()
  })

  it('blocks ride-hailing without a linked itinerary and foreign expenses without RMB confirmation', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const { wrapper, expense } = await mountView()
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    expense.items[0]!.requiresItinerary = true
    await nextTick()
    await visibleButton(wrapper, '提交 OA').trigger('click')
    expect(confirm).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    expense.items[0]!.requiresItinerary = false
    expense.items[0]!.originalCurrency = 'VND'
    expense.items[0]!.originalAmount = '97600000'
    expense.items[0]!.cnyAmountConfirmed = false
    await nextTick()
    await visibleButton(wrapper, '提交 OA').trigger('click')
    expect(confirm).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([
    { amount: '500.00', category: 'office', railType: 'unknown', kind: 'other', linked: false, blocked: false },
    { amount: '500.01', category: 'office', railType: 'unknown', kind: 'other', linked: false, blocked: true },
    { amount: '900.00', category: 'rail_fare', railType: 'high_speed', kind: 'other', linked: false, blocked: false },
    { amount: '900.00', category: 'rail_fare', railType: 'emu', kind: 'other', linked: false, blocked: false },
    { amount: '900.00', category: 'rail_fare', railType: 'regular', kind: 'other', linked: false, blocked: false },
    { amount: '900.00', category: 'office', railType: 'unknown', kind: 'itinerary', linked: true, blocked: true },
    { amount: '900.00', category: 'office', railType: 'unknown', kind: 'payment_proof', linked: true, blocked: false },
  ] as const)('checks payments for single source tickets before review: %j', async ({ amount, category, railType, kind, linked, blocked }) => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    server.files.push({ ...activeFile, id: 'proof-1', role: 'ATTACHMENT_ONLY', attachmentKind: kind, ocrResult: null })
    const { wrapper, expense } = await mountView()
    expense.categories.push({ id: 'rail_fare', name: '火车票', order: 2, manualSelectable: true })
    Object.assign(expense.items[0]!, { category, amount, railType, receiptCount: 10, paymentProofFileIds: linked ? ['proof-1'] : [] })
    server.draft.totals = { ...server.draft.totals, expenseTotal: amount, totalAmount: amount, receiptCount: 1 }
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()
    await visibleButton(wrapper, '提交 OA').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(blocked ? 0 : 1)
    expect(markReimbursementDraftReviewReady).toHaveBeenCalledTimes(blocked ? 0 : 1)
    expect(submitOaReimbursement).toHaveBeenCalledTimes(blocked ? 0 : 1)
    wrapper.unmount()
  })

  it('autosaves payment and itinerary associations through the existing save queue', async () => {
    vi.useFakeTimers()
    const { wrapper, expense } = await mountView()
    expense.items[0]!.paymentProofFileIds = ['payment-1']
    expense.items[0]!.itineraryFileIds = ['itinerary-1']
    expense.items[0]!.railType = 'unknown'
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(vi.mocked(updateReimbursementDraft).mock.calls[0]?.[2].items[0]).toMatchObject({
      paymentProofFileIds: ['payment-1'], itineraryFileIds: ['itinerary-1'], railType: 'unknown',
    })
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => [false, true].map(hydrated => ({ mobile, hydrated }))))(
    'waits for all persisted OCR before saving after reopening, mobile=$mobile hydrated=$hydrated', async ({ mobile, hydrated }) => {
      vi.useFakeTimers()
      const input = canonicalNoSubsidyInput()
      const originalItem = input.items[0]!
      server.draft.input = { ...input, items: [] }
      const complete = ['file-1', 'file-2'].map((id, sortOrder) => reimbursementFileFixture({
        id, sortOrder, ocrStatus: 'COMPLETE',
        ocrResult: {
          fileId: id, type: 'invoice', categoryId: originalItem.category, categoryName: '其他',
          date: originalItem.date, description: originalItem.description, amount: originalItem.amount,
          receiptCount: 1, source: 'ocr', confidence: '0.95', warnings: [], status: 'recognized', error: null,
        },
      }))
      const running = complete.map(file => reimbursementFileFixture({
        id: file.id, sortOrder: file.sortOrder, role: 'ATTACHMENT_ONLY', ocrStatus: 'RUNNING',
        materialClassification: { status: 'pending', kind: 'unknown', reason: null, pageCount: 1 },
      }))
      server.files = [hydrated ? complete[0]! : running[0]!, running[1]!]
      const savedFiles = hydrated ? complete.slice(0, 1) : complete
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision) => {
        server.draft = {
          ...server.draft, revision: revision + 1,
          input: { ...server.draft.input, items: savedFiles.map(file => ({ ...originalItem, sourceFileId: file.id })) },
        }
        return server.draft
      })
      const { wrapper, expense, router } = await mountView(undefined, true, mobile)
      try {
        server.files = [complete[0]!, running[1]!]
        await vi.advanceTimersByTimeAsync(3200)
        expect(expense.items.map(item => item.sourceFileId)).toEqual(hydrated ? ['file-1'] : [])
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
        if (hydrated) {
          await router.push(mobile ? '/m/settings' : '/admin/settings')
          expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
          expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
          expect(wrapper.get('[data-testid="autosave-status"]').text()).toContain('待保存')
        }

        server.files = hydrated ? [complete[0]!, { ...running[1]!, ocrStale: true }] : complete
        await vi.advanceTimersByTimeAsync(3200)
        expect(updateReimbursementDraft).toHaveBeenCalledOnce()
        const savedInput = vi.mocked(updateReimbursementDraft).mock.calls[0]?.[2]
        expect(savedInput?.items.map(item => item.sourceFileId)).toEqual(savedFiles.map(file => file.id))
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('autosaves receipt-only edits and restores manual attachments (mobile=%s)', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    delete server.draft.input.items[0]!.sourceFileId
    server.files = [{ ...activeFile, role: 'ATTACHMENT_ONLY', attachmentKind: 'other', ocrStatus: 'NOT_REQUESTED', ocrResult: null }]
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    await vi.advanceTimersByTimeAsync(650)
    vi.mocked(updateReimbursementDraft).mockClear()
    expense.items[0]!.receiptAttachmentFileIds = ['file-1']
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(server.draft.input.items[0]?.receiptAttachmentFileIds).toEqual(['file-1'])
    expect(server.draft.input.items[0]?.amount).toBe('44.89')
    wrapper.unmount()
    const restored = await mountView(undefined, false, mobile)
    expect(restored.expense.items[0]?.receiptAttachmentFileIds).toEqual(['file-1'])
    vi.mocked(updateReimbursementDraft).mockClear()
    restored.expense.items[0]!.receiptAttachmentFileIds = []
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(server.draft.input.items[0]?.receiptAttachmentFileIds ?? []).toEqual([])
    restored.wrapper.unmount()
  })

  it('keeps interactions locked during confirmation and reopens editing after cancellation', async () => {
    const confirmation = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    vi.spyOn(ElMessageBox, 'confirm').mockReturnValueOnce(confirmation.promise)
    const { wrapper } = await mountView()
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()
    void visibleButton(wrapper, '提交 OA').trigger('click')
    await vi.waitFor(() => expect(ElMessageBox.confirm).toHaveBeenCalledOnce())
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(wrapper.findComponent(TravelApprovalSelectorStub).props('readonly')).toBe(true)
    confirmation.reject('cancel')
    await flushPromises()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => (['excel_only', 'bundle_and_excel'] as const)
    .map((attachmentMode) => ({ mobile, attachmentMode }))))(
    'restores the frozen attachment summary after cleanup, mobile=$mobile, mode=$attachmentMode',
    async ({ mobile, attachmentMode }) => {
      const trip = {
        relatedApprovalId: linkedApproval.processInstanceId, tripType: 'same_city_project' as const,
        startDate: linkedApproval.startDate, startTime: '09:00',
        endDate: linkedApproval.endDate, endTime: '18:00', policyConfirmed: false,
        attendanceDates: [linkedApproval.startDate],
      }
      server.draft = makeDraft({
        status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z', attachmentMode,
        input: {
          ...structuredClone(baseInput), items: [], trip: null, trips: [trip],
          editingState: { includeSubsidy: true, trip, trips: [trip] },
        },
        totals: {
          expenseTotal: '0.00', subsidyTotal: '300.00', totalAmount: '300.00', receiptCount: 0,
          uppercaseAmount: '叁佰元整', subsidy: null, subsidies: [],
        },
        relatedApprovalCount: 1, relatedApprovals: [linkedApproval],
      })
      server.files = attachmentMode === 'bundle_and_excel' ? [{ ...activeFile, status: 'PURGED' }] : []
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
        status: 'SUBMITTED', statusVersion: 8, processInstanceId: 'oa-process-1', pollAfterMs: 0,
      }))
      const { wrapper } = await mountView(undefined, false, mobile, true)
      expect(wrapper.get('.submitted-receipt').text()).toContain('¥300.00')
      expect(wrapper.get('.receipt-attachment-summary').text()).toBe(attachmentMode === 'excel_only'
        ? 'OA 附件：报销单.xlsx'
        : 'OA 附件：票据汇总.pdf、报销单.xlsx')
      const actions = wrapper.get('.submitted-receipt-actions')
      expect(actions.findAll('button').map((button) => button.text()))
        .toEqual(mobile ? ['打开 Excel'] : ['预览 Excel'])
      expect(wrapper.get('.hero-links').element.contains(visibleButton(wrapper, '新开一笔').element)).toBe(true)
      expect(wrapper.findAll('button').filter((button) => button.text() === '新开一笔')).toHaveLength(1)
      expect(wrapper.get('.submitted-receipt-toolbar').find('.receipt-attachment-summary').exists()).toBe(!mobile)
      expect(wrapper.findComponent(TripSubsidyCardStub).props('approvalTripType')).toBe('same_city_project')
      expect(calculateTotals).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      wrapper.unmount()
    },
  )

  it.each([false, true])('loads and retries the locked receipt before enabling Excel, mobile=%s', async (mobile) => {
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    server.draft = makeDraft({
      input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
    })
    vi.mocked(submitOaReimbursement).mockImplementationOnce(async (_draftId, revision) => {
      server.draft = {
        ...server.draft, status: 'LOCKED', revision: revision + 1, attachmentMode: 'bundle_and_excel',
        totals: { ...server.draft.totals, subsidyTotal: '100.00', totalAmount: '144.89' },
        submittedDetails: { employeeName: '提交时姓名', companyLabel: '提交时公司',
          budgetLabel: '提交时预算', travelTypeLabel: '提交时出差类别' },
      }
      vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('回执暂时读取失败'))
      return submissionResult({ status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0 })
    })
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile, true)
    await openReviewStep(wrapper, mobile)
    await visibleButton(wrapper, '提交 OA').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid="submitted-receipt-loading"]').get('.el-alert--error').text()).toContain('回执暂时读取失败')
    expect(wrapper.find('.submitted-receipt').exists()).toBe(false)
    expect(wrapper.find('.editor-fieldset').exists()).toBe(false)
    await visibleButton(wrapper, '重新读取回执').trigger('click')
    await vi.dynamicImportSettled()
    expect(drafts.currentDraft?.revision).toBe(server.draft.revision)
    expect(expense.totals?.subsidyTotal).toBe('100.00')
    const receipt = wrapper.get('.submitted-receipt')
    for (const value of ['¥144.89', '提交时姓名', '提交时公司', '提交时预算', '提交时出差类别']) {
      expect(receipt.text()).toContain(value)
    }
    const approvalDetails = receipt.get('.receipt-approvals')
    for (const value of ['审批编号', linkedApproval.businessId,
      linkedApproval.startDate, linkedApproval.endDate, '提交时出差类别']) {
      expect(approvalDetails.text()).toContain(value)
    }
    expect(approvalDetails.get('[aria-label="出差日期"]').text()).toContain(linkedApproval.startDate)
    expect(approvalDetails.get('[aria-label="出差类别"]').text()).toContain('提交时出差类别')
    expect(approvalDetails.get('.approval-accounting-line').text()).toBe('提交时公司 · 提交时预算')
    expect(approvalDetails.get('[aria-label="所属公司"]').text()).toBe('提交时公司')
    expect(approvalDetails.get('[aria-label="预算代码与项目"]').text()).toBe('提交时预算')
    expect(visibleButton(wrapper, mobile ? '打开 Excel' : '预览 Excel').attributes('disabled')).toBeUndefined()
    wrapper.findComponent(ExpenseItemsCardStub).vm.$emit('refresh-draft')
    await flushPromises()
    expect(getReimbursementDraft).toHaveBeenCalledTimes(4)
    expect(submitOaReimbursement).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true])('keeps the materials step mounted when saved content fails to reload and can retry, mobile=%s', async mobile => {
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      const materials = wrapper.getComponent(ExpenseItemsCardStub)
      const card = materials.element
      expect(materials.isVisible()).toBe(true)
      const read = deferred<ReimbursementDraft>()
      vi.mocked(getReimbursementDraft).mockReturnValueOnce(read.promise)
      drafts.mutationError = '重新识别后需要读取已保存报销'
      materials.vm.$emit('refresh-draft')
      await nextTick()
      expect(materials.props('refreshingDraft')).toBe(true)
      expect(materials.props('readonly')).toBe(true)
      expect(card.isConnected).toBe(true)
      read.reject(new Error('读取已保存报销失败，请重试'))
      await flushPromises()
      expect(materials.props('draftRefreshError')).toContain('读取已保存报销失败')
      expect(materials.props('refreshingDraft')).toBe(false)
      expect(materials.isVisible()).toBe(true)
      drafts.mutationError = ''
      drafts.mutationError = '另一份材料需要读取已保存报销'
      await nextTick()
      expect(materials.props('draftRefreshError')).toBe('')
      materials.vm.$emit('refresh-draft')
      await flushPromises()
      expect(card.isConnected).toBe(true)
      expect(materials.props('draftRefreshError')).toBe('')
      expect(materials.props('readonly')).toBe(false)
      expect(materials.isVisible()).toBe(true)
      expect(drafts.mutationError).toBe('')
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile =>
    ['response lost', 'added', 'removed', 'draft unavailable', 'list unavailable'].map(change => ({ mobile, change })),
  ))('checks the material list after a failed upload retry ($change), mobile=$mobile', async ({ mobile, change }) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const file = new File(['synthetic'], '待确认的票据.pdf', { type: 'application/pdf' })
    const other = reimbursementFileFixture({
      id: 'other', role: 'ATTACHMENT_ONLY', sortOrder: 1,
      name: change === 'response lost' ? file.name : '另一页的附件.pdf',
    })
    if (change === 'removed') server.files.push(other)
    const upload = vi.mocked(uploadReimbursementDraftFile)
    upload.mockRejectedValueOnce(new Error('合成上传失败')).mockImplementationOnce(async () => {
      server.draft = { ...server.draft, revision: server.draft.revision + 1 }
      server.files = change === 'removed' ? [activeFile] : [activeFile, other]
      if (change === 'draft unavailable') {
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('草稿读取失败'))
      } else if (change === 'list unavailable') {
        vi.mocked(listReimbursementDraftFiles).mockRejectedValueOnce(new Error('材料清单读取失败'))
      }
      throw new Error('重试响应丢失')
    })
    const { wrapper, drafts, expense } = await mountView(undefined, true, mobile)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      const picker = wrapper.get('[data-testid="durable-expense-input"]')
      Object.defineProperty(picker.element, 'files', { value: [file] })
      await picker.trigger('change')
      await flushPromises()
      expect(visibleButton(wrapper, '重试上传').attributes('disabled')).toBeUndefined()
      expense.items[0]!.description = '尚未保存的编辑'
      await visibleButton(wrapper, '重试上传').trigger('click')
      await flushPromises()
      await vi.advanceTimersByTimeAsync(750)
      expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeDefined()
      expect(drafts.currentDraft?.revision).toBeLessThan(server.draft.revision)
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      expect(expense.items[0]!.description).toBe('尚未保存的编辑')
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValueOnce('confirm' as never)
      await visibleButton(wrapper, '核对最新报销内容').trigger('click')
      await flushPromises()
      expect(drafts.files).toEqual(server.files)
      expect(drafts.currentDraft?.revision).toBe(server.draft.revision)
      expect(visibleButton(wrapper, '重试上传').attributes('disabled')).toBeUndefined()
      expect(upload).toHaveBeenCalledTimes(2)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('preserves the local upload retry when material status reports a newer draft, mobile=%s', async mobile => {
    server.draft.input = canonicalNoSubsidyInput()
    vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('合成上传失败'))
    const { wrapper, drafts } = await mountView(undefined, true, mobile)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      const file = new File(['synthetic'], '待重试的票据.pdf', { type: 'application/pdf' })
      const input = wrapper.get<HTMLInputElement>('[data-testid="durable-expense-input"]')
      Object.defineProperty(input.element, 'files', { configurable: true, value: [file] })
      await input.trigger('change')
      await flushPromises()
      const retry = () => visibleButton(wrapper, '重试上传').element
      const originalRetry = retry()
      const pending = { id: 'pending', name: '另一份上传.pdf', status: 'WRITING' as const }
      drafts.pendingUploads = [pending]
      await nextTick()
      const newerFiles = { draftId: server.draft.id, revision: server.draft.revision + 1, items: server.files }
      vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce(newerFiles)
      const read = deferred<ReimbursementDraft>()
      vi.mocked(getReimbursementDraft).mockReturnValueOnce(read.promise)
      const refresh = visibleButton(wrapper, '刷新材料状态')
      const refreshButton = refresh.element as HTMLButtonElement
      refreshButton.focus()
      await refresh.trigger('click')
      await nextTick()
      expect(retry()).toBe(originalRetry)
      expect(document.activeElement).toBe(refresh.element)
      read.reject(new Error('合成最新材料回读失败'))
      await flushPromises()
      expect(wrapper.text()).toContain('合成最新材料回读失败')
      expect(retry()).toBe(originalRetry)
      expect(document.activeElement).toBe(refresh.element)
      server.draft = { ...server.draft, revision: newerFiles.revision }
      vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce(newerFiles)
      await refresh.trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.revision).toBe(newerFiles.revision)
      expect(wrapper.text()).not.toContain('合成最新材料回读失败')
      expect(retry()).toBe(originalRetry)
      expect(visibleButton(wrapper, '重试上传').attributes('disabled')).toBeUndefined()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps all unuploaded files through a batch revision conflict, mobile=%s', async mobile => {
    server.draft.input = canonicalNoSubsidyInput()
    const upload = vi.mocked(uploadReimbursementDraftFile)
    upload.mockRejectedValueOnce(new Error('合成首份上传失败')).mockImplementationOnce(async () => {
      server.draft = { ...server.draft, revision: server.draft.revision + 1 }
      throw { isAxiosError: true, response: { status: 409, data: {
        error: { code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT', message: '报销内容已更新' },
      } } }
    })
    const { wrapper } = await mountView(undefined, true, mobile)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      const input = wrapper.get<HTMLInputElement>('[data-testid="durable-expense-input"]')
      const add = async (files: File[]) => {
        Object.defineProperty(input.element, 'files', { configurable: true, value: files })
        await input.trigger('change')
        await flushPromises()
      }
      const files = ['待重试原件.pdf', '遇到冲突的原件.pdf', '尚未上传的原件.pdf']
        .map(name => new File(['synthetic'], name, { type: 'application/pdf' }))
      await add([files[0]!])
      await add(files.slice(1))
      expect(upload).toHaveBeenCalledTimes(2)
      const failureRows = () => wrapper.findAll('.batch-file--upload-failed')
      expect(failureRows()).toHaveLength(3)
      await wrapper.get('[data-testid="autosave-error"] button').trigger('click')
      await flushPromises()
      expect(failureRows()).toHaveLength(3)
      const queued = failureRows().find(row => row.text().includes(files[2]!.name))!
      const retry = queued.findAll('button').find(button => button.text() === '重试上传')!
      expect(retry.attributes('disabled')).toBeUndefined()
      upload.mockRejectedValueOnce(new Error('合成重试仍未完成'))
      await retry.trigger('click')
      await flushPromises()
      expect(upload.mock.calls[2]?.[2]).toBe(files[2])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('refreshes upload status without discarding edits and flags a changed revision, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '本页未保存的费用说明'
    drafts.pendingUploads = [{ id: 'pending', name: '演示材料.pdf', status: 'WRITING' }]
    await nextTick()
    const materials = wrapper.findComponent(ExpenseItemsCardStub)
    const refreshed = deferred<Awaited<ReturnType<typeof listReimbursementDraftFiles>>>()
    const readCount = vi.mocked(listReimbursementDraftFiles).mock.calls.length
    vi.mocked(listReimbursementDraftFiles).mockReturnValueOnce(refreshed.promise)
    materials.vm.$emit('refresh-material-status')
    materials.vm.$emit('refresh-material-status')
    await nextTick()
    expect(materials.props('refreshingMaterialStatus')).toBe(true)
    expect(listReimbursementDraftFiles).toHaveBeenCalledTimes(readCount + 1)
    refreshed.resolve({ draftId: server.draft.id, revision: server.draft.revision, items: [] })
    await flushPromises()
    expect(materials.props('refreshingMaterialStatus')).toBe(false)
    expect(drafts.pendingUploads).toHaveLength(0)
    expect(expense.items[0]?.description).toBe('本页未保存的费用说明')
    vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({
      draftId: server.draft.id, revision: server.draft.revision + 1, items: [activeFile],
    })
    materials.vm.$emit('refresh-material-status')
    await flushPromises()
    expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('核对最新报销内容')
    expect(expense.items[0]?.description).toBe('本页未保存的费用说明')
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true])('defers a newer material revision while a fee editor is open, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, true, mobile)
    await vi.advanceTimersByTimeAsync(650)
    if (mobile) await wrapper.findAll('.mobile-step-nav button')[2]!.trigger('click')
    drafts.pendingUploads = [{ id: 'pending', name: '演示材料.pdf', status: 'WRITING' }]
    await nextTick()
    const refreshed = deferred<Awaited<ReturnType<typeof listReimbursementDraftFiles>>>()
    vi.mocked(listReimbursementDraftFiles).mockReturnValueOnce(refreshed.promise)
    await visibleButton(wrapper, '刷新材料状态').trigger('click')
    const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
    await row.get('[data-testid="edit-expense-item"]').trigger('click')
    const editor = wrapper.get('.el-dialog textarea')
    await editor.setValue('刷新期间填写的费用说明')

    server.draft = { ...server.draft, revision: server.draft.revision + 1 }
    refreshed.resolve({ draftId: server.draft.id, revision: server.draft.revision, items: server.files })
    await flushPromises()
    expect(wrapper.get<HTMLTextAreaElement>('.el-dialog textarea').element.value).toBe('刷新期间填写的费用说明')
    expect(drafts.currentDraft?.revision).toBe(server.draft.revision - 1)
    await visibleButton(wrapper, '保存').trigger('click')
    await flushPromises()
    await vi.advanceTimersByTimeAsync(650)
    expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('核对最新报销内容')
    expect(expense.items[0]?.description).toBe('刷新期间填写的费用说明')
    expect(server.draft.input.items[0]?.description).not.toBe('刷新期间填写的费用说明')
    wrapper.unmount()
  })

  it.each([false, true])('reads a newer revision when background OCR finishes, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    server.files = [{ ...activeFile, ocrStatus: 'RUNNING' }]
    const { wrapper, drafts } = await mountView(undefined, true, mobile)
    await vi.advanceTimersByTimeAsync(650)
    server.draft = { ...server.draft, revision: server.draft.revision + 1 }
    server.files = [{ ...activeFile, ocrStatus: 'COMPLETE' }]

    await vi.advanceTimersByTimeAsync(2500)
    await flushPromises()
    expect(drafts.currentDraft?.revision).toBe(server.draft.revision)
    expect(drafts.files[0]?.ocrStatus).toBe('COMPLETE')
    expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('asks a non-administrator to contact an administrator when OA confirmation is required, mobile=%s', async (mobile) => {
    const { wrapper, drafts } = await mountView((auth) => { auth.session!.isAdmin = false }, false, mobile)
    drafts.reimbursementOptionsError = 'OA 表单需要确认'
    drafts.reimbursementOptionsErrorCode = 'OA_TEMPLATE_CONFIRMATION_REQUIRED'
    await nextTick()
    expect(wrapper.text()).toContain('请联系管理员确认 OA 表单')
    expect(wrapper.findAll('button').some((button) => button.text() === '前往系统设置确认表单')).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('makes invalid accounting options actionable from the review step, mobile=%s', async (mobile) => {
    server.draft = makeDraft({
      input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
    })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    await openReviewStep(wrapper, mobile)
    drafts.reimbursementOptions = { ...options, budgetCodeOptions: [] }
    await nextTick()
    const recovery = wrapper.get('[data-testid="accounting-options-recovery"]')
    expect(recovery.isVisible()).toBe(true)
    expect(visibleButton(wrapper, '提交 OA').attributes()).toHaveProperty('disabled')
    await recovery.get('button').trigger('click')
    await flushPromises()
    expect(getOaReimbursementOptions).toHaveBeenCalledTimes(2)
    if (mobile) expect(wrapper.get('[data-testid="mobile-approval-step"]').isVisible()).toBe(true)
    wrapper.unmount()
  })

  it('restores completed OA without another POST and lets the employee start another reimbursement', async () => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z' })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'SUBMITTED', statusVersion: 8, processInstanceId: 'oa-process-1',
      businessId: 'OA-20260904001', approvalUrl: 'dingtalk://dingtalkclient/action/openapp?process=oa-process-1',
      pollAfterMs: 0, submittedAt: '2026-09-04T00:03:00Z',
    }))
    const { wrapper, drafts } = await mountView()
    expect(getOaReimbursementSubmissionForDraft).toHaveBeenCalledWith('draft-1', { signal: expect.any(AbortSignal) })
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('OA-20260904001')
    expect(wrapper.get('[data-testid="approval-link"]').attributes('href')).toContain('oa-process-1')
    expect(wrapper.find('[data-testid="autosave-status"]').exists()).toBe(false)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(wrapper.findComponent(ExpenseItemsCardStub).isVisible()).toBe(true)
    expect(wrapper.find('[data-testid="reimbursement-basics-card"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('查看上笔明细')
    expect(wrapper.get('.submitted-receipt').text()).toContain('¥44.89')
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('draft-created')
    expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('restores a locked OA submission even when the current template options are unavailable', async () => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z' })
    vi.mocked(getOaReimbursementOptions).mockRejectedValue(new Error('当前 OA 模板尚未确认'))
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'SUBMITTED', statusVersion: 8, processInstanceId: 'oa-process-1',
      businessId: 'OA-20260904001', approvalUrl: 'dingtalk://approval/oa-process-1',
      pollAfterMs: 0, submittedAt: '2026-09-04T00:03:00Z',
    }))

    const { wrapper } = await mountView()

    expect(getOaReimbursementSubmissionForDraft).toHaveBeenCalledWith(
      'draft-1', { signal: expect.any(AbortSignal) },
    )
    expect(wrapper.text()).toContain('OA-20260904001')
    expect(wrapper.get('[data-testid="approval-link"]').attributes('href')).toContain('oa-process-1')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(calculateTotals).not.toHaveBeenCalled()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('hides the unsupported OA deep link in the mobile presentation', async () => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z' })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'SUBMITTED', statusVersion: 8, processInstanceId: 'oa-process-1',
      businessId: 'OA-20260904001', approvalUrl: 'dingtalk://dingtalkclient/action/openapp?process=oa-process-1',
      pollAfterMs: 0, submittedAt: '2026-09-04T00:03:00Z',
    }))

    const { wrapper } = await mountView(undefined, false, true)

    expect(wrapper.text()).toContain('OA-20260904001')
    expect(wrapper.find('[data-testid="approval-link"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('打开钉钉 OA')
    expect(wrapper.find('[data-testid="mobile-review-step"]').exists()).toBe(false)
    expect(wrapper.find('.mobile-step-nav').exists()).toBe(false)
    expect(wrapper.findComponent(ExpenseItemsCardStub).isVisible()).toBe(true)
    expect(visibleButton(wrapper, '新开一笔').isVisible()).toBe(true)

    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()

    expect(wrapper.get('[data-testid="mobile-approval-step"]').isVisible()).toBe(true)
    expect(wrapper.findAll('.mobile-step-nav button')[0]!.attributes('aria-current')).toBe('step')
    wrapper.unmount()
  })

  it.each([false, true])('directs the employee to DingTalk when the approval instance is unknown, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'MANUAL_REVIEW', statusVersion: 6, pollAfterMs: 0,
      error: { code: 'OA_CREATE_OUTCOME_UNKNOWN', message: '审批创建结果需要核验', requestId: 'oa-synthetic-ref' },
    }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      const panel = wrapper.get('[data-testid="submission-status"]')
      expect(panel.text()).toContain('提交结果待核对')
      expect(panel.text()).toContain('钉钉 OA 的「我发起的」')
      expect(panel.text()).toContain('同一笔费用请等原提交核对完成后再处理')
      expect(panel.text()).toContain('报销其他费用可点右上角「新开一笔」')
      expect(panel.text()).toContain('审批创建结果需要核验')
      expect(panel.find('button[aria-label="复制提交编号"]').exists()).toBe(true)
      expect(panel.find('button[aria-label="复制请求编号"]').exists()).toBe(true)
      expect(panel.text()).not.toContain('刷新提交进度')
      expect(panel.text()).not.toContain('重新核对')
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([
    { mobile: false, processInstanceId: undefined },
    { mobile: true, processInstanceId: undefined },
    { mobile: false, processInstanceId: 'oa-process-1' },
    { mobile: true, processInstanceId: 'oa-process-1' },
  ])('reads a pending OA result on return without resubmitting, %j', async ({ mobile, processInstanceId }) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'MANUAL_REVIEW', statusVersion: 6, pollAfterMs: 0, processInstanceId,
    }))
    vi.mocked(getOaReimbursementSubmission).mockResolvedValue(submissionResult({
      status: 'FAILED_FINAL', statusVersion: 7, pollAfterMs: 0, recoveryAvailability: 'expired',
      error: { code: 'NOT_CREATED', message: '审批未创建', requestId: 'oa-expired-source' },
    }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('提交结果待核对')
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      await flushPromises()
      const panel = wrapper.get('[data-testid="submission-status"]')
      expect(panel.text()).toContain('保留的材料已过期')
      expect(panel.text()).toContain('oa-expired-source')
      expect(panel.text()).not.toContain('保留内容重新处理')
      expect(getOaReimbursementSubmission).toHaveBeenCalledOnce()
      expect(recheckOaReimbursementSubmission).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('can recheck a known OA instance without resubmitting, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'MANUAL_REVIEW', statusVersion: 6, pollAfterMs: 0, processInstanceId: 'oa-process-1',
      error: { code: 'OA_READBACK_MISMATCH', message: '审批回读内容与提交快照不一致', requestId: 'oa-synthetic-ref' },
    }))
    vi.mocked(recheckOaReimbursementSubmission).mockResolvedValue(submissionResult({
      status: 'VERIFYING', statusVersion: 7, processInstanceId: 'oa-process-1', pollAfterMs: 60000,
    }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      expect(wrapper.get('[data-testid="submission-status"]').text()).not.toContain('确认审批未创建后')
      await visibleButton(wrapper, '重新核对（不会重复提交）').trigger('click')
      await flushPromises()
      expect(recheckOaReimbursementSubmission).toHaveBeenCalledWith('submission-1', expect.objectContaining({ signal: expect.any(AbortSignal) }))
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows OA reconciliation quota and reference before and after deadline, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    const requestId = 'oa-synthetic-quota-ref'
    const quota = '钉钉企业 API 调用额度已用尽'
    const waitingMessage = `${quota}。审批创建结果仍在核对，请管理员检查额度。额度恢复后系统将继续核对`
    const manualMessage = `${quota}。安全核对期已结束，请联系管理员核对审批结果`
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'RECONCILING', statusVersion: 5,
      error: { code: 'DINGTALK_API_QUOTA_EXCEEDED', message: waitingMessage, requestId },
    }))
    vi.mocked(getOaReimbursementSubmission).mockResolvedValue(submissionResult({
      status: 'MANUAL_REVIEW', statusVersion: 6,
      error: { code: 'DINGTALK_API_QUOTA_EXCEEDED', message: manualMessage, requestId },
    }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      const waitingPanel = wrapper.get('[data-testid="submission-status"]')
      expect(waitingPanel.text()).toContain(waitingMessage)
      expect(waitingPanel.text()).toContain(`请求编号 ${requestId}`)
      expect(waitingPanel.find('button[aria-label="复制请求编号"]').exists()).toBe(true)
      await visibleButton(wrapper, '刷新提交进度').trigger('click')
      await flushPromises()
      const panel = wrapper.get('[data-testid="submission-status"]')
      expect(panel.text()).toContain(manualMessage)
      expect(panel.text()).toContain(requestId)
      expect(panel.find('button[aria-label="复制请求编号"]').exists()).toBe(true)
      expect(getOaReimbursementSubmission).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('offers a read-only retry after a remembered submission request fails, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    window.sessionStorage.setItem('dingtalk-travel-reimbursement.reimbursement-submissions.v1', JSON.stringify([{
      draftId: server.draft.id, expectedRevision: 4, idempotencyKey: 'e5037db9-3909-4fc7-b846-6661d4cfd6c0',
      submissionId: 'submission-1',
    }]))
    vi.mocked(getOaReimbursementSubmission)
      .mockRejectedValueOnce(new Error('提交读取暂时失败'))
      .mockResolvedValueOnce(submissionResult({ status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0 }))
    const { wrapper } = await mountView(undefined, false, mobile)
    expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('提交读取暂时失败')
    await visibleButton(wrapper, '重新查找提交记录').trigger('click')
    await flushPromises()
    expect(visibleButton(wrapper, '新开一笔').isVisible()).toBe(true)
    expect(getOaReimbursementSubmission).toHaveBeenCalledTimes(2)
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('shows successful submissions and returns to the original draft, mobile=%s', async (mobile) => {
    server.draft.input = canonicalNoSubsidyInput()
    const submitted = makeDraft({ id: 'older-submission', status: 'LOCKED', revision: 5 })
    vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
      { id: submitted.id, lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 1, totalAmount: '1280.50', budgetLabel: 'DEMO-001 · 合成项目' },
    ])
    vi.mocked(getReimbursementDraft).mockImplementation(async (id) => id === submitted.id ? submitted : server.draft)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id) => id === submitted.id
      ? { draftId: id, revision: submitted.revision, items: [] }
      : { draftId: id, revision: server.draft.revision, items: [activeFile] })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      draftId: submitted.id, status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
    }))
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const originalId = server.draft.id
    expense.items[0]!.description = '查看记录前编辑的费用'
    await nextTick()
    if (mobile) await wrapper.findAll('.mobile-step-nav button')[2]!.trigger('click')
    expect(listReimbursementSubmissionHistory).not.toHaveBeenCalled()
    await openHistoryDialog(wrapper)
    await flushPromises()
    expect(wrapper.text()).toContain('本人最近 10 笔成功提交的报销')
    const list = wrapper.get('[data-testid="reimbursement-history"]')
    expect(list.text()).toContain('¥1280.50')
    expect(list.text()).toContain('DEMO-001 · 合成项目')
    expect(list.text()).not.toContain('草稿')
    expect(list.text()).not.toContain('已过期')
    expect(list.findAll('button')).toHaveLength(1)
    await visibleButton(wrapper, '查看明细').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(submitted.id)
    expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('审批已成功发起')
    expect(wrapper.get('#page-title').text()).toBe('差旅报销详情')
    expect(wrapper.find('[aria-label="报销类型"]').exists()).toBe(false)
    expect(visibleButton(wrapper, '返回当前报销').element.closest('.hero-meta')).not.toBeNull()
    expect(wrapper.text()).not.toContain('再报销一笔')
    expect(wrapper.text()).not.toContain('重新填写')
    await visibleButton(wrapper, '返回当前报销').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(originalId)
    expect(wrapper.find('[aria-label="报销类型"]').exists()).toBe(true)
    expect(expense.items[0]?.description).toBe('查看记录前编辑的费用')
    expect(drafts.files).toEqual([activeFile])
    if (mobile) expect(wrapper.findAll('.mobile-step-nav button')[2]!.attributes('aria-current')).toBe('step')
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('allows retrying the history list and explains an empty result, mobile=%s', async (mobile) => {
    const retry = deferred<Awaited<ReturnType<typeof listReimbursementSubmissionHistory>>>()
    vi.mocked(listReimbursementSubmissionHistory).mockRejectedValueOnce(new Error('记录读取失败')).mockReturnValueOnce(retry.promise)
    const { wrapper } = await mountView(undefined, false, mobile)
    await openHistoryDialog(wrapper)
    await flushPromises()
    await visibleButton(wrapper, '重新加载记录').trigger('click')
    expect(wrapper.text()).toContain('记录读取失败')
    expect(visibleButton(wrapper, '重新加载记录').attributes('aria-busy')).toBe('true')
    retry.resolve([])
    await flushPromises()
    expect(wrapper.text()).toContain('暂无成功提交 OA 的报销记录')
    expect(wrapper.find('.history-caption').exists()).toBe(false)
    expect(listReimbursementSubmissionHistory).toHaveBeenCalledTimes(2)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('keeps open editor inputs ahead of history, mobile=%s', async (mobile) => {
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper } = await mountView(undefined, true, mobile)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button')[2]!.trigger('click')
      await openHistoryDialog(wrapper)
      await flushPromises()
      const history = wrapper.findAllComponents({ name: mobile ? 'ElDrawer' : 'ElDialog' })
        .find(overlay => overlay.props('title') === '报销记录')!
      expect(history.props('modelValue')).toBe(true)
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
      await row.get('[data-testid="edit-expense-item"]').trigger('click')
      const description = wrapper.get<HTMLTextAreaElement>('.expense-item-editor textarea')
      await description.setValue('合成未保存的说明')
      expect(history.props('modelValue')).toBe(false)
      expect(visibleButton(wrapper, '报销记录').element.disabled).toBe(true)
      expect(description.element.value).toBe('合成未保存的说明')
      await visibleButton(wrapper, '取消').trigger('click')
      await flushPromises()
      expect(history.props('modelValue')).toBe(false)
      expect(visibleButton(wrapper, '报销记录').element.disabled).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('ignores a closed history request after reopening the list, mobile=%s', async mobile => {
    const stale = deferred<Awaited<ReturnType<typeof listReimbursementSubmissionHistory>>>()
    const current = { id: 'newer-submission', budgetLabel: '合成新记录', lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 1 }
    const list = vi.mocked(listReimbursementSubmissionHistory)
    list.mockReturnValueOnce(stale.promise).mockResolvedValueOnce([current])
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      await openHistoryDialog(wrapper)
      const firstSignal = list.mock.calls[0]?.[0]?.signal
      const history = wrapper.findAllComponents({ name: mobile ? 'ElDrawer' : 'ElDialog' })
        .find(overlay => overlay.props('title') === '报销记录')!
      history.vm.$emit('update:modelValue', false)
      await flushPromises()
      expect(firstSignal?.aborted).toBe(true)
      await openHistoryDialog(wrapper)
      await flushPromises()
      const records = wrapper.get('[data-testid="reimbursement-history"]')
      expect(records.text()).toContain(current.budgetLabel)
      stale.resolve([{ ...current, id: 'older-submission', budgetLabel: '合成旧记录' }])
      await flushPromises()
      expect(records.text()).toContain(current.budgetLabel)
      expect(records.text()).not.toContain('合成旧记录')
      expect(list).toHaveBeenCalledTimes(2)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('opens personal history before selecting a department, mobile=%s', async (mobile) => {
    const department = { id: '200', name: '历史项目部' }
    const historical = makeDraft({ id: 'historical-general', kind: 'general', department, status: 'LOCKED' })
    const entry = { id: historical.id, kind: 'general' as const, department, lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 0 }
    vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
      entry, ...Array.from({ length: 9 }, (_, i) => ({ ...entry, id: `recent-history-${i}` })),
    ])
    vi.mocked(getReimbursementDraft).mockResolvedValue(historical)
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({ draftId: historical.id, revision: historical.revision, items: [] })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ draftId: historical.id, status: 'SUBMITTED' }))
    const { wrapper, drafts } = await mountView(auth => {
      auth.session = { ...auth.session!, departments: [auth.session!.departments[0]!, department], selectedDepartment: null }
      auth.status = 'department_required'
    }, false, mobile)
    try {
      const start = visibleButton(wrapper, '新开一笔')
      expect(start.attributes('disabled')).toBeUndefined()
      await start.trigger('click')
      expect(wrapper.get('[data-testid="reimbursement-department-gate"]').element).toBe(document.activeElement)
      await openHistoryDialog(wrapper)
      await flushPromises()
      expect(wrapper.get('[data-testid="reimbursement-history"]').findAll('li')).toHaveLength(10)
      expect(wrapper.find('[aria-label="报销记录分页"]').exists()).toBe(false)
      expect(listReimbursementSubmissionHistory).toHaveBeenLastCalledWith({ signal: expect.any(AbortSignal) })
      expect(wrapper.get('[data-testid="reimbursement-history"]').text()).toContain('普通费用报销 · 历史项目部')
      await visibleButton(wrapper, '查看明细').trigger('click')
      await flushPromises()
      expect(getReimbursementDraft).toHaveBeenCalledWith(historical.id, expect.objectContaining({ history: true }))
      expect(wrapper.get('#page-title').text()).toBe('普通费用报销详情')
      expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('历史项目部')
      expect(wrapper.get('[data-testid="submission-status"]').text()).not.toContain('出差补助')
      useReimbursementSubmissionStore().oaSubmissionEnabled = false
      await nextTick()
      expect(wrapper.text()).not.toContain('请保留本次提交并稍后核对')
      await visibleButton(wrapper, '返回当前报销').trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-testid="reimbursement-department-gate"]').exists()).toBe(true)
      expect(drafts.currentDraft).toBeNull()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('lists OA attachments inside the totals card, mobile=%s', async (mobile) => {
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile, true)
    await openReviewStep(wrapper, mobile)
    const review = wrapper.get('[data-testid="mobile-review-step"]')
    const summary = review.get('.summary-card')
    expect(summary.find('.totals-grid').exists()).toBe(true)
    const attachments = summary.get('[data-testid="submission-attachments"]')
    expect(attachments.findAll('li').map((row) => row.text())).toEqual(['票据汇总.pdf', '报销单.xlsx'])
    expect(attachments.text()).not.toContain('行程单')
    expect(review.findAll('.content-card')).toHaveLength(1)
    expect(visibleButton(wrapper, '提交 OA').isVisible()).toBe(true)
    drafts.files = []
    await nextTick()
    expect(attachments.findAll('li')).toHaveLength(0)
    expect(attachments.text()).toContain('请先上传报销材料')
    const items = [...expense.items]
    expense.items = []
    await nextTick()
    expect(summary.find('[data-testid="submission-attachments"]').exists()).toBe(false)
    expense.items = items
    await nextTick()
    expect(summary.get('[data-testid="submission-attachments"]').text()).toContain('预览报销单')
    wrapper.unmount()
  })

  it.each([false, true])('resumes a saved draft with its materials after returning from the current submission, mobile=%s', async (mobile) => {
    const editable = makeDraft({ id: 'editable-draft', revision: 4, input: canonicalNoSubsidyInput() })
    const submitted = makeDraft({ id: 'older-submission', status: 'LOCKED', revision: 5 })
    const pendingUpload = { id: 'upload-1', name: '演示材料.pdf', status: 'WRITING' } as const
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [submitted], total: 1 })
    vi.mocked(getReimbursementDraft).mockImplementation(async (id) => id === submitted.id ? submitted : editable)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id) => id === submitted.id
      ? { draftId: id, revision: submitted.revision, items: [] }
      : { draftId: id, revision: editable.revision, items: [activeFile], pendingUploads: [pendingUpload] })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      draftId: submitted.id, status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
    }))
    const opened = deferred<ReimbursementDraft>()
    vi.mocked(createReimbursementDraft).mockReturnValueOnce(opened.promise)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    expect(drafts.currentDraft?.id).toBe(submitted.id)
    const resume = visibleButton(wrapper, '新开一笔')
    await Promise.all([resume.trigger('click'), resume.trigger('click')])
    opened.resolve(editable)
    await flushPromises()
    expect(createReimbursementDraft).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ items: [] }), { signal: expect.any(AbortSignal), reuseExisting: true, replaceCurrent: { id: submitted.id, revision: submitted.revision }, expectedDepartment: { id: '100', name: '测试部门' } },
    )
    expect(drafts.currentDraft?.id).toBe(editable.id)
    expect(drafts.currentDraft?.revision).toBe(editable.revision)
    expect(drafts.files).toEqual([activeFile])
    expect(drafts.pendingUploads).toEqual([pendingUpload])
    expect(expense.items).toHaveLength(1)
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => ['load', 'save'].map(when => ({ mobile, when }))))(
    'disables both attachment previews when a draft expires on $when, mobile=$mobile', async ({ mobile, when }) => {
      vi.useFakeTimers()
      server.draft = makeDraft({ status: when === 'load' ? 'EXPIRED' : 'DRAFT', input: canonicalNoSubsidyInput() })
      const { wrapper, expense } = await mountView(undefined, false, mobile, true)
      try {
        await openReviewStep(wrapper, mobile)
        if (when === 'save') {
          vi.mocked(updateReimbursementDraft).mockRejectedValueOnce({
            isAxiosError: true, response: { status: 409, data: {
              error: { code: 'REIMBURSEMENT_DRAFT_EXPIRED', message: '本次填写内容已过期' },
            } },
          })
          expense.items[0]!.description = '保存前修改的费用说明'
          await vi.advanceTimersByTimeAsync(650)
          await flushPromises()
          expect(updateReimbursementDraft).toHaveBeenCalledOnce()
        }
        const excel = mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'
        for (const id of [excel, 'bundle-preview-button']) {
          const button = wrapper.get<HTMLButtonElement>(`[data-testid="${id}"]`)
          expect(button.element.disabled).toBe(true)
          expect(wrapper.get(`[id="${button.attributes('aria-describedby')}"]`).text()).toContain('已过期')
        }
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('replaces expired material recovery with an actionable new form, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft = makeDraft({ status: 'EXPIRED', recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      expect(wrapper.text()).toContain('本次填写内容已过期')
      expect(wrapper.text()).not.toContain('材料尚在恢复')
      expect(wrapper.findAll('button').some((button) => button.text().trim() === '继续恢复材料')).toBe(false)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('过期')
      vi.mocked(getReimbursementDraft).mockClear()
      await vi.advanceTimersByTimeAsync(9000)
      expect(getReimbursementDraft).not.toHaveBeenCalled()
      await visibleButton(wrapper, '重新填写').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('draft-created')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(recoverReimbursementDraft).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('stops polling when material recovery expires on the server, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      expect(visibleButton(wrapper, '继续恢复材料').isVisible()).toBe(true)
      server.draft = { ...server.draft, status: 'EXPIRED' }
      vi.mocked(getReimbursementDraft).mockClear()
      await vi.advanceTimersByTimeAsync(3000)
      await flushPromises()
      expect(wrapper.text()).toContain('本次填写内容已过期')
      expect(wrapper.text()).not.toContain('材料尚在恢复')
      expect(visibleButton(wrapper, '重新填写').attributes('disabled')).toBeUndefined()
      expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('过期')
      expect(getReimbursementDraft).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(9000)
      expect(getReimbursementDraft).toHaveBeenCalledOnce()
      expect(recoverReimbursementDraft).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows expiration when continuing material recovery is rejected as expired, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    vi.mocked(recoverReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('保留的材料已过期，请新开报销'), {
      isAxiosError: true, response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_EXPIRED', message: '保留的材料已过期，请新开报销' } } },
    }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      await visibleButton(wrapper, '继续恢复材料').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('本次填写内容已过期')
      expect(wrapper.text()).not.toContain('材料尚在恢复')
      expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeUndefined()
      vi.mocked(getReimbursementDraft).mockClear()
      await vi.advanceTimersByTimeAsync(9000)
      expect(getReimbursementDraft).not.toHaveBeenCalled()
      expect(recoverReimbursementDraft).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('removes definitive recovery after the source materials expire, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'FAILED_FINAL', statusVersion: 6, pollAfterMs: 0,
    }))
    vi.mocked(recoverReimbursementDraft).mockRejectedValueOnce({
      isAxiosError: true, response: { status: 409, data: {
        error: { code: 'REIMBURSEMENT_DRAFT_EXPIRED', message: '保留的材料已过期，请新开报销并重新上传材料' },
        requestId: 'synthetic-recovery-expired',
      } },
    })
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      await visibleButton(wrapper, '保留内容重新处理').trigger('click')
      await flushPromises()
      const notice = wrapper.get('[data-attention-target="workspace"].actionable-alert')
      expect(notice.text()).toContain('保留的材料已过期')
      expect(notice.get('.request-reference').text()).toContain('synthetic-recovery-expired')
      expect(wrapper.findAll('button').some(button => button.text() === '保留内容重新处理')).toBe(false)
      expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeUndefined()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('does not resume material recovery after expiration during its source lookup, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      const source = deferred<ReimbursementDraft>()
      vi.mocked(getReimbursementDraft).mockReturnValueOnce(source.promise)
      await visibleButton(wrapper, '继续恢复材料').trigger('click')
      drafts.currentDraft = { ...drafts.currentDraft!, status: 'EXPIRED' }
      source.resolve(makeDraft({ id: 'failed-source', status: 'LOCKED' }))
      await flushPromises()
      expect(wrapper.text()).toContain('本次填写内容已过期')
      expect(wrapper.text()).not.toContain('材料尚在恢复')
      expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeUndefined()
      expect(recoverReimbursementDraft).not.toHaveBeenCalled()
      vi.mocked(getReimbursementDraft).mockClear()
      await vi.advanceTimersByTimeAsync(9000)
      expect(getReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('stops waiting when cleanup removed a pending recovery and can prepare one new form, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    try {
      const unavailable = Object.assign(new Error('报销记录不存在'), {
        isAxiosError: true, response: { status: 404, data: { error: { code: 'REIMBURSEMENT_DRAFT_NOT_FOUND', message: '报销记录不存在' } } },
      })
      vi.mocked(getReimbursementDraft).mockClear()
      vi.mocked(getReimbursementDraft).mockRejectedValueOnce(unavailable)
      const scroll = observeScrollIntoView()
      await vi.advanceTimersByTimeAsync(9000)
      await flushPromises()
      expect(getReimbursementDraft).toHaveBeenCalledOnce()
      expect(scroll).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('当前报销记录已不可用')
      expect(wrapper.text()).not.toContain('材料尚在恢复')
      expect(wrapper.text()).not.toContain('本次填写内容已过期')
      expect(expense.items[0]!.description).toBe('机场至酒店')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('不可用')
      expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeUndefined()
      expect(recoverReimbursementDraft).not.toHaveBeenCalled()
      vi.mocked(createReimbursementDraft).mockRejectedValueOnce(unavailable)
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
      await visibleButton(wrapper, '新开一笔').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('draft-created')
      expect(wrapper.text()).not.toContain('当前报销记录已不可用')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(expense.items).toEqual([])
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps recovery retryable after a transient status-read timeout, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(getReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('读取超时'), { code: 'ECONNABORTED' }))
      await vi.advanceTimersByTimeAsync(3000)
      expect(wrapper.text()).not.toContain('当前报销记录已不可用')
      expect(visibleButton(wrapper, '继续恢复材料').isVisible()).toBe(true)
      server.draft = { ...server.draft, recoveryPending: false, revision: 2 }
      await vi.advanceTimersByTimeAsync(3000)
      await flushPromises()
      expect(drafts.currentDraft?.recoveryPending).toBe(false)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(recoverReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('stops recovery when its source record is no longer available, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(getReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('报销记录不存在'), {
        isAxiosError: true, response: { status: 404, data: { error: { code: 'REIMBURSEMENT_DRAFT_NOT_FOUND', message: '报销记录不存在' } } },
      }))
      await visibleButton(wrapper, '继续恢复材料').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('当前报销记录已不可用')
      expect(wrapper.text()).not.toContain('材料尚在恢复')
      expect(expense.items[0]!.description).toBe('机场至酒店')
      expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeUndefined()
      vi.mocked(getReimbursementDraft).mockClear()
      await vi.advanceTimersByTimeAsync(9000)
      expect(getReimbursementDraft).not.toHaveBeenCalled()
      expect(recoverReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['missing', 'expired'].map((reply) => ({ mobile, reply }))))('ignores an old recovery poll after returning to the same account and draft ($reply), mobile=$mobile', async ({ mobile, reply }) => {
    vi.useFakeTimers()
    server.draft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    const original = structuredClone(server.draft)
    let authority!: ReturnType<typeof useAuthStore>
    const { wrapper, drafts } = await mountView((auth) => { authority = auth }, false, mobile)
    try {
      const old = deferred<ReimbursementDraft>()
      vi.mocked(getReimbursementDraft).mockReturnValueOnce(old.promise)
      await vi.advanceTimersByTimeAsync(3000)
      server.draft = makeDraft({ id: 'next-account-draft', input: canonicalNoSubsidyInput() })
      authority.session!.user.userId = 'next-account'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('next-account-draft')
      server.draft = original
      authority.session!.user.userId = 'synthetic-user'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(original.id)
      if (reply === 'missing') old.reject(Object.assign(new Error('旧会话的记录不存在'), {
        isAxiosError: true, response: { status: 404, data: { error: { code: 'REIMBURSEMENT_DRAFT_NOT_FOUND' } } },
      }))
      else old.resolve({ ...original, status: 'EXPIRED' })
      await flushPromises()
      expect(wrapper.text()).not.toContain('当前报销记录已不可用')
      expect(wrapper.text()).not.toContain('本次填写内容已过期')
      expect(visibleButton(wrapper, '继续恢复材料').isVisible()).toBe(true)
      vi.mocked(getReimbursementDraft).mockClear()
      await vi.advanceTimersByTimeAsync(3000)
      expect(getReimbursementDraft).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['background', 'immediate', 'preserve-other-error'].map((completion) => ({ mobile, completion }))))('clears only the resolved recovery error ($completion), mobile=$mobile', async ({ mobile, completion }) => {
    vi.useFakeTimers()
    server.draft = makeDraft({ status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 }))
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [server.draft], total: 1 }))
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    const timeout = '合成：恢复请求响应超时'
    try {
      vi.mocked(recoverReimbursementDraft).mockImplementationOnce(async () => {
        server.draft = makeDraft({ id: 'pending-copy', recoverySourceDraftId: 'draft-1', recoveryPending: completion !== 'immediate', input: canonicalNoSubsidyInput() })
        throw new Error(timeout)
      })
      await visibleButton(wrapper, '保留内容重新处理').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('pending-copy')
      if (completion !== 'immediate') {
        expect(wrapper.text()).toContain(timeout)
        if (completion === 'preserve-other-error') {
          vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
          vi.mocked(createReimbursementDraft).mockRejectedValueOnce(new Error(timeout))
          await visibleButton(wrapper, '新开一笔').trigger('click')
          await flushPromises()
          expect(drafts.currentDraft?.id).toBe('pending-copy')
        }
        server.draft = { ...server.draft, recoveryPending: false, revision: 2 }
        await vi.advanceTimersByTimeAsync(3000)
        await flushPromises()
      }
      expect(drafts.currentDraft?.recoveryPending).toBe(false)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      if (completion === 'preserve-other-error') expect(wrapper.text()).toContain(timeout)
      else {
        expect(wrapper.text()).not.toContain(timeout)
        expect(wrapper.find('[data-testid="reimbursement-attention"]').exists()).toBe(false)
      }
      expect(recoverReimbursementDraft).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('refreshes a recovery completed in another page, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('材料恢复完成')
    server.draft = { ...server.draft, recoveryPending: false, revision: 2,
      input: { ...server.draft.input, items: server.draft.input.items.map((item) => ({ ...item, description: '另一页恢复后保存的内容' })) } }
    await vi.advanceTimersByTimeAsync(3000)
    await flushPromises()
    expect(drafts.currentDraft?.recoveryPending).toBe(false)
    expect(expense.items[0]!.description).toBe('另一页恢复后保存的内容')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(recoverReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('opens the existing submission when a recovered form was submitted in another page, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockImplementation(async (id) => submissionResult({
      draftId: id, status: id === 'already-recovered' ? 'SUBMITTED' : 'FAILED_FINAL', pollAfterMs: 0,
    }))
    vi.mocked(recoverReimbursementDraft).mockImplementationOnce(async () => {
      server.draft = makeDraft({ id: 'already-recovered', status: 'LOCKED', revision: 5, recoverySourceDraftId: 'draft-1' })
      return server.draft
    })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    await visibleButton(wrapper, '保留内容重新处理').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('already-recovered')
    expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('审批已成功发起')
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('restores a definitive failure with its saved contents, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z' })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'FAILED_FINAL', statusVersion: 8,
      error: { code: 'OA_CREATE_REJECTED', message: '钉钉拒绝发起审批', requestId: 'synthetic-final-failure' }, pollAfterMs: 0,
    }))
    const failedDraft = server.draft
    const failedFiles = [...server.files]
    vi.mocked(recoverReimbursementDraft).mockImplementationOnce(async () => {
      server.draft = makeDraft({ id: 'draft-recovered', revision: 2, recoverySourceDraftId: failedDraft.id })
      return server.draft
    })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    const panel = wrapper.get('[data-testid="submission-status"]')
    expect(panel.get('.el-alert__title').text()).toContain('审批未发起')
    expect(panel.text()).toContain('钉钉拒绝发起审批')
    expect(panel.find('.el-alert--error').exists()).toBe(true)
    expect(panel.get('.request-reference').text()).toContain('synthetic-final-failure')
    expect(panel.get('.el-alert__description').findAll('button').map((button) => button.text()))
      .toEqual(['保留内容重新处理'])
    expect(visibleButton(wrapper, '保留内容重新处理').classes()).toContain('el-button--primary')
    expect(visibleButton(wrapper, '新开一笔').classes()).not.toContain('el-button--primary')
    expect(wrapper.get('.hero-links').element.contains(visibleButton(wrapper, '新开一笔').element)).toBe(true)
    expect(wrapper.get('.hero-links').findAll('button, a').at(-1)!.text()).toBe('新开一笔')
    expect(wrapper.find('.new-reimbursement-action').exists()).toBe(false)
    expect(wrapper.find('[data-testid="approval-link"]').exists()).toBe(false)
    expect(wrapper.find('.editor-fieldset').attributes()).toHaveProperty('disabled')
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    await visibleButton(wrapper, '保留内容重新处理').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('draft-recovered')
    expect(drafts.currentDraft?.input.items).toEqual(failedDraft.input.items)
    expect(drafts.files).toEqual(failedFiles)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(failedDraft.status).toBe('LOCKED')
    expect(failedDraft.input.items).toEqual(baseInput.items)
    expect(failedFiles).toEqual([activeFile])
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).flatMap(kind =>
    (['lost-save', 'review'] as const).flatMap(stage => (['same', 'id', 'name'] as const).map(change =>
      ({ mobile, kind, stage, change }))))))(
    'rechecks the confirmed department after $stage, kind=$kind mobile=$mobile change=$change',
    async ({ mobile, kind, stage, change }) => {
      const first = { id: '100', name: '确认时的合成部门' }
      const nextDepartment = change === 'id' ? { id: '200', name: '另一页更正后的合成部门' }
        : change === 'name' ? { id: first.id, name: '另一页更正后的合成名称' } : first
      const input = canonicalNoSubsidyInput()
      input.accountingSourceVerified = true
      if (kind === 'general') {
        delete input.editingState
        input.items[0]!.subjectValue = 'synthetic-local'
        vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [], subjectOptions: [
          { value: 'synthetic-local', label: '交通费', categoryId: 'local_transport', key: null },
        ] })
      }
      server.draft = makeDraft({ kind, department: first, input, relatedApprovalCount: kind === 'travel' ? 1 : 0,
        relatedApprovals: kind === 'travel' ? [{ ...linkedApproval, originatorDepartmentId: 'synthetic-removed-department' }] : [] })
      vi.mocked(getReimbursementDraft).mockImplementation(async () => structuredClone(server.draft))
      vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, value) => {
        server.draft = { ...server.draft, revision: revision + 1,
          input: { ...structuredClone(value), accountingSourceVerified: true } }
        if (stage === 'lost-save') {
          if (change !== 'same') server.draft = { ...server.draft, revision: server.draft.revision + 1, department: nextDepartment }
          throw new Error('合成保存响应丢失')
        }
        return structuredClone(server.draft)
      })
      let reviewCalls = 0
      vi.mocked(markReimbursementDraftReviewReady).mockImplementation(async (_id, revision) => {
        server.draft = { ...server.draft, status: 'REVIEW_READY', revision: revision + 1 }
        if (stage === 'review' && reviewCalls++ === 0 && change !== 'same') {
          server.draft = { ...server.draft, revision: server.draft.revision + 1, department: nextDepartment }
        }
        return structuredClone(server.draft)
      })
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
      const { wrapper, drafts, expense } = await mountView(auth => {
        auth.session = kind === 'travel'
          ? { ...sessions.delegated, departments: [first, { id: '200', name: '第二部门' }], selectedDepartment: first }
          : { ...sessions.personal, departments: [first, { id: '200', name: '第二部门' }], selectedDepartment: first }
        useReimbursementDraftStore().reimbursementKind = kind
      }, false, mobile)
      try {
        const originalFileIds = drafts.files.map(file => file.id)
        expense.items[0]!.description = '确认前尚未保存的合成说明'
        await nextTick(); await openReviewStep(wrapper, mobile)
        expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeUndefined()
        await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
        expect(confirm).toHaveBeenCalledTimes(1)
        if (kind === 'travel') expect(confirm.mock.calls[0]![0]).toContain(first.name)
        expect(updateReimbursementDraft).toHaveBeenCalledTimes(1)
        if (change === 'same') {
          expect(submitOaReimbursement).toHaveBeenCalledTimes(1)
        } else {
          expect(submitOaReimbursement).not.toHaveBeenCalled()
          if (stage === 'lost-save') expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled()
          expect(drafts.currentDraft?.department).toEqual(nextDepartment)
          expect(wrapper.text()).toContain('报销部门已更新，请核对后重新提交')
          expect(expense.items[0]?.description).toBe('确认前尚未保存的合成说明')
          expect(drafts.files.map(file => file.id)).toEqual(originalFileIds)
          await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
          expect(confirm).toHaveBeenCalledTimes(2)
          if (kind === 'travel') expect(confirm.mock.calls[1]![0]).toContain(nextDepartment.name)
          expect(submitOaReimbursement).toHaveBeenCalledTimes(1)
          expect(updateReimbursementDraft).toHaveBeenCalledTimes(1)
        }
        expect(useAuthStore().session?.selectedDepartment).toEqual(first)
        expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap((mobile) => ['pending', 'expired'].flatMap((state) =>
    ['missingEditingState', 'legacyClockTimes'].flatMap((format) =>
      ['settings', 'history'].map((destination) => ({ mobile, state, format, destination }))),
  )))('opens $destination from saved readonly $state/$format without saving normalization, mobile=$mobile', async ({ mobile, state, format, destination }) => {
    const input = canonicalNoSubsidyInput()
    if (format === 'missingEditingState') delete input.editingState
    else {
      const trip = { tripType: 'business' as const, startDate: '2026-09-01', startTime: '08:30', endDate: '2026-09-02', endTime: '19:00' }
      input.trip = trip
      input.editingState = { includeSubsidy: true, trip, trips: [] }
    }
    server.draft = makeDraft({ input, ...(state === 'pending'
      ? { recoverySourceDraftId: 'failed-source', recoveryPending: true } : { status: 'EXPIRED' as const }) })
    const submitted = makeDraft({ id: 'older-submission', status: 'LOCKED', revision: 5 })
    vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
      { id: submitted.id, lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 1 },
    ])
    vi.mocked(getReimbursementDraft).mockImplementation(async (id) => id === submitted.id ? submitted : server.draft)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id) => ({
      draftId: id, revision: id === submitted.id ? submitted.revision : server.draft.revision, items: [],
    }))
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      draftId: submitted.id, status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
    }))
    const { wrapper, router, drafts } = await mountView(undefined, false, mobile)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
    if (destination === 'settings') {
      await router.push(mobile ? '/m/settings' : '/admin/settings')
      expect(router.currentRoute.value.path).toBe(mobile ? '/m/settings' : '/admin/settings')
    } else {
      await openHistoryDialog(wrapper)
      await flushPromises()
      await visibleButton(wrapper, '查看明细').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(submitted.id)
      await visibleButton(wrapper, '返回当前报销').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    }
    expect(confirm).not.toHaveBeenCalled()
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).map(kind => ({ mobile, kind }))))(
    'clears a previous submission while initializing an editable $kind draft, mobile=$mobile', async ({ mobile, kind }) => {
      server.draft = makeDraft({ kind, input: canonicalNoSubsidyInput() })
      const { wrapper, drafts } = await mountView(() => {
        useReimbursementDraftStore().reimbursementKind = kind
        const previous = useReimbursementSubmissionStore()
        previous.activeDraftId = 'synthetic-previous-locked'
        previous.submission = submissionResult({ draftId: 'synthetic-previous-locked', status: 'FAILED_FINAL' })
        previous.idempotencyKey = 'synthetic-previous-key'
      }, false, mobile)
      try {
        const submission = useReimbursementSubmissionStore()
        expect(submission.activeDraftId).toBe(server.draft.id)
        expect(submission.submission).toBeNull()
        expect(submission.idempotencyKey).toBeNull()
        expect(submission.polling).toBe(false)
        expect(drafts.currentDraft?.id).toBe(server.draft.id)
        expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
        expect(getOaReimbursementSubmissionForDraft).not.toHaveBeenCalled()
        expect(submitOaReimbursement).not.toHaveBeenCalled()
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap((mobile) => (
    ['QUEUED', 'UPLOADING', 'FAILED_RETRYABLE', 'MANUAL_REVIEW', 'OA_CREATING', 'RECONCILING', 'VERIFYING'] as const
  ).map((status) => ({ mobile, status }))))(
    'restores unfinished submission on the current page without another reimbursement (%j)',
    async ({ mobile, status }) => {
      server.draft = makeDraft({ status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z' })
      server.draft.template.configVersion = 11
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status }))
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      const panel = wrapper.get('[data-testid="submission-status"]')
      expect(panel.element.contains(visibleButton(wrapper, '新开一笔').element)).toBe(false)
      expect(wrapper.get('.hero-links').element.contains(visibleButton(wrapper, '新开一笔').element)).toBe(true)
      expect(wrapper.get('.hero-links').findAll('button, a').at(-1)!.text()).toBe('新开一笔')
      expect(getOaReimbursementSubmissionForDraft).toHaveBeenCalledWith(server.draft.id, expect.anything())
      expect(listReimbursementSubmissionHistory).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('报销记录')
      expect(wrapper.text()).not.toContain('重新填写')
      expect(wrapper.text()).not.toContain('返回报销')
      expect(wrapper.text()).not.toContain('按新表单重新填写')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      wrapper.unmount()
    },
  )

  it.each([false, true].flatMap((mobile) => ['confirmation', 'review'].map((stage) => ({ mobile, stage }))))(
    'does not continue an old OA $stage after a session roundtrip, mobile=$mobile', async ({ mobile, stage }) => {
      vi.useFakeTimers()
      const confirmation = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
      const review = deferred<ReimbursementDraft>()
      const confirm = vi.spyOn(ElMessageBox, 'confirm')
      if (stage === 'confirmation') confirm.mockReturnValueOnce(confirmation.promise)
      else confirm.mockResolvedValueOnce(undefined as never)
      const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      const currentA = structuredClone(server.draft)
      if (stage === 'review') vi.mocked(markReimbursementDraftReviewReady).mockReturnValueOnce(review.promise)
      if (mobile) await wrapper.findAll('.mobile-step-nav button')[3]!.trigger('click')
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      if (stage === 'review') expect(markReimbursementDraftReviewReady).toHaveBeenCalledOnce()
      const currentB = makeDraft({ id: 'other-department', department: { id: '200', name: '另一部门' }, input: canonicalNoSubsidyInput() })
      const auth = useAuthStore()
      for (const current of [currentB, currentA]) {
        server.draft = current
        vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [current], total: 1 })
        drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
        auth.session!.csrfToken = current.id === currentA.id ? 'synthetic-csrf' : 'synthetic-session-b'
        await flushPromises()
        expect(drafts.currentDraft?.id).toBe(current.id)
      }
      confirmation.resolve(undefined as never)
      review.resolve({ ...currentA, status: 'REVIEW_READY', revision: currentA.revision + 1 })
      await flushPromises()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      if (stage === 'confirmation') expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled()
      expect(drafts.currentDraft?.id).toBe(currentA.id)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      wrapper.unmount()
    },
  )

  it.each([false, true])('offers the current workspace when failed recovery discovers a replacement, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'FAILED_FINAL', statusVersion: 8, pollAfterMs: 0,
    }))
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    const previous = server.draft
    server.draft = makeDraft({ id: 'another-current', input: canonicalNoSubsidyInput() })
    vi.mocked(recoverReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('已放弃这笔报销，请返回当前报销'), {
      isAxiosError: true, response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_REPLACED', message: '已放弃这笔报销，请返回当前报销' } } },
    }))
    await visibleButton(wrapper, '保留内容重新处理').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(previous.id)
    expect(wrapper.findAll('button').some((button) => button.text() === '打开当前报销')).toBe(true)
    expect(wrapper.findAll('button').some((button) => button.text() === '保留内容重新处理')).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => ['cancel', 'restore'].map((choice) => ({ mobile, choice }))))('protects live edits before recovery ($choice), mobile=$mobile', async ({ mobile, choice }) => {
    vi.useFakeTimers()
    vi.mocked(recoverReimbursementDraft).mockReset()
    server.draft = makeDraft({ input: canonicalNoSubsidyInput() })
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(replaceReimbursementRelatedApprovals).mockReturnValueOnce(pending.promise)
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
    if (choice === 'cancel') confirm.mockRejectedValueOnce('cancel')
    else confirm.mockResolvedValueOnce(undefined as never)
    try {
      await wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expense.items[0]!.description = '用户在原页尚未保存的真实说明'
      await nextTick()
      server.draft = makeDraft({
        status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z',
        input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
        relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
      })
      pending.reject(new Error('关联审批保存响应丢失'))
      await flushPromises()
      expect(drafts.currentDraft?.status).toBe('LOCKED')
      expect(drafts.currentDraft?.revision).toBe(5)
      expect(expense.items[0]?.description).toBe('用户在原页尚未保存的真实说明')
      const beforeRecoveryUnload = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(beforeRecoveryUnload)
      expect(beforeRecoveryUnload.defaultPrevented).toBe(true)
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValueOnce(submissionResult({
        status: 'FAILED_FINAL', statusVersion: 8,
        error: { code: 'OA_CREATE_REJECTED', message: '钉钉明确拒绝创建' }, pollAfterMs: 0,
      }))
      await visibleButton(wrapper, '重新查找提交记录').trigger('click')
      await flushPromises()
      expect(expense.items[0]?.description).toBe('用户在原页尚未保存的真实说明')
      vi.mocked(recoverReimbursementDraft).mockImplementationOnce(async (_id, revision) => {
        expect(revision).toBe(server.draft.revision)
        server.draft = makeDraft({
          id: 'recovery-target', recoverySourceDraftId: 'draft-1', revision: 2,
          input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: false },
          relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
        })
        return server.draft
      })
      await visibleButton(wrapper, '保留内容重新处理').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(confirm.mock.calls[0]?.[0]).toContain('本页未保存的修改')
      if (choice === 'cancel') {
        expect(recoverReimbursementDraft).not.toHaveBeenCalled()
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(expense.items[0]?.description).toBe('用户在原页尚未保存的真实说明')
      } else {
        expect(recoverReimbursementDraft).toHaveBeenCalledOnce()
        expect(drafts.currentDraft?.id).toBe('recovery-target')
        expect(expense.items[0]?.description).toBe(baseInput.items[0]?.description)
      }
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('discards an old recovery confirmation after the session changes, mobile=%s', async (mobile) => {
    vi.mocked(recoverReimbursementDraft).mockReset()
    server.draft = makeDraft({ status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'FAILED_FINAL', statusVersion: 8, pollAfterMs: 0,
    }))
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '原会话尚未保存的说明'
    await nextTick()
    const confirmation = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockReturnValueOnce(confirmation.promise)
    await visibleButton(wrapper, '保留内容重新处理').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    server.draft = makeDraft({ id: 'new-session-current', input: canonicalNoSubsidyInput() })
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [server.draft], total: 1 })
    drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
    useAuthStore().session!.user.userId = 'new-session-user'
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(server.draft.id)
    confirmation.resolve(undefined as never)
    await flushPromises()
    expect(recoverReimbursementDraft).not.toHaveBeenCalled()
    expect(drafts.currentDraft?.id).toBe(server.draft.id)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => ['success', 'lost-response'].map((response) => ({ mobile, response }))))(
    'recovers the latest failed reimbursement after an earlier recovery ($response), mobile=$mobile', async ({ mobile, response }) => {
      vi.mocked(recoverReimbursementDraft).mockReset()
      vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [server.draft], total: 1 }))
      const original = makeDraft({ id: 'failed-a', status: 'LOCKED', revision: 5 })
      server.draft = makeDraft({ id: 'failed-b', status: 'LOCKED', revision: 9, recoverySourceDraftId: original.id,
        input: { ...canonicalNoSubsidyInput(), items: [{ ...baseInput.items[0]!, description: '第二次提交前保存的说明' }] } })
      const failedAgain = server.draft
      vi.mocked(getReimbursementDraft).mockImplementation(async (id) => id === original.id ? original : server.draft)
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
        draftId: failedAgain.id, status: 'FAILED_FINAL', statusVersion: 8, pollAfterMs: 0,
      }))
      vi.mocked(recoverReimbursementDraft).mockImplementation(async (sourceId, revision) => {
        if (sourceId === failedAgain.id) {
          expect(revision).toBe(failedAgain.revision)
          server.draft = makeDraft({ id: 'recovered-c', recoverySourceDraftId: failedAgain.id, input: failedAgain.input })
          if (response === 'lost-response') throw new Error('恢复响应丢失')
        }
        return server.draft
      })
      const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
      await visibleButton(wrapper, '保留内容重新处理').trigger('click')
      await flushPromises()
      expect(vi.mocked(recoverReimbursementDraft).mock.calls[0]?.[0]).toBe(failedAgain.id)
      expect(drafts.currentDraft?.id).toBe('recovered-c')
      expect(drafts.currentDraft?.status).toBe('DRAFT')
      expect(expense.items[0]?.description).toBe('第二次提交前保存的说明')
      expect(wrapper.text()).not.toContain('恢复响应丢失')
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      wrapper.unmount()
    },
  )

  it('cancels a desktop preview waiting for a save when the session changes', async () => {
    vi.useFakeTimers()
    const { wrapper, drafts, expense } = await mountView(undefined, false, false, true)
    const auth = useAuthStore()
    const pendingSave = deferred<ReimbursementDraft>()
    vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pendingSave.promise)
    const opened: string[] = []
    const readPreview = vi.spyOn(drafts, 'readAttachmentPreview').mockImplementation(async () => {
      opened.push(drafts.currentDraft!.id)
      return undefined
    })
    expense.items[0]!.amount = '45.00'
    await nextTick()
    const preview = wrapper.get('[data-testid="excel-preview-button"]')
    expect(preview.attributes('disabled')).toBeUndefined()
    await preview.trigger('click')
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(readPreview).not.toHaveBeenCalled()
    const oldInput = structuredClone(vi.mocked(updateReimbursementDraft).mock.calls[0]![2])
    drafts.reset()
    expense.reset()
    useReimbursementSubmissionStore().reset()
    server.draft = makeDraft({ id: 'replacement-user-draft', input: canonicalNoSubsidyInput() })
    auth.session = { ...auth.session!, user: { userId: 'replacement-user', name: 'Synthetic B' } }
    await nextTick()
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('replacement-user-draft')
    pendingSave.resolve(makeDraft({ revision: 2, input: oldInput }))
    await flushPromises()
    expect(opened).toEqual([])
    wrapper.unmount()
  })

  it.each([false, true])('reconciles an unconfirmed save before deleting a material, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const extraFile = { ...activeFile, id: 'extra-attachment', role: 'ATTACHMENT_ONLY' as const }
    server.files.push(extraFile)
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision, input) => {
        server.draft = { ...server.draft, revision: revision + 1, input: structuredClone(input) }
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback unavailable'))
        throw new Error('Synthetic committed response lost')
      })
      expense.items[0]!.description = '已保存后继续处理材料'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      vi.mocked(deleteReimbursementDraftFile).mockImplementationOnce(async (_id, fileId, revision) => {
        expect(revision).toBe(server.draft.revision)
        server.draft = { ...server.draft, revision: revision + 1 }
        server.files = server.files.filter((file) => file.id !== fileId)
        return { draftId: server.draft.id, deletedFileId: fileId, revision: server.draft.revision }
      })
      await drafts.removeFile(extraFile.id)
      await flushPromises()
      expect(drafts.currentDraft?.revision).toBe(3)
      expect(server.draft.input.items[0]!.description).toBe(expense.items[0]!.description)
      expect(drafts.files.some((file) => file.id === extraFile.id)).toBe(false)
      expect(drafts.revisionConflict).toBe(false)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('reconciles an unconfirmed save before starting an upload pipeline, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision, input) => {
        server.draft = { ...server.draft, revision: revision + 1, input: structuredClone(input) }
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback unavailable'))
        throw new Error('Synthetic committed response lost')
      })
      expense.items[0]!.description = '已保存后继续上传材料'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      vi.mocked(uploadReimbursementDraftFile).mockImplementationOnce(async (_id, revision) => {
        expect(revision).toBe(server.draft.revision)
        const file = { ...activeFile, id: 'uploaded-after-save' }
        server.draft = { ...server.draft, revision: revision + 1 }
        server.files.push(file)
        return { draftId: server.draft.id, revision: server.draft.revision, file }
      }).mockRejectedValueOnce(new Error('Synthetic second upload interrupted'))
      const pipeline = drafts.beginFilePipeline()
      await drafts.uploadFile(new File(['synthetic'], 'synthetic.png'), 'EXPENSE_SOURCE', 'other', true, pipeline)
      // Force the batch-end consistency read to verify the reconciled baseline.
      await drafts.uploadFile(new File(['synthetic'], 'retry.png'), 'EXPENSE_SOURCE', 'other', true, pipeline)
        .catch(() => undefined)
      expect(await drafts.finishFilePipeline(pipeline)).toBe(true)
      expect(drafts.currentDraft?.revision).toBe(3)
      expect(drafts.revisionConflict).toBe(false)
      expect(expense.items[0]!.description).toBe('已保存后继续上传材料')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })
})
