import {
  ExpenseItemsCardStub, ExpenseSummaryCardStub, TripSubsidyCardStub, TravelApprovalSelectorStub,
  activeFile, coworkerDepartment, linkedApproval, mountView, openReviewStep, options,
  selection, server, sessions, setupReimburseViewTest, visibleButton,
} from './ReimburseView.test-support'
import ElementPlus, { ElMessageBox } from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { setActivePinia } from 'pinia'
import { RouterView } from 'vue-router'
import { pinia } from '@/pinia'
import router from '@/router'
import { useAuthStore } from '@/stores/auth'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { getMe, prepareReimbursementContext } from '@/api/auth'
import {
  correctReimbursementDepartment, createReimbursementDraft, deleteReimbursementDraftFile, getReimbursementDraft,
  getOaReimbursementOptions, listGeneralApprovals, listReimbursementDraftFiles, markReimbursementDraftReviewReady,
  replaceGeneralApprovals, submitOaReimbursement,
  replaceReimbursementRelatedApprovals, updateReimbursementDraft,
  updateReimbursementDraftFile, uploadReimbursementDraftFile,
} from '@/api/reimbursements'
import { deferred } from '@/tests/deferred'
import { draftFileListFixture, noSubsidyReceiptInputFixture, reimbursementDraftFixture, reimbursementFileFixture, savedExpenseReadbackFixture } from '@/tests/fixtures/reimbursements'
import type { ReimbursementDraft } from '@/types/reimbursements'

vi.mock('@/views/SettingsAdminView.vue', () => ({ default: { template: '<div>设置</div>' } }))

describe('ReimburseView concurrent writes', () => {
  setupReimburseViewTest()

  it.each([false, true].flatMap(mobile => ['added', 'removed', 'pending', 'failed', 'stale', 'wrong-department', 'saved']
    .map(change => ({ mobile, change }))))(
    'checks the department and material revision before adopting a lost correction, mobile=$mobile change=$change',
    async ({ mobile, change }) => {
      vi.useFakeTimers()
      const target = sessions.personal.departments[0]!
      const other = { id: '200', name: '第二部门' }
      const original = { id: '999', name: '原部门' }
      const extra = reimbursementFileFixture({ id: 'other', name: '普通附件.jpg', role: 'ATTACHMENT_ONLY', sortOrder: 1 })
      server.draft = reimbursementDraftFixture({ department: original, relatedApprovalCount: 1,
        relatedApprovals: [{ ...linkedApproval, originatorDepartmentId: target.id }],
        input: { ...noSubsidyReceiptInputFixture(), accountingSourceVerified: true } })
      if (change === 'removed') server.files.push(extra)
      const { wrapper, drafts } = await mountView(auth => { auth.session!.departments.push(other) }, false, mobile)
      try {
        await vi.advanceTimersByTimeAsync(1200)
        await flushPromises()
        const revision = drafts.currentDraft!.revision
        const before = structuredClone(server.files)
        vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async () => {
          server.draft = { ...server.draft, revision: revision + 1,
            department: change === 'added' ? original : change === 'wrong-department' ? other : target }
          if (change === 'added') server.files = [...server.files, extra]
          if (change === 'removed') server.files = server.files.filter(row => row.id !== extra.id)
          if (change === 'failed') vi.mocked(listReimbursementDraftFiles).mockRejectedValueOnce(new Error('材料读取失败'))
          if (change === 'pending') vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce(
            draftFileListFixture(server.draft, server.files, [{ id: 'reserved', name: '上传中.jpg', status: 'WRITING' }]))
          if (change === 'stale') vi.mocked(listReimbursementDraftFiles).mockResolvedValue(
            draftFileListFixture({ id: server.draft.id, revision }, server.files))
          throw new Error('部门更正响应丢失')
        })
        vi.mocked(getMe).mockImplementation(async () => ({ ...useAuthStore().session!, selectedDepartment: null }))
        vi.mocked(updateReimbursementDraft).mockClear()
        await visibleButton(wrapper, '按出差审批重新确认部门').trigger('click')
        await flushPromises()
        expect(drafts.files).toEqual(before)
        if (change === 'saved') {
          expect(drafts.currentDraft).toMatchObject({ revision: revision + 1, department: target })
          expect(wrapper.find('[data-testid="review-new-draft-action"]').exists()).toBe(false)
          return
        }
        expect(drafts.currentDraft).toMatchObject({ revision, department: original })
        expect(wrapper.get('[data-testid="review-new-draft-action"]').isVisible()).toBe(true)
        expect(wrapper.findAll('button').some(button => button.text() === '按出差审批重新确认部门')).toBe(false)
        await vi.advanceTimersByTimeAsync(1200)
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
        expect(correctReimbursementDepartment).toHaveBeenCalledOnce()
        expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeDefined()
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        if (change === 'added' || change === 'removed') {
          vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
          await wrapper.get('[data-testid="review-new-draft-action"]').trigger('click')
          await flushPromises()
          expect(drafts.currentDraft?.revision).toBe(revision + 1)
          expect(drafts.files).toEqual(server.files)
          expect(wrapper.find('[data-testid="review-new-draft-action"]').exists()).toBe(false)
          expect(wrapper.text()).not.toContain('部门更正响应丢失')
          if (change === 'added') {
            await visibleButton(wrapper, '按出差审批重新确认部门').trigger('click')
            await flushPromises()
            expect(drafts.currentDraft?.department).toEqual(target)
            expect(drafts.files).toEqual(server.files)
          }
        }
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['retry', 'remove', 'cancel', 'separate save', 'remove after separate save', 'conflict']
    .map(outcome => ({ mobile, outcome }))))(
    'retains a general approval change when its preceding expense save fails, $outcome mobile=$mobile', async ({ mobile, outcome }) => {
      vi.useFakeTimers()
      const id = 'synthetic-purchase'
      const removing = outcome === 'remove' || outcome === 'remove after separate save'
      const separateSave = outcome === 'separate save' || outcome === 'remove after separate save'
      const originalIds = removing ? [id] : []
      const input = noSubsidyReceiptInputFixture()
      const { request, readback } = savedExpenseReadbackFixture()
      for (const value of [input, readback]) {
        delete value.editingState
        value.generalApprovalIds = originalIds
        value.items[0]!.subjectValue = 'synthetic-local'
      }
      server.draft = reimbursementDraftFixture({ kind: 'general', input })
      vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [], subjectOptions: [
        { value: 'synthetic-local', label: '交通费', categoryId: 'local_transport', key: null },
      ] })
      vi.mocked(listGeneralApprovals).mockResolvedValueOnce({
        items: [{ processInstanceId: id, title: '合成采购审批', businessId: 'PUR-01', status: 'COMPLETED',
          result: 'agree', createdAt: '2026-09-01T00:00:00Z' }], complete: true,
      })
      vi.mocked(updateReimbursementDraft).mockRejectedValueOnce({
        isAxiosError: true, response: { status: 503, data: { error: { code: 'TEMPORARY', message: '费用保存暂时不可用' } } },
      }).mockImplementationOnce(async () => {
        server.draft = { ...server.draft, revision: 2, input: readback }
        return server.draft
      })
      vi.mocked(replaceGeneralApprovals).mockImplementationOnce(async (_id, revision, ids) => {
        server.draft = { ...server.draft, revision: revision + 1, input: { ...server.draft.input, generalApprovalIds: ids } }
        return server.draft
      })
      const { wrapper, expense } = await mountView(() => {
        useReimbursementDraftStore().reimbursementKind = 'general'
      }, false, mobile, true)
      try {
        const section = wrapper.get('[data-testid="general-approval-section"]')
        const excel = () => wrapper.get(mobile ? '[data-testid="mobile-excel-preview-button"]' : '[data-testid="excel-preview-button"]')
        const bundle = () => wrapper.get('[data-testid="bundle-preview-button"]')
        const submit = () => visibleButton(wrapper, '提交 OA')
        await section.get('button[aria-controls="general-approval-content"]').trigger('click')
        await flushPromises()
        section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
        await flushPromises()
        const checkbox = () => section.get<HTMLInputElement>('.travel-approval-list input[type="checkbox"]')
        expense.items[0]!.description = request.items[0]!.description
        expense.items[0]!.amount = request.items[0]!.amount!
        await checkbox().setValue(!removing)
        await flushPromises()
        await vi.advanceTimersByTimeAsync(700)
        expect(updateReimbursementDraft).toHaveBeenCalledOnce()
        expect(replaceGeneralApprovals).not.toHaveBeenCalled()
        expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('费用保存暂时不可用')
        expect(checkbox().element.checked).toBe(!removing)
        if (outcome === 'cancel') {
          await checkbox().setValue(false)
        } else {
          if (outcome === 'conflict') {
            server.draft = { ...server.draft, revision: 2, input: { ...input, generalApprovalIds: ['another-tab'] } }
          } else if (separateSave) {
            expense.items[0]!.description = '继续编辑'
            await nextTick()
            expense.items[0]!.description = request.items[0]!.description
            await vi.advanceTimersByTimeAsync(620)
            expect(replaceGeneralApprovals).not.toHaveBeenCalled()
            expect(checkbox().element.checked).toBe(!removing)
            const unload = new Event('beforeunload', { cancelable: true })
            window.dispatchEvent(unload)
            expect(unload.defaultPrevented).toBe(true)
            await openReviewStep(wrapper, mobile)
            expect(excel().attributes('disabled')).toBeDefined()
            expect(bundle().attributes('disabled')).toBeDefined()
            expect(submit().attributes('disabled')).toBeDefined()
            expect(wrapper.get('[data-testid="mobile-review-step"]').text()).toContain('关联审批尚未保存，请重试保存')
            await submit().trigger('click')
            await flushPromises()
            expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled()
            expect(submitOaReimbursement).not.toHaveBeenCalled()
          }
          await visibleButton(wrapper, '重试保存').trigger('click')
        }
        await flushPromises()
        if (outcome === 'conflict') {
          vi.spyOn(ElMessageBox, 'confirm').mockResolvedValueOnce('confirm' as never)
          await visibleButton(wrapper, '核对最新报销内容').trigger('click')
          await flushPromises()
          expect(wrapper.getComponent({ name: 'GeneralApprovalPicker' }).props('modelValue')).toEqual(['another-tab'])
          expect(replaceGeneralApprovals).not.toHaveBeenCalled()
          return
        }
        expect(updateReimbursementDraft).toHaveBeenCalledTimes(2)
        expect(vi.mocked(updateReimbursementDraft).mock.calls[1]![2].generalApprovalIds).toEqual(originalIds)
        expect(server.draft.input.items[0]?.description).toBe(request.items[0]!.description)
        if (outcome === 'cancel') expect(replaceGeneralApprovals).not.toHaveBeenCalled()
        else {
          expect(replaceGeneralApprovals).toHaveBeenCalledOnce()
          expect(replaceGeneralApprovals).toHaveBeenCalledWith('draft-1', 2, removing ? [] : [id], expect.any(AbortSignal))
        }
        expect(checkbox().element.checked).toBe(!removing && outcome !== 'cancel')
        expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
        expect(section.text()).not.toContain('费用保存暂时不可用')
        if (separateSave) {
          expect(server.draft.input.generalApprovalIds).toEqual(removing ? [] : [id])
          expect(excel().attributes('disabled')).toBeUndefined()
          expect(bundle().attributes('disabled')).toBeUndefined()
          expect(submit().attributes('disabled')).toBeUndefined()
        }
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('keeps a general approval error on its own draft only, mobile=%s', async mobile => {
    vi.useFakeTimers()
    const input = noSubsidyReceiptInputFixture()
    delete input.editingState
    server.draft = reimbursementDraftFixture({ kind: 'general', input })
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async input => {
      server.draft = reimbursementDraftFixture({ id: 'new-general', kind: 'general', input })
      server.files = []
      return server.draft
    })
    vi.mocked(replaceGeneralApprovals).mockRejectedValueOnce(new Error('原单审批失败'))
    const { wrapper, expense, drafts } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      const picker = () => wrapper.getComponent({ name: 'GeneralApprovalPicker' })
      picker().vm.$emit('update:modelValue', ['synthetic-selection'])
      await flushPromises()
      expect(picker().props('saveError')).toContain('原单审批失败')
      expense.items[0]!.description = '同一笔普通费用编辑'
      await nextTick()
      await vi.advanceTimersByTimeAsync(620)
      expect(server.draft.input.items[0]?.description).toBe('同一笔普通费用编辑')
      expect(picker().props('saveError')).toContain('原单审批失败')
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
      await visibleButton(wrapper, '新开一笔').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('new-general')
      expect(picker().props('saveError')).toBe('')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('protects new edits when the settings guard detects revoked delegation, mobile=%s', async mobile => {
    vi.useFakeTimers()
    server.draft = { ...server.draft, department: coworkerDepartment, input: noSubsidyReceiptInputFixture() }
    setActivePinia(pinia)
    const auth = useAuthStore(pinia)
    auth.session = { ...sessions.delegated, isAdmin: true }
    auth.status = 'authenticated'
    const expense = useExpenseStore(pinia)
    useReimbursementDraftStore(pinia).reset()
    expense.reset()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const home = mobile ? '/m' : '/'
    await router.push(home)
    await router.isReady()
    const wrapper = mount(RouterView, { attachTo: '#test-app', global: {
      plugins: [pinia, ElementPlus, router], stubs: {
        ExpenseItemsCard: ExpenseItemsCardStub, ExpenseSummaryCard: ExpenseSummaryCardStub,
        TripSubsidyCard: TripSubsidyCardStub, TravelApprovalSelector: TravelApprovalSelectorStub,
      },
    } })
    try {
      await flushPromises()
      const pending = deferred<Awaited<ReturnType<typeof getMe>>>()
      vi.mocked(getMe).mockClear().mockReturnValueOnce(pending.promise).mockResolvedValue({ ...sessions.personal, isAdmin: true })
      const navigation = router.push(mobile ? '/m/settings' : '/admin/settings')
      await flushPromises()
      expect(getMe).toHaveBeenCalledOnce()
      expect(wrapper.getComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expense.items[0]!.description = '等待权限读取期间新增'
      await nextTick()
      pending.reject(Object.assign(new Error('撤权'), { isAxiosError: true,
        response: { status: 403, data: { error: { code: 'REIMBURSEMENT_DELEGATION_FORBIDDEN' } } } }))
      await navigation
      await vi.advanceTimersByTimeAsync(1200)
      expect(router.currentRoute.value.path).toBe(home)
      expect(wrapper.getComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
      await wrapper.get('[data-testid="return-to-personal-reimbursement"]').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(auth.session?.operator).toEqual(sessions.delegated.operator)
      expect(expense.items[0]?.description).toBe('等待权限读取期间新增')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('requires review before a new entry can retire an unseen revision, mobile=%s', async mobile => {
    vi.useFakeTimers()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    server.draft.input = noSubsidyReceiptInputFixture()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      expense.items[0]!.description = '本页编辑'
      await nextTick()
      const input = structuredClone(server.draft.input)
      input.items[0]!.description = '另一页面已保存'
      server.draft = { ...server.draft, revision: 2, input }
      vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('保存冲突'), { isAxiosError: true,
        response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT' } } } }))
      await vi.advanceTimersByTimeAsync(610)
      await flushPromises()
      expect(drafts.currentDraft?.revision).toBe(2)
      expect(expense.items[0]?.description).toBe('本页编辑')
      expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeDefined()
      await visibleButton(wrapper, '核对最新报销内容').trigger('click')
      await flushPromises()
      expect(expense.items[0]?.description).toBe('另一页面已保存')
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      await visibleButton(wrapper, '新开一笔').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(createReimbursementDraft).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        replaceCurrent: { id: 'draft-1', revision: 2 },
      }))
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('does not transfer new-entry consent to a newer revision, mobile=%s', async mobile => {
    const pending = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    vi.spyOn(ElMessageBox, 'confirm').mockReturnValueOnce(pending.promise)
    server.draft.input = noSubsidyReceiptInputFixture()
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      await visibleButton(wrapper, '新开一笔').trigger('click')
      drafts.currentDraft = { ...server.draft, revision: 2 }
      pending.resolve('confirm' as never)
      await flushPromises()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('核对最新报销内容')
    } finally { wrapper.unmount() }
  })

  it('keeps the mobile association search on same-draft autosave and closes it when the proof disappears', async () => {
    vi.useFakeTimers()
    server.draft.input = noSubsidyReceiptInputFixture()
    server.draft.status = 'REVIEW_READY'
    server.draft.input.items[0]!.paymentProofFileIds = ['proof']
    const proof = reimbursementFileFixture({ id: 'proof', name: '合成材料.pdf', role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof' })
    server.files = [activeFile, proof]
    const { wrapper, drafts, expense } = await mountView(undefined, true, true)
    try {
      await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      expense.items[0]!.paymentProofFileIds = []
      await nextTick()
      await wrapper.get('[data-material-file-id="proof"] button[aria-haspopup="dialog"]').trigger('click')
      await flushPromises()
      const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find(entry => entry.props('title') === '关联费用')!
      const search = wrapper.get<HTMLInputElement>('input[aria-label="搜索费用"]')
      await search.setValue('44.89')
      expect(dialog.props('modelValue')).toBe(true)
      await vi.advanceTimersByTimeAsync(1100)
      await flushPromises()
      expect(drafts.currentDraft?.status).toBe('DRAFT')
      expect(dialog.props('modelValue')).toBe(true)
      expect(search.element.value).toBe('44.89')
      drafts.files = [activeFile]
      await nextTick()
      expect(dialog.props('modelValue')).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['cleared', 'replaced'].map(change => ({ mobile, change }))))(
    'retains a pending departure edit when an approval timeout reveals another page $change the selection, mobile=$mobile',
    async ({ mobile, change }) => {
      vi.useFakeTimers()
      const trip = { tripType: 'business' as const, startDate: linkedApproval.startDate, endDate: linkedApproval.endDate,
        startTime: '09:00', endTime: '18:00' }
      const trips = [{ ...trip, relatedApprovalId: linkedApproval.processInstanceId }]
      server.draft = reimbursementDraftFixture({ relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
        input: { ...noSubsidyReceiptInputFixture(), accountingSourceVerified: true, trips,
          editingState: { includeSubsidy: true, trip, trips } } })
      const { wrapper, expense } = await mountView(undefined, false, mobile)
      try {
        await vi.advanceTimersByTimeAsync(1000)
        vi.mocked(updateReimbursementDraft).mockClear()
        const departure = { type: 'late_departure' as const, endDate: '2026-09-01', endTime: '18:00' }
        expense.subsidyTrips[0]!.excludedPeriods = [departure]
        await nextTick()
        const other = change === 'cleared' ? [] : [{ ...linkedApproval, processInstanceId: 'other-page' }]
        vi.mocked(replaceReimbursementRelatedApprovals).mockImplementationOnce(async (_id, revision) => {
          server.draft = { ...server.draft, revision: revision + 1, relatedApprovals: other, relatedApprovalCount: other.length,
            input: other.length ? server.draft.input
              : { ...server.draft.input, companyValue: '', budgetCodeValue: '', accountingSourceVerified: false, project: null } }
          throw new Error('审批保存响应超时')
        })
        const selector = wrapper.getComponent(TravelApprovalSelectorStub)
        const requested = [selection, { ...selection, processInstanceId: 'second' }]
        selector.vm.$emit('update:modelValue', requested)
        await flushPromises()
        await vi.advanceTimersByTimeAsync(1200)
        expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
        expect(expense.subsidyTrips[0]?.excludedPeriods).toEqual([departure])
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
        expect(selector.props('modelValue')).toEqual(requested)
        const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as never)
        await visibleButton(wrapper, '核对最新报销内容').trigger('click')
        await flushPromises()
        await vi.advanceTimersByTimeAsync(1000)
        expect(expense.subsidyTrips[0]?.excludedPeriods).toEqual([departure])
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
        await visibleButton(wrapper, '核对最新报销内容').trigger('click')
        await flushPromises()
        expect(confirm).toHaveBeenCalledTimes(2)
        expect(wrapper.getComponent(TravelApprovalSelectorStub).props('modelValue')).toEqual(
          other.map(({ processInstanceId }) => ({ ...selection, processInstanceId })),
        )
        expect(wrapper.text()).not.toContain('核对最新报销内容')
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['saved', 'lost deletion', 'lost approval', 'conflict', 'attachment', 'pending upload']
    .map(outcome => ({ mobile, outcome }))))(
    'checks a travel approval immediately after deleting a saved receipt, $outcome mobile=$mobile', async ({ mobile, outcome }) => {
      vi.useFakeTimers()
      const conflict = ['conflict', 'attachment', 'pending upload'].includes(outcome)
      const { readback } = savedExpenseReadbackFixture()
      delete readback.items[0]!.sourceFileId
      const input = { ...readback, companyValue: '', budgetCodeValue: '', accountingSourceVerified: false,
        items: [...noSubsidyReceiptInputFixture().items, ...readback.items] }
      server.draft = reimbursementDraftFixture({ input })
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
      vi.mocked(deleteReimbursementDraftFile).mockImplementationOnce(async (draftId, deletedFileId, revision) => {
        server.files = []
        server.draft = { ...server.draft, revision: revision + 1, input: { ...input, items: readback.items } }
        if (outcome === 'lost deletion') throw new Error('删除响应丢失')
        return { draftId, deletedFileId, revision: revision + 1 }
      })
      vi.mocked(replaceReimbursementRelatedApprovals).mockImplementationOnce(async (_id, revision) => {
        const saved = structuredClone(readback)
        if (outcome === 'conflict') saved.items[0]!.amount = '99.00'
        server.draft = { ...server.draft, revision: revision + 1, input: saved,
          relatedApprovals: [linkedApproval], relatedApprovalCount: 1 }
        if (outcome === 'attachment') {
          server.files.push(reimbursementFileFixture({ id: 'other', role: 'ATTACHMENT_ONLY', name: '补充材料.jpg' }))
          server.draft.revision++
        } else if (outcome === 'pending upload') {
          vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce(
            draftFileListFixture(server.draft, server.files, [{ id: 'reserved', name: '上传中.jpg', status: 'WRITING' }]))
        }
        if (outcome === 'lost approval' || conflict) throw new Error('审批响应丢失')
        return server.draft
      })
      const { wrapper, expense, drafts } = await mountView(undefined, true, mobile)
      try {
        if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
        expense.items[1]!.description = '待保存的另一笔费用'
        const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
        await row.findAll('button').find(button => button.text() === '删除')!.trigger('click')
        await flushPromises()
        expect(deleteReimbursementDraftFile).toHaveBeenCalledOnce()
        expect(expense.items).toHaveLength(1)
        if (mobile) await wrapper.findAll('.mobile-step-nav button')[0]!.trigger('click')
        const selector = wrapper.getComponent(TravelApprovalSelectorStub)
        expect(selector.props('busy')).toBe(false)
        selector.vm.$emit('update:modelValue', [selection])
        await flushPromises()
        expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledWith('draft-1', 2, [selection], expect.anything())
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
        expect(drafts.currentDraft?.revision).toBe(outcome === 'attachment' ? 4 : 3)
        expect(expense.items[0]).toMatchObject({ amount: '44.80', description: '待保存的另一笔费用' })
        expect(wrapper.text().includes('核对最新报销内容')).toBe(conflict)
        await vi.advanceTimersByTimeAsync(650)
        expect(updateReimbursementDraft).toHaveBeenCalledTimes(conflict ? 0 : 1)
        expect(server.draft.input.items[0]?.amount).toBe(outcome === 'conflict' ? '99.00' : '44.80')
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('keeps an approval failure retryable after a separate expense saves, mobile=%s', async mobile => {
    vi.useFakeTimers()
    const { request, readback } = savedExpenseReadbackFixture()
    server.draft.input = noSubsidyReceiptInputFixture()
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(replaceReimbursementRelatedApprovals).mockRejectedValueOnce(new Error('审批读取暂不可用'))
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async () => {
        server.draft = { ...server.draft, revision: 2, input: readback }
        return server.draft
      })
      expense.items[0]!.description = request.items[0]!.description
      expense.items[0]!.amount = request.items[0]!.amount!
      await nextTick()
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(wrapper.text()).toContain('审批读取暂不可用')
      await vi.advanceTimersByTimeAsync(1200)
      await flushPromises()
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
      expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('审批读取暂不可用')
      expect(wrapper.get('[data-testid="workspace-status"]').text()).toBe('未保存')
      await visibleButton(wrapper, '重试保存').trigger('click')
      await flushPromises()
      expect(replaceReimbursementRelatedApprovals).toHaveBeenLastCalledWith('draft-1', 2, [selection], expect.anything())
      expect(server.draft.relatedApprovals).toEqual([linkedApproval])
      expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['write', 'readback', 'files'].map(stage => ({ mobile, stage }))))(
    'stops delegated edits after the first department approval $stage denial, mobile=$mobile', async ({ mobile, stage }) => {
      vi.useFakeTimers()
      server.draft = { ...server.draft, department: coworkerDepartment, input: noSubsidyReceiptInputFixture() }
      const { wrapper, expense } = await mountView(auth => {
        auth.session = { ...sessions.delegated, departments: [coworkerDepartment, { id: '300', name: '合成另一部门' }] }
      }, false, mobile)
      try {
        const denied = Object.assign(new Error('撤权'), {
          isAxiosError: true, response: { status: 403, data: { error: { code: 'REIMBURSEMENT_DELEGATION_FORBIDDEN' } } },
        })
        vi.mocked(correctReimbursementDepartment).mockRejectedValueOnce(stage === 'write' ? denied : new Error('响应丢失'))
        if (stage === 'readback') vi.mocked(getMe).mockRejectedValueOnce(denied)
        if (stage === 'files') {
          vi.mocked(getMe).mockResolvedValueOnce(sessions.delegated)
          vi.mocked(listReimbursementDraftFiles).mockRejectedValueOnce(denied)
        }
        wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
        await flushPromises()
        expect(correctReimbursementDepartment).toHaveBeenCalledOnce()
        if (stage === 'files') expect(listReimbursementDraftFiles).toHaveBeenLastCalledWith('draft-1',
          expect.objectContaining({ reimbursementContext: sessions.delegated.reimbursementContext }))
        expect(wrapper.getComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
        expect(wrapper.text()).toContain('代报权限已失效，请返回本人报销')
        expect(wrapper.get('[data-testid="return-to-personal-reimbursement"]').attributes('disabled')).toBeUndefined()
        expense.items[0]!.description = '撤权后延迟更新的内容'
        await nextTick()
        await vi.advanceTimersByTimeAsync(1200)
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['upload', 'readback'].map(stage => ({ mobile, stage }))))(
    'stops a batch and preserves local failures on delegated $stage denial, mobile=$mobile', async ({ mobile, stage }) => {
      vi.useFakeTimers()
      server.draft = { ...server.draft, department: coworkerDepartment, input: noSubsidyReceiptInputFixture() }
      const { wrapper, expense, drafts } = await mountView(auth => { auth.session = sessions.delegated }, true, mobile)
      try {
        if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
        const denied = Object.assign(new Error('代报权限已失效'), { isAxiosError: true,
          response: { status: 403, data: { error: { code: 'REIMBURSEMENT_DELEGATION_FORBIDDEN' } } } })
        vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(stage === 'upload' ? denied : new Error('上传响应丢失'))
        if (stage === 'readback') vi.mocked(getReimbursementDraft).mockRejectedValueOnce(denied)
        const input = wrapper.get('[data-testid="durable-expense-input"]')
        const files = ['合成票据', '下一份票据'].map(name => new File([name], name + '.pdf', { type: 'application/pdf' }))
        Object.defineProperty(input.element, 'files', { value: files })
        await input.trigger('change')
        await flushPromises()
        expect(wrapper.text()).toContain('代报权限已失效，请返回本人报销')
        expect(wrapper.getComponent({ name: 'ExpenseItemsCard' }).props('readonly')).toBe(true)
        expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
        expect(drafts.files).toEqual(server.files)
        expense.items[0]!.description = '撤权后延迟更新'
        await nextTick()
        await vi.advanceTimersByTimeAsync(1200)
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
        const back = wrapper.get('[data-testid="return-to-personal-reimbursement"]')
        expect(back.attributes('disabled')).toBeUndefined()
        const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
        await back.trigger('click')
        await flushPromises()
        expect(confirm).toHaveBeenCalledWith(expect.stringContaining('未上传成功的文件'), '返回本人报销', expect.anything())
        expect(prepareReimbursementContext).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('can discard a failed local upload only after revoked return is confirmed, mobile=%s', async mobile => {
    vi.useFakeTimers()
    server.draft = { ...server.draft, department: coworkerDepartment, input: noSubsidyReceiptInputFixture() }
    const { wrapper, drafts } = await mountView(auth => { auth.session = sessions.delegated }, true, mobile)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('合成上传失败'))
      const input = wrapper.get('[data-testid="durable-expense-input"]')
      Object.defineProperty(input.element, 'files', { value: [new File(['synthetic'], '合成票据.pdf', { type: 'application/pdf' })] })
      await input.trigger('change')
      await flushPromises()
      expect(wrapper.get('[data-testid="batch-progress"]').text()).toContain('重试上传')
      const back = wrapper.get('[data-testid="return-to-personal-reimbursement"]')
      expect(back.attributes('disabled')).toBeDefined()
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(0)!.trigger('click')
      vi.mocked(replaceReimbursementRelatedApprovals).mockRejectedValueOnce(Object.assign(new Error('撤权'), {
        isAxiosError: true, response: { status: 403, data: { error: { code: 'REIMBURSEMENT_DELEGATION_FORBIDDEN' } } },
      }))
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(back.attributes('disabled')).toBeUndefined()
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel').mockResolvedValue('confirm' as never)
      await back.trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(prepareReimbursementContext).not.toHaveBeenCalled()
      expect(wrapper.get('[data-testid="batch-progress"]').text()).toContain('重试上传')
      vi.mocked(prepareReimbursementContext).mockResolvedValue(sessions.personal)
      server.draft = reimbursementDraftFixture({ id: 'personal-draft', input: noSubsidyReceiptInputFixture() })
      await back.trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(drafts.currentDraft?.id).toBe('personal-draft')
      expect(wrapper.find('[data-testid="batch-progress"]').exists()).toBe(false)
      expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['retry', 'separate save', 'conflict'].map(outcome => ({ mobile, outcome }))))(
    'preserves a queued approval until the expense save is confirmed, $outcome mobile=$mobile', async ({ mobile, outcome }) => {
      vi.useFakeTimers()
      const { request, readback } = savedExpenseReadbackFixture()
      server.draft.input = noSubsidyReceiptInputFixture()
      const pending = deferred<ReimbursementDraft>()
      vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pending.promise).mockImplementationOnce(async () => {
        server.draft = { ...server.draft, revision: 2, input: readback }
        return server.draft
      })
      const { wrapper, expense } = await mountView(undefined, false, mobile)
      try {
        expense.items[0]!.description = request.items[0]!.description
        expense.items[0]!.amount = request.items[0]!.amount!
        await nextTick()
        await vi.advanceTimersByTimeAsync(610)
        wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('暂时无法回读'))
        pending.reject(new Error('未确认本次费用保存'))
        await flushPromises()
        await vi.advanceTimersByTimeAsync(1200)
        expect(updateReimbursementDraft).toHaveBeenCalledOnce()
        expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
        expect(expense.items[0]?.description).toBe(request.items[0]!.description)
        expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('未确认本次费用保存')
        expect(wrapper.getComponent(TravelApprovalSelectorStub).props('modelValue')).toEqual([selection])
        if (outcome === 'conflict') {
          server.draft = { ...server.draft, revision: 2, relatedApprovals: [{ ...linkedApproval, processInstanceId: 'another-tab' }] }
        } else if (outcome === 'separate save') {
          expense.items[0]!.description = '编辑费用时继续保留审批选择'
          await nextTick()
          expense.items[0]!.description = request.items[0]!.description
          await vi.advanceTimersByTimeAsync(620)
          await flushPromises()
          expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
          expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('出差审批尚未核验')
          expect(wrapper.getComponent(TravelApprovalSelectorStub).props('modelValue')).toEqual([selection])
        }
        await visibleButton(wrapper, '重试保存').trigger('click')
        await flushPromises()
        if (outcome === 'conflict') {
          expect(updateReimbursementDraft).toHaveBeenCalledOnce()
          expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
          expect(wrapper.text()).toContain('核对最新报销内容')
          return
        }
        expect(updateReimbursementDraft).toHaveBeenCalledTimes(2)
        expect(server.draft.input.items[0]?.description).toBe(request.items[0]!.description)
        expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
        expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledWith('draft-1', 2, [selection], expect.anything())
        expect(server.draft.relatedApprovals).toEqual([linkedApproval])
        expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('keeps the active material edit when autosave returns a reviewed form to draft, mobile=%s', async mobile => {
    vi.useFakeTimers()
    server.draft.input = noSubsidyReceiptInputFixture()
    server.draft.status = 'REVIEW_READY'
    const proof = reimbursementFileFixture({ id: 'proof', name: '合成材料.pdf', role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof' })
    server.files = [activeFile, proof]
    const { wrapper, drafts, expense } = await mountView(undefined, true, mobile)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      expense.items[0]!.description = '修改后打开材料'
      await nextTick()
      await wrapper.get('[data-testid="edit-reimbursement-material"]').trigger('click')
      await flushPromises()
      const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find(c => c.props('title') === '编辑')!
      const amount = dialog.get<HTMLInputElement>('input[aria-label="付款金额"]')
      await amount.setValue('40.50')
      amount.element.focus()
      expect(drafts.currentDraft?.status).toBe('REVIEW_READY')
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(drafts.currentDraft?.status).toBe('DRAFT')
      expect(dialog.props('modelValue')).toBe(true)
      expect(document.activeElement).toBe(amount.element)
      expect(amount.element.value).toBe('40.50')
      expect(updateReimbursementDraftFile).not.toHaveBeenCalled()
      const materialEdits = { kind: 'payment_proof' as const, amount: '40.50' }
      vi.mocked(updateReimbursementDraftFile).mockResolvedValueOnce({
        draftId: 'draft-1', revision: 3, file: { ...proof, materialEdits },
      })
      await visibleButton(dialog, '保存').trigger('click')
      await flushPromises()
      expect(updateReimbursementDraftFile).toHaveBeenCalledWith('draft-1', 'proof',
        expect.objectContaining({ expectedRevision: 2, materialEdits: expect.objectContaining(materialEdits) }), expect.anything())
      expect(dialog.props('modelValue')).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['write', 'readback'].map(stage => ({ mobile, stage }))))(
    'stops delegated edits at the first approval $stage denial, mobile=$mobile', async ({ mobile, stage }) => {
      vi.useFakeTimers()
      server.draft = { ...server.draft, department: coworkerDepartment, input: noSubsidyReceiptInputFixture() }
      const { wrapper, expense } = await mountView(auth => { auth.session = sessions.delegated }, false, mobile)
      try {
        const code = stage === 'write' ? 'REIMBURSEMENT_DELEGATION_FORBIDDEN' : 'REIMBURSEMENT_CONTEXT_INVALID'
        const denied = Object.assign(new Error('代报权限已失效'), { isAxiosError: true,
          response: { status: 403, data: { error: { code } } } })
        vi.mocked(replaceReimbursementRelatedApprovals).mockRejectedValueOnce(stage === 'write' ? denied : new Error('响应丢失'))
        if (stage === 'readback') vi.mocked(getReimbursementDraft).mockRejectedValueOnce(denied)
        expense.items[0]!.description = '撤权前的输入'
        wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
        await flushPromises()
        expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
        expect(wrapper.getComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
        expect(wrapper.text()).toContain('代报权限已失效，请返回本人报销')
        await vi.advanceTimersByTimeAsync(1200)
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
        const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
        await wrapper.get('[data-testid="return-to-personal-reimbursement"]').trigger('click')
        await flushPromises()
        expect(confirm).toHaveBeenCalledOnce()
        expect(expense.items[0]?.description).toBe('撤权前的输入')
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['expense', 'attachment'].map(change => ({ mobile, change }))))(
    'requires review and fresh consent to replace an outdated form after a concurrent $change, mobile=$mobile',
    async ({ mobile, change }) => {
      server.draft.template.configVersion = 11
      server.draft.input = noSubsidyReceiptInputFixture()
      const pending = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockReturnValueOnce(pending.promise).mockResolvedValue('confirm' as never)
      const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
      try {
        const original = expense.items[0]!.description
        await visibleButton(wrapper, '按新表单重新填写').trigger('click')
        expect(confirm).toHaveBeenCalledOnce()
        const input = structuredClone(server.draft.input)
        if (change === 'expense') input.items[0]!.description = '另一页面的费用'
        else server.files.push(reimbursementFileFixture({ id: 'added-proof', role: 'ATTACHMENT_ONLY' }))
        server.draft = { ...server.draft, revision: 2, input }
        pending.resolve('confirm' as never)
        await flushPromises()
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(expense.items[0]?.description).toBe(original)
        expect(drafts.files).toHaveLength(1)
        expect(wrapper.text()).not.toContain('按新表单重新填写')
        await visibleButton(wrapper, '核对最新报销内容').trigger('click')
        await flushPromises()
        expect(drafts.currentDraft?.revision).toBe(2)
        expect(drafts.files).toEqual(server.files)
        expect(expense.items[0]?.description).toBe(input.items[0]!.description)
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        await visibleButton(wrapper, '按新表单重新填写').trigger('click')
        await flushPromises()
        expect(confirm).toHaveBeenCalledTimes(2)
        expect(createReimbursementDraft).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          replaceCurrent: { id: 'draft-1', revision: 2 },
        }))
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['conflict', 'saved', 'lost response'].map(outcome => ({ mobile, outcome }))))(
    'applies a queued approval only once and only after a confirmed expense save, $outcome mobile=$mobile',
    async ({ mobile, outcome }) => {
      vi.useFakeTimers()
      const { request, readback } = savedExpenseReadbackFixture()
      server.draft.input = noSubsidyReceiptInputFixture()
      const pending = deferred<ReimbursementDraft>()
      vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pending.promise)
      const { wrapper, expense } = await mountView(undefined, false, mobile)
      try {
        expense.items[0]!.description = request.items[0]!.description
        expense.items[0]!.amount = request.items[0]!.amount!
        await nextTick()
        await vi.advanceTimersByTimeAsync(610)
        expect(updateReimbursementDraft).toHaveBeenCalledOnce()
        const selector = wrapper.getComponent(TravelApprovalSelectorStub)
        expect(selector.props('busy')).toBe(false)
        selector.vm.$emit('update:modelValue', [selection])
        await flushPromises()
        expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
        if (outcome === 'conflict') {
          const other = { ...linkedApproval, processInstanceId: 'other-page-approval' }
          server.draft = { ...server.draft, revision: 2, relatedApprovals: [other], relatedApprovalCount: 1,
            input: { ...server.draft.input, accountingSourceVerified: true } }
          pending.reject(Object.assign(new Error('保存冲突'), { isAxiosError: true,
            response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT' } } } }))
          await flushPromises()
          await vi.advanceTimersByTimeAsync(1200)
          expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
          expect(server.draft.relatedApprovals).toEqual([other])
          expect(expense.items[0]?.description).toBe(request.items[0]!.description)
          expect(wrapper.text()).toContain('核对最新报销内容')
        } else {
          server.draft = { ...server.draft, revision: 2, input: readback }
          if (outcome === 'lost response') pending.reject(new Error('保存响应丢失'))
          else pending.resolve(server.draft)
          await flushPromises()
          await vi.advanceTimersByTimeAsync(1200)
          expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
          expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledWith('draft-1', 2, [selection], expect.anything())
          expect(server.draft.relatedApprovals).toEqual([linkedApproval])
          expect(wrapper.text()).not.toContain('核对最新报销内容')
        }
      } finally { wrapper.unmount() }
    },
  )
})
