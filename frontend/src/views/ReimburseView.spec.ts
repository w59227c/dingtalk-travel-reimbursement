import {
  ExpenseItemsCardStub,
  ExpenseSummaryCardStub,
  TravelApprovalSelectorStub,
  TripSubsidyCardStub,
  activeFile,
  baseInput,
  coworker,
  coworkerDepartment,
  linkedApproval,
  mountView,
  observeScrollIntoView,
  openHistoryDialog,
  openReviewStep,
  options,
  saveCurrent,
  selectCoworker,
  selection,
  server,
  sessions,
  setupReimburseViewTest,
  visibleButton,
} from './ReimburseView.test-support'
import { shortNotice } from '@/utils/shortNotice'
import { ElMessageBox } from 'element-plus'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { deferred } from '@/tests/deferred'
import {
  noSubsidyReceiptInputFixture as canonicalNoSubsidyInput,
  reimbursementDraftFixture as makeDraft,
  reimbursementFileFixture,
  reimbursementSubmissionFixture as submissionResult,
  savedExpenseReadbackFixture,
} from '@/tests/fixtures/reimbursements'
import {
  getMe,
  listReimbursementEmployees,
  prepareReimbursementContext,
  selectDepartmentForGeneralReimbursement,
  selectDepartmentFromTravelApproval,
} from '@/api/auth'
import { calculateTotals, getExpenseCategories } from '@/api/expenses'
import { fetchReadiness } from '@/api/health'
import {
  clearReimbursementDraftFiles,
  correctReimbursementDepartment,
  openReimbursementWorkspace,
  createReimbursementDraft,
  deleteReimbursementDraft,
  deleteReimbursementDraftFile,
  getOaReimbursementOptions,
  getOaReimbursementSubmissionForDraft,
  getReimbursementDraft,
  listGeneralApprovals,
  getSavedGeneralApprovals,
  listOaTravelApprovals,
  listReimbursementDraftFiles,
  listReimbursementSubmissionHistory,
  listWorkspaceReimbursements,
  recoverReimbursementDraft,
  markReimbursementDraftReviewReady,
  recognizeReimbursementDraftFile,
  replaceGeneralApprovals,
  replaceReimbursementRelatedApprovals,
  submitOaReimbursement,
  updateReimbursementDraft,
} from '@/api/reimbursements'
import { useAuthStore } from '@/stores/auth'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import { groupOverlappingSubsidyTrips } from '@/utils/subsidyTripGroups'
import { updateSubsidyWindow } from '@/utils/subsidyWindow'
import type {
  OaTravelApprovalList,
  ReimbursementDraft,
  ReimbursementDraftFile,
  ReimbursementDraftInput,
  ReimbursementKind,
  ReimbursementRelatedApproval,
  ReimbursementSubmission,
} from '@/types/reimbursements'

function reimbursementKindInput(wrapper: VueWrapper, kind: ReimbursementKind) {
  return wrapper.get<HTMLInputElement>(`label:has([data-testid="switch-${kind}"]) input`)
}

describe('ReimburseView single-form OA flow', () => {
  setupReimburseViewTest()

  it.each([false, true])('uses the mapped duration for legacy combined labels and respects unresolved categories, mobile=%s', async mobile => {
    const source = '市外项目出差（长/短期）'
    const profile = {
      ...options.travelProfiles[0]!,
      travelTypeMappings: { [source]: { value: 'G1', label: '市外项目出差（长期）', key: null } },
    }
    vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [profile] })
    server.draft = makeDraft({
      relatedApprovalCount: 1,
      relatedApprovals: [{ ...linkedApproval, sourceTravelTypeValue: source }],
      input: { ...baseInput, accountingSourceVerified: true },
    })
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile, false, false, true)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button')[1]!.trigger('click')
      await flushPromises()
      expect(expense.trip.tripType).toBe('long_term_project')
      drafts.reimbursementOptions!.travelProfiles[0]!.subsidyTripTypeMappings = { [source]: null }
      await flushPromises()
      expect(wrapper.text()).toContain('未能识别关联审批的出差类别')
      expect(wrapper.get('[aria-label="申请出差补助"]').attributes('disabled')).toBeDefined()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('preserves local input when department correction has a concurrent revision, mobile=%s', async mobile => {
    const { wrapper, drafts, expense } = await mountView(auth => { auth.session!.departments.push({ id: '200', name: '另一部门' }) }, false, mobile)
    try {
      const conflict = Object.assign(new Error('报销状态已变化'), { isAxiosError: true,
        response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT', message: '报销状态已变化' } } } })
      vi.mocked(correctReimbursementDepartment).mockRejectedValueOnce(conflict)
      expense.items[0]!.description = '需要保留的本页输入'
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(correctReimbursementDepartment).toHaveBeenCalledOnce()
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(expense.items[0]?.description).toBe('需要保留的本页输入')
      expect(useAuthStore().session?.selectedDepartment?.id).toBe('100')
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('requires choosing which legacy cross-department draft to retain, mobile=%s', async mobile => {
    const second = makeDraft({ id: 'legacy-second', department: { id: '200', name: '第二部门' } })
    const items = [server.draft, second, ...Array.from({ length: 99 }, (_, index) =>
      makeDraft({ id: `synthetic-legacy-${index}` }))]
    const workspaceVersion = 'b'.repeat(64)
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items, total: items.length, workspaceVersion })
    const { wrapper, drafts } = await mountView(auth => { auth.session!.departments.push(second.department) }, false, mobile)
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as never)
    try {
      expect(wrapper.get('[data-testid="legacy-drafts"]').text()).toContain('第二部门')
      expect(drafts.currentDraft).toBeNull()
      const choose = wrapper.get('[data-testid="legacy-drafts"]').findAll('button')[0]!
      await choose.trigger('click'); await flushPromises()
      expect(openReimbursementWorkspace).not.toHaveBeenCalled()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      vi.mocked(openReimbursementWorkspace).mockImplementationOnce(async () => {
        vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [server.draft], total: 1 })
        return { selectedDepartment: server.draft.department }
      })
      await choose.trigger('click'); await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(openReimbursementWorkspace).toHaveBeenCalledWith('draft-1', {
        workspaceVersion, expectedRevision: 1,
      }, {})
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(wrapper.find('[data-testid="legacy-drafts"]').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['none', 'matched', 'unresolved', 'unverified', 'single'].map(state => ({ mobile, state }))))(
    'shows travel department choice only after an unresolved approval, mobile=$mobile state=$state', async ({ mobile, state }) => {
      server.draft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: state !== 'unverified' },
        relatedApprovals: state === 'none' ? [] : [{ ...linkedApproval,
          originatorDepartmentId: state === 'matched' ? '100' : 'former-department' }] })
      const { wrapper } = await mountView(auth => {
        if (state !== 'single') auth.session!.departments.push({ id: '200', name: '第二部门' })
      }, false, mobile)
      try {
        const change = wrapper.findAll('button').filter(button => button.text().trim() === '更换部门')
        expect(change).toHaveLength(state === 'unresolved' ? 1 : 0)
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => [false, true].map(lostResponse => ({ mobile, lostResponse }))))(
    'changes an unresolved travel department while preserving every saved approval, mobile=$mobile lost=$lostResponse', async ({ mobile, lostResponse }) => {
      const destination = { id: '200', name: '第二部门' }
      const approvals = [linkedApproval, { ...linkedApproval, processInstanceId: 'second-saved-approval' }]
        .map(approval => ({ ...approval, originatorDepartmentId: 'former-department' }))
      server.draft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
        relatedApprovals: approvals, relatedApprovalCount: approvals.length })
      const { wrapper, drafts, expense } = await mountView(auth => { auth.session!.departments.push(destination) }, false, mobile)
      const originalFiles = JSON.parse(JSON.stringify(drafts.files))
      const choose = async () => {
        await visibleButton(wrapper, '更换部门').trigger('click')
        const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
        expect(gate.text()).toContain('所选出差审批无法对应当前有效部门')
        expect(gate.findComponent(TravelApprovalSelectorStub).exists()).toBe(false)
        gate.getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', destination.id)
        await nextTick()
      }
      try {
        await choose(); await visibleButton(wrapper, '取消').trigger('click')
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
        expect(drafts.currentDraft?.relatedApprovals).toEqual(approvals)
        expense.items[0]!.description = '更正部门时保留的费用说明'
        vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async (_id, revision) => {
          server.draft = { ...server.draft, revision: revision + 1, department: destination }
          if (lostResponse) throw new Error('合成响应丢失')
          return { draft: server.draft, selectedDepartment: destination }
        })
        vi.mocked(getMe).mockImplementation(async () => ({ ...useAuthStore().session!, selectedDepartment: destination }))
        await choose(); await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
        expect(correctReimbursementDepartment).toHaveBeenCalledWith('draft-1', expect.any(Number), destination.id, undefined)
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(drafts.currentDraft?.department).toEqual(destination)
        expect(drafts.currentDraft?.relatedApprovals).toEqual(approvals)
        expect(drafts.files).toEqual(originalFiles)
        expect(expense.items[0]?.description).toBe('更正部门时保留的费用说明')
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(selectDepartmentFromTravelApproval).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true])('shows the load failure in the new travel department picker and can retry, mobile=%s', async (mobile) => {
    const department = server.draft.department
    const departments = [department, { id: '200', name: '示例项目部' }]
    const { wrapper } = await mountView(auth => {
      auth.session!.departments = departments
      auth.session!.selectedDepartment = null
      auth.status = 'department_required'
    }, false, mobile)
    try {
      await visibleButton(wrapper, '新开一笔').trigger('click')
      vi.mocked(selectDepartmentFromTravelApproval).mockResolvedValue({ departments, selectedDepartment: department, selectionRequired: false })
      vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('报销内容暂时无法读取'))
      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(wrapper.get('[data-testid="reimbursement-department-gate"]').text()).toContain('报销内容暂时无法读取')
      expect(visibleButton(wrapper, '重新加载报销').isVisible()).toBe(true)
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
      await visibleButton(wrapper, '重新加载报销').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => (['directory', 'list', 'detail'] as const).map(reason => ({ mobile, reason }))))(
    'explains incomplete general approval queries and preserves successful results, mobile=$mobile reason=$reason',
    async ({ mobile, reason }) => {
      const approval = { processInstanceId: 'synthetic-approved', title: '合成已通过审批',
        businessId: 'SYNTHETIC-APPROVED', status: 'COMPLETED', result: 'agree', createdAt: '2026-11-10T01:00:00Z' }
      server.draft = makeDraft({ kind: 'general', input: { ...baseInput, items: [] } })
      vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [approval], complete: false,
        incompleteReasons: [reason] })
        .mockResolvedValueOnce({ items: [approval], complete: true })
      const { wrapper } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
      try {
        const section = wrapper.get('[data-testid="general-approval-section"]')
        await section.get('button[aria-controls="general-approval-content"]').trigger('click')
        await flushPromises()
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
      await flushPromises()
        expect(section.text()).toContain('审批查询未完成')
        expect(section.text()).toContain({ directory: '部分审批模板目录未能读取', list: '部分审批列表未能读取', detail: '部分审批详情未能读取' }[reason]!)
        expect(section.text()).toContain(approval.title)
        expect(section.text()).not.toContain('暂未查到')
        await visibleButton(wrapper, '重试查询').trigger('click')
        await flushPromises()
        expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: 'synthetic-type' }, expect.any(AbortSignal))
        expect(section.text()).not.toContain('审批查询未完成')
        expect(section.text()).toContain(approval.title)
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('shows and saves general approvals in every state, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ kind: 'general', input: { ...baseInput, items: [] } })
    const passed = { processInstanceId: 'synthetic-approved', title: '合成已通过审批',
      businessId: 'SYNTHETIC-APPROVED', status: 'COMPLETED', result: 'agree', createdAt: '2026-11-10T01:00:00Z' }
    const entries = [passed,
      { ...passed, processInstanceId: 'synthetic-terminated', title: '合成已终止审批', status: 'TERMINATED' },
      { ...passed, processInstanceId: 'synthetic-refused', title: '合成已拒绝审批', result: 'refuse' },
      { ...passed, processInstanceId: 'synthetic-running', title: '合成审批中记录', status: 'RUNNING' },
    ]
    vi.mocked(listGeneralApprovals).mockResolvedValue({ complete: true, items: entries })
    vi.mocked(replaceGeneralApprovals).mockImplementation(async (_id, revision, ids) => {
      server.draft = { ...server.draft, revision: revision + 1,
        input: { ...server.draft.input, generalApprovalIds: ids,
          generalApprovalSummaries: entries.filter(entry => ids.includes(entry.processInstanceId)) } }
      return server.draft
    })
    const { wrapper, drafts } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      const section = wrapper.get('[data-testid="general-approval-section"]')
      await section.get('button[aria-controls="general-approval-content"]').trigger('click')
      await flushPromises()
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
      await flushPromises()
      expect(section.text()).toContain(passed.title)
      expect(section.text()).toContain('合成已终止审批')
      expect(section.text()).toContain('合成已拒绝审批')
      expect(section.text()).toContain('合成审批中记录')
      expect(section.findAll('.travel-approval-row')).toHaveLength(4)
      const terminated = section.findAll('.travel-approval-row')
        .find(row => row.text().includes('合成已终止审批'))!
      await terminated.get('input[type="checkbox"]').setValue(true)
      await flushPromises()
      expect(drafts.currentDraft?.input.generalApprovalIds).toEqual(['synthetic-terminated'])
      expect(drafts.currentDraft?.input.generalApprovalSummaries?.[0]?.status).toBe('TERMINATED')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('ignores a general approval save that resolves after the editor unmounts, mobile=%s', async mobile => {
    server.draft = makeDraft({ kind: 'general', input: { ...baseInput, items: [] } })
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(replaceGeneralApprovals).mockReturnValueOnce(pending.promise)
    const { wrapper, expense } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    const ids = ['synthetic-approved']
    try {
      wrapper.getComponent({ name: 'GeneralApprovalPicker' }).vm.$emit('update:modelValue', ids)
      await flushPromises()
      expect(replaceGeneralApprovals).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }

    const hydrate = vi.spyOn(expense, 'hydrateFromDraft')
    pending.resolve({ ...server.draft, revision: server.draft.revision + 1,
      input: { ...server.draft.input, generalApprovalIds: ids } })
    await flushPromises()
    expect(hydrate).not.toHaveBeenCalled()
  })

  it.each([false, true])('keeps an old unapproved general association visible and removable, mobile=%s', async (mobile) => {
    const legacy = { processInstanceId: 'synthetic-legacy-terminated', title: '合成旧终止审批',
      businessId: 'SYNTHETIC-LEGACY', status: 'TERMINATED', result: 'agree', createdAt: '2026-11-10T01:00:00Z' }
    server.draft = makeDraft({ kind: 'general', input: { ...baseInput, items: [],
      generalApprovalIds: [legacy.processInstanceId], generalApprovalSummaries: [legacy] } })
    vi.mocked(replaceGeneralApprovals).mockImplementation(async (_id, revision, ids) => {
      server.draft = { ...server.draft, revision: revision + 1,
        input: { ...server.draft.input, generalApprovalIds: ids, generalApprovalSummaries: [] } }
      return server.draft
    })
    const { wrapper, drafts } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      const section = wrapper.get('[data-testid="general-approval-section"]')
      await section.get('button[aria-controls="general-approval-content"]').trigger('click')
      await flushPromises()
      expect(section.text()).toContain(legacy.title)
      expect(section.text()).not.toContain('该关联审批未通过，请取消关联后再办理')
      const checkbox = section.get<HTMLInputElement>('.travel-approval-list input[type="checkbox"]')
      expect(checkbox.element.checked).toBe(true)
      expect(checkbox.element.disabled).toBe(false)
      await checkbox.setValue(false)
      await flushPromises()
      expect(replaceGeneralApprovals).toHaveBeenLastCalledWith(server.draft.id, 1, [], expect.any(AbortSignal))
      expect(drafts.currentDraft?.input.generalApprovalIds).toEqual([])
      expect(drafts.files).toEqual([activeFile])
      expect(section.text()).not.toContain(legacy.title)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('automatically reaches a later approval batch after an empty first batch, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ kind: 'general', input: { ...baseInput, items: [] } })
    const later = deferred<Awaited<ReturnType<typeof listGeneralApprovals>>>()
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [], complete: false, nextCursor: 'next-demo-page' })
      .mockReturnValueOnce(later.promise)
    const { wrapper } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      const section = wrapper.get('[data-testid="general-approval-section"]')
      await section.get('button[aria-controls="general-approval-content"]').trigger('click')
      await flushPromises()
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
      await flushPromises()
      expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
      expect(section.text()).toContain('正在查询审批')
      expect(section.text()).not.toContain('当前查询范围内没有符合条件的审批')
      expect(section.text()).not.toContain('继续查找')
      later.resolve({ items: [{ processInstanceId: 'synthetic-later-result', title: '合成后续命中',
        businessId: 'SYNTHETIC-LATER', status: 'COMPLETED', result: 'agree', createdAt: '2026-11-10T02:00:00Z' }], complete: true })
      await flushPromises()
      expect(section.text()).toContain('合成后续命中')
      expect(section.attributes('aria-busy')).toBe('false')
      expect(section.find('[data-testid="general-approval-query-progress"]').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('continues approval search and restores a saved approval outside the query, mobile=%s', async (mobile) => {
    const oldId = 'old-instance-with-internal-id'
    server.draft = makeDraft({ kind: 'general', input: { ...baseInput, items: [], generalApprovalIds: [oldId] } })
    const old = { processInstanceId: oldId, title: '历史采购审批', businessId: 'PUR-OLD', status: 'COMPLETED', createdAt: '2026-01-10T02:00:00Z', result: 'agree' }
    vi.mocked(getSavedGeneralApprovals).mockResolvedValue({ items: [old], failures: [], requestId: undefined })
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [], complete: false, nextCursor: 'next-demo-page' })
      .mockRejectedValueOnce(new Error('审批目录暂不可用，已保留查询进度'))
      .mockResolvedValueOnce({ items: [{ ...old, processInstanceId: 'new-result', title: '后续查询结果' }], complete: true })
    const { wrapper } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      const section = wrapper.get('[data-testid="general-approval-section"]')
      await section.get('button[aria-controls="general-approval-content"]').trigger('click')
      await flushPromises()
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
      await flushPromises()
      expect(section.text()).toContain('历史采购审批')
      expect(section.text()).toContain('PUR-OLD')
      expect(section.text()).not.toContain(oldId)
      expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
      expect(section.text()).toContain('审批目录暂不可用，已保留查询进度')
      expect(section.text()).toContain('历史采购审批')
      await visibleButton(wrapper, '重试查询').trigger('click')
      await flushPromises()
      expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: 'synthetic-type', cursor: 'next-demo-page' }, expect.any(AbortSignal))
      expect(section.text()).toContain('后续查询结果')
      expect(section.text()).toContain('已选 1 张')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps keywords local and restarts the approval search only after applying dates, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ kind: 'general', input: { ...baseInput, items: [] } })
    const oldPage = deferred<Awaited<ReturnType<typeof listGeneralApprovals>>>()
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [], complete: false, nextCursor: 'old-page' })
      .mockReturnValueOnce(oldPage.promise)
      .mockResolvedValueOnce({ items: [], complete: true })
    const { wrapper } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      const section = wrapper.get('[data-testid="general-approval-section"]')
      await section.get('button[aria-controls="general-approval-content"]').trigger('click')
      await flushPromises()
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
      await flushPromises()
      if (mobile) await visibleButton(wrapper, '筛选审批').trigger('click')
      await section.get('input[aria-label="搜索本人审批"]').setValue('差旅申请')
      expect(section.text()).not.toContain('筛选条件已修改')
      expect(section.text()).not.toContain('继续查找')
      expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
      expect(vi.mocked(listGeneralApprovals).mock.calls[1]![1].aborted).toBe(false)
      const picker = section.getComponent({ name: 'ElDatePicker' })
      picker.vm.$emit('update:modelValue', ['2026-08-01', '2026-08-30'])
      await flushPromises()
      expect(section.text()).not.toContain('日期范围已修改')
      expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
      expect(vi.mocked(listGeneralApprovals).mock.calls[1]![1].aborted).toBe(true)
      await visibleButton(wrapper, '查询审批').trigger('click')
      await flushPromises()
      expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: 'synthetic-type', from: '2026-08-01', to: '2026-08-30' }, expect.any(AbortSignal))
      oldPage.resolve({ items: [], complete: false, nextCursor: 'stale-page' })
      await flushPromises()
      expect(listGeneralApprovals).toHaveBeenCalledTimes(3)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('confirms replacing an ordinary draft found after the first department choice, mobile=%s', async (mobile) => {
    const department = { id: '100', name: '测试部门' }
    const otherDepartment = { id: '200', name: '示例项目部' }
    server.draft = makeDraft({ kind: 'general', department, input: { ...baseInput, items: [] } })
    vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [] })
    vi.mocked(selectDepartmentForGeneralReimbursement).mockResolvedValue(department)
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
    const { wrapper, drafts } = await mountView(auth => {
      auth.session!.departments = [department, otherDepartment]
      auth.session!.selectedDepartment = null
      auth.status = 'department_required'
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      expect(drafts.currentDraft).toBeNull()
      await visibleButton(wrapper, '新开一笔').trigger('click')
      const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
      expect(gate.text()).toContain('选择本次报销部门')
      expect(confirm).not.toHaveBeenCalled()
      gate.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', department.id)
      await nextTick()
      await visibleButton(wrapper, '确认部门').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledWith(expect.any(String), '新开一笔报销', expect.anything())
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('requires an explicit ordinary expense department after travel has bound another department, mobile=%s', async (mobile) => {
    const travel = { id: '100', name: '测试部门' }
    const ordinary = { id: '200', name: '示例项目部' }
    const { wrapper, drafts } = await mountView(auth => {
      auth.session!.departments = [travel, ordinary]
      auth.session!.selectedDepartment = travel
    }, false, mobile)
    try {
      await reimbursementKindInput(wrapper, 'general').setValue()
      await flushPromises()
      const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
      expect(gate.text()).toContain('选择本次报销部门')
      expect(listWorkspaceReimbursements).toHaveBeenCalledTimes(2)
      expect(drafts.currentDraft).toBeNull()
      server.draft = makeDraft({ id: 'ordinary-in-200', kind: 'general', department: ordinary })
      vi.mocked(selectDepartmentForGeneralReimbursement).mockResolvedValue(ordinary)
      gate.getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', ordinary.id)
      await nextTick()
      await visibleButton(wrapper, '确认部门').trigger('click')
      await flushPromises()
      expect(listWorkspaceReimbursements).toHaveBeenLastCalledWith({ kind: 'general', reimbursementContext: null })
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => [false, true].map(lostResponse => ({ mobile, lostResponse }))))(
    'corrects the same ordinary draft without resetting the page, mobile=$mobile lost=$lostResponse', async ({ mobile, lostResponse }) => {
      const first = { id: '100', name: '测试部门' }, second = { id: '200', name: '第二部门' }
      server.draft = makeDraft({ kind: 'general', input: canonicalNoSubsidyInput() })
      const originalFiles = structuredClone(server.files)
      const { wrapper, drafts, expense } = await mountView(auth => {
        auth.session!.departments = [first, second]
        useReimbursementDraftStore().reimbursementKind = 'general'
      }, false, mobile)
      const choose = async () => {
        await visibleButton(wrapper, '更换部门').trigger('click')
        wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', second.id)
        await nextTick()
      }
      try {
        await choose(); await visibleButton(wrapper, '取消').trigger('click')
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
        expense.items[0]!.description = '更正后继续填写的说明'
        vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async (_id, revision) => {
          server.draft = { ...server.draft, revision: revision + 1, department: second }
          if (lostResponse) throw new Error('合成响应丢失')
          return { draft: server.draft, selectedDepartment: second }
        })
        vi.mocked(getMe).mockImplementation(async () => ({ ...useAuthStore().session!, selectedDepartment: second }))
        await choose(); await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(drafts.currentDraft?.department).toEqual(second)
        expect(drafts.files).toEqual(originalFiles)
        expect(expense.items[0]?.description).toBe('更正后继续填写的说明')
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        wrapper.unmount()
        const restored = await mountView(auth => {
          auth.session!.departments = [first, second]
          auth.session!.selectedDepartment = second
          useReimbursementDraftStore().reimbursementKind = 'general'
        }, false, mobile)
        expect(restored.drafts.currentDraft?.id).toBe('draft-1')
        expect(restored.expense.items[0]?.description).toBe('更正后继续填写的说明')
        expect(restored.drafts.files).toEqual(originalFiles)
        restored.wrapper.unmount()
      } finally { wrapper.unmount() }
    })

  it.each([false, true])('keeps each kind and its materials when switching between different departments, mobile=%s', async mobile => {
    const original = { id: '100', name: '测试部门' }, second = { id: '200', name: '第二部门' }
    const records = { travel: makeDraft({ id: 'travel-current', department: original, input: canonicalNoSubsidyInput() }),
      general: makeDraft({ id: 'general-current', kind: 'general', department: second, input: canonicalNoSubsidyInput() }) }
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async request => ({ items: [records[request?.kind ?? 'travel']], total: 1 }))
    vi.mocked(getReimbursementDraft).mockImplementation(async id => id === records.travel.id ? records.travel : records.general)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({ draftId: id, revision: 1,
      items: [{ ...activeFile, id: id + '-file' }] }))
    vi.mocked(openReimbursementWorkspace).mockImplementation(async id => ({ selectedDepartment: id === records.travel.id ? original : second }))
    const { wrapper, drafts } = await mountView(auth => { auth.session!.departments = [original, second] }, false, mobile)
    try {
      expect(drafts.currentDraft?.id).toBe(records.travel.id)
      await reimbursementKindInput(wrapper, 'general').setValue(); await flushPromises()
      expect(drafts.currentDraft?.id).toBe(records.general.id)
      expect(drafts.files[0]?.id).toBe(records.general.id + '-file')
      expect(useAuthStore().session?.selectedDepartment).toEqual(second)
      await reimbursementKindInput(wrapper, 'travel').setValue(); await flushPromises()
      expect(drafts.currentDraft?.id).toBe(records.travel.id)
      expect(drafts.files[0]?.id).toBe(records.travel.id + '-file')
      expect(useAuthStore().session?.selectedDepartment).toEqual(original)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps the current kind selected if saving before a switch fails, mobile=%s', async mobile => {
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pending.promise)
    try {
      expense.items[0]!.description = '合成待保存内容'
      await nextTick()
      const general = reimbursementKindInput(wrapper, 'general')
      expect(general.element.disabled).toBe(false)
      general.element.click()
      await flushPromises()
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      expect(reimbursementKindInput(wrapper, 'travel').element.checked).toBe(true)
      pending.reject(new Error('合成保存错误'))
      await flushPromises()
      expect(reimbursementKindInput(wrapper, 'travel').element.checked).toBe(true)
      expect(general.element.checked).toBe(false)
    } finally {
      pending.resolve(server.draft)
      wrapper.unmount()
    }
  })

  it.each([false, true])('preserves the form when a lost department response reveals a real concurrent difference, mobile=%s', async mobile => {
    server.draft = makeDraft({ kind: 'general', input: canonicalNoSubsidyInput() })
    const second = { id: '200', name: '第二部门' }
    const { wrapper, expense, drafts } = await mountView(auth => {
      auth.session!.departments.push(second)
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async (_id, revision) => {
        server.draft = { ...server.draft, revision: revision + 1, department: second,
          input: { ...server.draft.input, items: [{ ...server.draft.input.items[0]!, amount: '999.00' }] } }
        throw new Error('响应丢失且服务器内容另有变化')
      })
      vi.mocked(getMe).mockImplementation(async () => ({ ...useAuthStore().session!, selectedDepartment: second }))
      await visibleButton(wrapper, '更换部门').trigger('click')
      wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', second.id)
      await nextTick(); await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
      expect(expense.items[0]?.amount).toBe('44.89')
      expect(drafts.currentDraft?.department.id).toBe('100')
      expect(useAuthStore().session?.selectedDepartment?.id).toBe('100')
      expect(wrapper.text()).toContain('响应丢失且服务器内容另有变化')
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).flatMap(kind =>
    [false, true].map(unselected => ({ mobile, kind, unselected })))))(
    'accepts a saved department correction after response loss with a different Session selection, kind=$kind mobile=$mobile unselected=$unselected',
    async ({ mobile, kind, unselected }) => {
      const target = { id: '200', name: '第二部门' }
      const approvals = kind === 'travel' ? [{ ...linkedApproval, originatorDepartmentId: 'former' }] : []
      server.draft = makeDraft({ kind, input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
        relatedApprovals: approvals, relatedApprovalCount: approvals.length })
      const { wrapper, drafts, expense } = await mountView(auth => {
        auth.session!.departments.push(target)
        useReimbursementDraftStore().reimbursementKind = kind
      }, false, mobile)
      const originalFiles = structuredClone(server.files)
      const originalItems = expense.buildDraftExpenseItems()
      try {
        vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async (_id, revision) => {
          server.draft = { ...server.draft, revision: revision + 1, department: target }
          throw new Error('合成部门响应丢失')
        })
        vi.mocked(getMe).mockImplementation(async () => ({ ...useAuthStore().session!,
          selectedDepartment: unselected ? null : { id: '100', name: '会话另选部门' } }))
        await visibleButton(wrapper, '更换部门').trigger('click')
        wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', target.id)
        await nextTick()
        await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
        expect(correctReimbursementDepartment).toHaveBeenCalledOnce()
        expect(drafts.currentDraft?.department).toEqual(target)
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(drafts.currentDraft?.relatedApprovals).toEqual(approvals)
        expect(drafts.files).toEqual(originalFiles)
        expect(expense.buildDraftExpenseItems()).toEqual(originalItems)
        expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
        expect(wrapper.find('[data-testid="reimbursement-department-gate"]').exists()).toBe(false)
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true])('rejects a lost correction when another write saved a different target department, mobile=%s', async mobile => {
    const target = { id: '200', name: '第二部门' }
    server.draft = makeDraft({ kind: 'general', input: canonicalNoSubsidyInput() })
    const { wrapper, drafts } = await mountView(auth => {
      auth.session!.departments.push(target)
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async (_id, revision) => {
        server.draft = { ...server.draft, revision: revision + 1 }
        throw new Error('合成并发写入')
      })
      vi.mocked(getMe).mockImplementation(async () => ({ ...useAuthStore().session!, selectedDepartment: target }))
      await visibleButton(wrapper, '更换部门').trigger('click')
      wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', target.id)
      await nextTick()
      await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
      expect(drafts.currentDraft?.department.id).toBe('100')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(wrapper.get('[data-testid="reimbursement-department-gate"]').text()).toContain('合成并发写入')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('adopts the department derived by saving a changed approval group without resetting work, mobile=%s', async mobile => {
    const first = { ...linkedApproval, processInstanceId: 'approval-a', title: '部门 A 出差', originatorDepartmentId: '100' }
    const second = { ...linkedApproval, processInstanceId: 'approval-b', title: '部门 B 出差', originatorDepartmentId: '200' }
    const target = { id: '200', name: '第二部门' }
    server.draft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovals: [first, second], relatedApprovalCount: 2 })
    vi.mocked(replaceReimbursementRelatedApprovals).mockImplementationOnce(async (_id, revision) => {
      // The server returns the department in the same CAS result as the saved group.
      server.draft = { ...server.draft, revision: revision + 1, department: target,
        relatedApprovals: [second], relatedApprovalCount: 1,
        relatedApprovalSummary: { count: 1, startDate: second.startDate, endDate: second.endDate } }
      return server.draft
    })
    const { wrapper, drafts, expense } = await mountView(auth => { auth.session!.departments.push(target) }, false, mobile, false, true)
    const originalItems = expense.buildDraftExpenseItems()
    const originalFiles = structuredClone(server.files)
    try {
      expect(wrapper.findAll('button').some(b => b.text() === '更换部门')).toBe(true)
      const row = wrapper.get('[data-testid="travel-approval-section"]').findAll('.travel-approval-row')
        .find(candidate => candidate.text().includes(first.title))!
      await row.get<HTMLInputElement>('input[type="checkbox"]').setValue(false)
      await flushPromises()
      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledWith('draft-1', expect.any(Number), [
        expect.objectContaining({ processInstanceId: second.processInstanceId }),
      ], expect.anything())
      expect(drafts.currentDraft?.department).toEqual(target)
      expect(drafts.currentDraft?.relatedApprovals).toEqual([second])
      expect(wrapper.get('[data-testid="reimbursement-basics-card"]').text()).toContain(target.name)
      expect(wrapper.findAll('button').some(b => b.text() === '更换部门')).toBe(false)
      expect(expense.buildDraftExpenseItems()).toEqual(originalItems)
      expect(drafts.files).toEqual(originalFiles)
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(correctReimbursementDepartment).not.toHaveBeenCalled()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => [false, true].map(multiple => ({ mobile, multiple }))))(
    'recovers an obsolete travel department by choosing its first approval without replacing content, mobile=$mobile multiple=$multiple', async ({ mobile, multiple }) => {
      server.draft = makeDraft({ department: { id: 'former', name: '原部门已撤销' }, relatedApprovals: [], relatedApprovalCount: 0,
        input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: false } })
      const { wrapper, drafts, expense } = await mountView(auth => {
        if (multiple) auth.session!.departments.push({ id: '200', name: '第二部门' })
      }, false, mobile)
      try {
        const originalItems = expense.buildDraftExpenseItems()
        const originalFiles = drafts.files.map(file => ({ ...file }))
        expect(wrapper.text()).toContain('原办理部门已变更')
        expect(wrapper.findAllComponents({ name: 'ElAlert' }).find(alert => String(alert.props('title')).includes('原办理部门已变更'))?.props('type')).toBe('warning')
        expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
        expect(wrapper.getComponent(TravelApprovalSelectorStub).props('readonly')).toBe(false)
        expect(wrapper.findAll('button').some(button => button.text().trim() === '更换部门')).toBe(false)
        await visibleButton(wrapper, '选择出差审批').trigger('click')
        wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
        await flushPromises()
        expect(correctReimbursementDepartment).toHaveBeenCalledWith('draft-1', 1, undefined, selection)
        expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(drafts.currentDraft?.department.id).toBe('100')
        expect(expense.buildDraftExpenseItems()).toEqual(originalItems)
        expect(drafts.files).toEqual(originalFiles)
        expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => ['LOCKED', 'EXPIRED', 'recovery'].map(state => ({ mobile, state }))))(
    'keeps the travel department recovery entry closed for protected drafts, mobile=$mobile state=$state', async ({ mobile, state }) => {
      server.draft = makeDraft({ department: { id: 'former', name: '原部门已撤销' },
        status: state === 'recovery' ? 'DRAFT' : state as 'LOCKED' | 'EXPIRED', recoveryPending: state === 'recovery' })
      const { wrapper } = await mountView(undefined, false, mobile)
      try {
        expect(wrapper.findAll('button').some(button => button.text().trim() === '选择出差审批')).toBe(false)
        const picker = wrapper.findComponent(TravelApprovalSelectorStub)
        if (picker.exists()) expect(picker.props('readonly')).toBe(true)
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => ['100', '200'].map(departmentId => ({ mobile, departmentId }))))(
    'corrects a renamed ordinary department with the same ID after cancel and preserves content, mobile=$mobile department=$departmentId', async ({ mobile, departmentId }) => {
      server.draft = makeDraft({ kind: 'general', department: { id: departmentId, name: '旧部门名称' }, input: canonicalNoSubsidyInput() })
      const current = { id: departmentId, name: '新部门名称' }
      vi.mocked(openReimbursementWorkspace).mockResolvedValue({ selectedDepartment: current })
      const { wrapper, drafts, expense } = await mountView(auth => {
        auth.session!.departments = [current]
        auth.session!.selectedDepartment = departmentId === '100' ? current : { id: '100', name: '测试部门' }
        useReimbursementDraftStore().reimbursementKind = 'general'
      }, false, mobile)
      try {
        const originalItems = expense.buildDraftExpenseItems()
        const originalFiles = drafts.files.map(file => ({ ...file }))
        expect(wrapper.text()).toContain('原办理部门已变更')
        await visibleButton(wrapper, '更换部门').trigger('click')
        expect(visibleButton(wrapper, '确认更换').attributes('disabled')).toBeUndefined()
        await visibleButton(wrapper, '取消').trigger('click')
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
        expect(drafts.currentDraft?.department.name).toBe('旧部门名称')
        await visibleButton(wrapper, '更换部门').trigger('click')
        await visibleButton(wrapper, '确认更换').trigger('click')
        await flushPromises()
        expect(correctReimbursementDepartment).toHaveBeenCalledWith('draft-1', 2, departmentId, undefined)
        expect(drafts.currentDraft?.department).toEqual(current)
        expect(expense.buildDraftExpenseItems()).toEqual(originalItems)
        expect(drafts.files).toEqual(originalFiles)
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      } finally { wrapper.unmount() }
    })

  it.each([false, true])('lets a single-department user correct an obsolete general department, mobile=%s', async mobile => {
    server.draft = makeDraft({ kind: 'general', department: { id: 'former', name: '原部门已撤销' }, input: canonicalNoSubsidyInput() })
    const { wrapper, drafts } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      expect(wrapper.text()).toContain('原办理部门已变更')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      await visibleButton(wrapper, '更换部门').trigger('click')
      expect(visibleButton(wrapper, '确认更换').attributes('disabled')).toBeUndefined()
      await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(drafts.currentDraft?.department.id).toBe('100')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('restores the current ordinary draft across the Session department, mobile=%s', async mobile => {
    const original = { id: '100', name: '测试部门' }, destination = { id: '200', name: '第二部门' }
    server.draft = makeDraft({ kind: 'general', department: destination, input: canonicalNoSubsidyInput() })
    const { wrapper, drafts } = await mountView(auth => {
      auth.session!.departments = [original, destination]
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      expect(openReimbursementWorkspace).toHaveBeenCalledOnce()
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(useAuthStore().session?.selectedDepartment).toEqual(destination)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('does not carry a pending new travel reimbursement into the general workspace, mobile=%s', async (mobile) => {
    const department = { id: '100', name: '测试部门' }
    const otherDepartment = { id: '200', name: '示例项目部' }
    server.draft = makeDraft({ kind: 'general', department, input: { ...baseInput, items: [] } })
    vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [] })
    vi.mocked(selectDepartmentForGeneralReimbursement).mockResolvedValue(department)
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
    const { wrapper, drafts } = await mountView(auth => {
      auth.session!.departments = [department, otherDepartment]
      auth.session!.selectedDepartment = null
      auth.status = 'department_required'
    }, false, mobile)
    try {
      await visibleButton(wrapper, '新开一笔').trigger('click')
      await reimbursementKindInput(wrapper, 'general').setValue()
      await flushPromises()
      const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
      gate.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', department.id)
      await nextTick()
      await visibleButton(wrapper, '确认部门').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(confirm).not.toHaveBeenCalled()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps a restored general welfare expense ready without the travel-only subtype, mobile=%s', async (mobile) => {
    const file = {
      ...activeFile,
      ocrResult: {
        fileId: activeFile.id, type: 'invoice', categoryId: 'employee_welfare',
        categoryName: '福利费', date: '2026-09-01', description: '合成福利费票据',
        amount: '44.89', receiptCount: 1, source: 'ocr', confidence: '0.95',
        warnings: ['WELFARE_TYPE_NEEDS_CONFIRMATION'], status: 'recognized', error: null,
      },
    } satisfies ReimbursementDraftFile
    server.files = [file]
    server.draft = makeDraft({
      kind: 'general',
      input: { ...baseInput, items: [{
        ...baseInput.items[0]!, category: 'employee_welfare', subjectValue: 'synthetic-welfare',
      }] },
    })
    vi.mocked(getOaReimbursementOptions).mockResolvedValue({
      ...options, travelProfiles: [],
      subjectOptions: [{ value: 'synthetic-welfare', label: '福利费', categoryId: 'employee_welfare', key: null }],
    })
    const { wrapper, expense } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      await openReviewStep(wrapper, mobile)
      expect(expense.items[0]).toMatchObject({ subjectValue: 'synthetic-welfare', warnings: ['WELFARE_TYPE_NEEDS_CONFIRMATION'] })
      expect(expense.itemReadinessError).toBe('')
      expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('')
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => [false, true].map(lostResponse => ({ mobile, lostResponse }))))(
    'shows general approvals inline and saves selection changes, mobile=$mobile lost=$lostResponse', async ({ mobile, lostResponse }) => {
    const approval = {
      processInstanceId: 'synthetic-purchase', title: '示例采购审批', businessId: 'PUR-01',
      status: 'COMPLETED', result: 'agree', createdAt: '2026-09-01T00:00:00Z',
    }
    server.draft = makeDraft({ kind: 'general', input: { ...baseInput, trip: null, items: [] } })
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({
      items: [approval, ...Array.from({ length: 12 }, (_, i) => ({
        ...approval, processInstanceId: `synthetic-approval-${i}`, title: `示例审批 ${i + 1}`,
      }))], complete: true,
    })
    vi.mocked(replaceGeneralApprovals).mockImplementation(async (_id, revision, ids) => {
      server.draft = { ...server.draft, revision: revision + 1,
        input: { ...server.draft.input, generalApprovalIds: ids } }
      if (lostResponse && revision === 1) throw new Error('保存响应丢失')
      return server.draft
    })
    const { wrapper, drafts } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      const basics = wrapper.get('[data-testid="reimbursement-basics-card"]')
      const section = basics.get('[data-testid="general-approval-section"]')
      expect(section.isVisible()).toBe(true)
      const form = basics.get('.general-accounting-form')
      expect(form.element.compareDocumentPosition(section.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      const content = section.get('#general-approval-content')
      const toggle = section.get('button[aria-controls="general-approval-content"]')
      expect(toggle.attributes('aria-expanded')).toBe('false')
      expect(content.isVisible()).toBe(false)
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      await toggle.trigger('click')
      await flushPromises()
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
      await flushPromises()
      expect(section.text()).toContain('已通过')
      expect(listGeneralApprovals).toHaveBeenCalledWith({ processCode: 'synthetic-type' }, expect.any(AbortSignal))
      expect(toggle.attributes('aria-expanded')).toBe('true')
      expect(toggle.attributes('aria-label')).toBe('收起关联审批单')
      const filters = section.get('#general-approval-filters')
      expect(filters.isVisible()).toBe(!mobile)
      const checkbox = () => section.findAll<HTMLInputElement>('.travel-approval-list input[type="checkbox"]')[0]!
      const rows = () => section.findAll('.travel-approval-row')
      expect(rows()).toHaveLength(10)
      await checkbox().setValue(true)
      await flushPromises()
      expect(replaceGeneralApprovals).toHaveBeenLastCalledWith(server.draft.id, 1, [approval.processInstanceId], expect.any(AbortSignal))
      expect(section.text()).toContain('已选 1 张')
      expect(drafts.revisionConflict).toBe(false)
      expect(drafts.mutationError).toBe('')
      const pagination = section.get('.approval-pagination')
      await pagination.get('button.btn-next').trigger('click')
      expect(rows()).toHaveLength(3)
      expect(checkbox().element.checked).toBe(false)
      expect(section.text()).toContain('已选 1 张')
      await pagination.get('button.btn-prev').trigger('click')
      expect(checkbox().element.checked).toBe(true)
      await toggle.trigger('click')
      await flushPromises()
      expect(content.isVisible()).toBe(false)
      expect(section.get('.travel-approval-count').text()).toBe('已选 1 张')
      expect(replaceGeneralApprovals).toHaveBeenCalledTimes(1)
      await toggle.trigger('click')
      await flushPromises()
      expect(checkbox().element.checked).toBe(true)
      if (mobile) await section.get('button[aria-label="筛选审批"]').trigger('click')
      expect(filters.isVisible()).toBe(true)
      const picker = section.getComponent({ name: 'ElDatePicker' })
      picker.vm.$emit('update:modelValue', ['2026-08-01', '2026-08-30'])
      await filters.get('input[aria-label="搜索本人审批"]').setValue('示例差旅')
      await filters.get('.travel-query-button').trigger('click')
      await flushPromises()
      expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: 'synthetic-type',
        from: '2026-08-01', to: '2026-08-30',
      }, expect.any(AbortSignal))
      expect(section.text()).toContain(approval.title)
      expect(checkbox().element.checked).toBe(true)
      vi.mocked(replaceGeneralApprovals).mockRejectedValueOnce(new Error('示例：保存失败'))
      await checkbox().setValue(false)
      await flushPromises()
      expect(section.text()).toContain('示例：保存失败')
      expect(checkbox().element.checked).toBe(true)
      await checkbox().setValue(false)
      await flushPromises()
      expect(replaceGeneralApprovals).toHaveBeenLastCalledWith(server.draft.id, 2, [], expect.any(AbortSignal))
      expect(section.text()).toContain('已选 0 张')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('counts incomplete general subjects and locates the first in display order, mobile=%s', async mobile => {
    const item = { ...baseInput.items[0]!, category: 'office' as const }
    server.draft = makeDraft({ kind: 'general', input: { ...baseInput, items: [
      { ...item, subjectValue: 'office', description: '已选科目' },
      { ...item, subjectValue: 'retired', date: '2026-09-03', description: '停用科目' },
      { ...item, subjectValue: undefined, date: '2026-09-02', description: '未选科目' },
    ] } })
    vi.mocked(getOaReimbursementOptions).mockResolvedValue({
      ...options, travelProfiles: [],
      subjectOptions: [{ value: 'office', label: '办公费', categoryId: 'office', key: null }],
    })
    const { wrapper, expense } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, true, mobile)
    try {
      const review = wrapper.get('[data-testid="review-overview"]')
      const subject = () => review.findAll('dd').at(-1)!
      const select = wrapper.get('input[aria-label="费用科目：未选科目"]')
      const description = select.element.closest('tr, .expense-mobile-card')!.querySelector('[data-expense-focus-id]')!
      vi.spyOn(description, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
      const scroll = observeScrollIntoView()
      await openReviewStep(wrapper, mobile)
      expect(subject().text()).toBe('还有 2 笔待选择')
      await subject().get('button').trigger('click')
      await flushPromises()
      expect(select.isVisible()).toBe(true)
      expect(document.activeElement).toBe(select.element)
      expect(scroll.mock.contexts.at(-1)).toBe(select.element)
      for (const row of expense.items) row.subjectValue = 'office'
      await nextTick()
      expect(subject().text()).toBe('办公费')
      expense.items = []
      await nextTick()
      expect(subject().text()).toBe('—')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('restores each reimbursement workspace and its materials, mobile=%s', async (mobile) => {
    const travel = makeDraft({ id: 'travel-draft' })
    const general = makeDraft({
      id: 'general-draft',
      kind: 'general',
      input: {
        ...structuredClone(baseInput),
        items: [{ ...baseInput.items[0]!, subjectValue: 'synthetic-office', description: '合成办公采购' }],
      },
    })
    vi.mocked(getOaReimbursementOptions).mockImplementation(async request => request?.kind === 'general'
      ? { ...options, travelProfiles: [], subjectOptions: [{ value: 'synthetic-office', label: '办公费', key: null, categoryId: 'office' }] }
      : options)
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async request => ({
      items: [request?.kind === 'general' ? general : travel], total: 1,
    }))
    vi.mocked(getReimbursementDraft).mockImplementation(async id => id === general.id ? general : travel)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({
      draftId: id, revision: 1,
      items: [{ ...activeFile, id: id === general.id ? 'general-file' : 'travel-file' }],
    }))
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      expect(drafts.currentDraft?.id).toBe(travel.id)
      expect(drafts.files.map(file => file.id)).toEqual(['travel-file'])
      expect(reimbursementKindInput(wrapper, 'travel').element.checked).toBe(true)
      expect(reimbursementKindInput(wrapper, 'general').element.checked).toBe(false)
      const header = wrapper.get('[data-testid="reimbursement-workspace-start"]')
      expect(header.text()).not.toContain('核对补助')
      const switcher = wrapper.get('[role="radiogroup"][aria-label="报销类型"]').element
      const title = wrapper.get('#page-title').element
      expect(title.compareDocumentPosition(switcher) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      const scroll = observeScrollIntoView()
      await reimbursementKindInput(wrapper, 'general').setValue()
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(general.id)
      expect(wrapper.get('[role="radiogroup"][aria-label="报销类型"]').element).toBe(switcher)
      expect(title.textContent).toContain('普通费用报销申请')
      expect(header.text()).not.toContain('选择报销主体与预算代码')
      expect(scroll).not.toHaveBeenCalled()
      if (mobile) expect(wrapper.findAll('.mobile-step-nav button')).toHaveLength(3)
      expect(drafts.currentDraft?.input.items[0]?.description).toBe('合成办公采购')
      const basics = wrapper.get('[data-testid="reimbursement-basics-card"]')
      expect(basics.find('[aria-label="报销主体"]').exists()).toBe(true)
      expect(basics.find('[aria-label="预算代码"]').exists()).toBe(true)
      expect(basics.text()).not.toContain('报销事由')
      await openReviewStep(wrapper, mobile)
      const review = wrapper.get('[data-testid="review-overview"]')
      expect(review.text()).toContain('报销主体')
      expect(review.text()).toContain('报销部门')
      const approvals = review.findAll('button').find(button => button.text() === '查看关联审批')!
      await approvals.trigger('click')
      await flushPromises()
      expect(scroll.mock.contexts.at(-1)).toBe(wrapper.get('#general-approval-anchor').element)
      expect(document.activeElement).toBe(wrapper.get('#general-approval-anchor').element)
      expect(wrapper.get('[data-testid="general-approval-section"]').isVisible()).toBe(true)
      expect(wrapper.get('#general-approval-content').isVisible()).toBe(true)
      expect(drafts.files.map(file => file.id)).toEqual(['general-file'])
      expect(reimbursementKindInput(wrapper, 'general').element.checked).toBe(true)
      await reimbursementKindInput(wrapper, 'travel').setValue()
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(travel.id)
      expect(drafts.files.map(file => file.id)).toEqual(['travel-file'])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows settings only to administrators and links the correct presentation (mobile=%s)', async (mobile) => {
    let authority!: ReturnType<typeof useAuthStore>
    const { wrapper } = await mountView((auth) => { authority = auth; auth.session!.isAdmin = false }, false, mobile)
    expect(wrapper.find('.hero-links a').exists()).toBe(false)
    expect(wrapper.get('.hero-links').findAll('button, a').map((item) => item.text()))
      .toEqual(['报销记录', '新开一笔'])
    authority.session!.isAdmin = true; await nextTick()
    expect(wrapper.get('.hero-links').findAll('button, a').map((item) => item.text()))
      .toEqual(['系统设置', '报销记录', '新开一笔'])
    const settings = wrapper.get('.hero-links a.hero-link')
    expect(settings.attributes('data-to')).toBe(mobile ? '/m/settings' : '/admin/settings')
    const history = wrapper.get('.hero-links button[aria-haspopup="dialog"]')
    expect(history.text()).toBe('报销记录')
    expect(history.attributes('aria-haspopup')).toBe('dialog')
    wrapper.unmount()
  })

  it.each([false, true])('prepares a blank form when the expired current was removed by cleanup, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'EXPIRED', input: canonicalNoSubsidyInput() })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    vi.mocked(createReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('报销已被清理'), {
      isAxiosError: true, response: { status: 404, data: { error: { code: 'REIMBURSEMENT_DRAFT_NOT_FOUND', message: '报销已被清理' } } },
    }))
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('draft-created')
    expect(expense.items).toEqual([])
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(createReimbursementDraft).toHaveBeenCalledTimes(2)
    expect(vi.mocked(createReimbursementDraft).mock.calls[1]![1]).toEqual(expect.objectContaining({ reuseExisting: true }))
    expect(vi.mocked(createReimbursementDraft).mock.calls[1]![1]).not.toHaveProperty('replaceCurrent')
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('saves the original draft and restores its receipts on return, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ input: canonicalNoSubsidyInput() })
    const coworkerDraft = makeDraft({
      id: 'synthetic-delegate-draft', department: coworkerDepartment,
      input: { ...canonicalNoSubsidyInput(), items: [] },
    })
    vi.mocked(listReimbursementEmployees).mockResolvedValue([
      { name: coworker.name, userId: 'synthetic-same-name', departmentNames: ['合成采购部'] },
      { ...coworker, departmentNames: [coworkerDepartment.name, '合成项目部'] },
    ])
    vi.mocked(prepareReimbursementContext).mockImplementation(async (userId) => {
      expect(server.draft.input.items[0]?.description).toBe('切换前保存的费用说明')
      return userId ? sessions.delegated : sessions.personal
    })
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async (request) => ({
      items: [request?.reimbursementContext ? coworkerDraft : server.draft], total: 1,
    }))
    vi.mocked(getReimbursementDraft).mockImplementation(async (id, request) => {
      if (id === coworkerDraft.id) {
        expect(request?.reimbursementContext).toBe(sessions.delegated.reimbursementContext)
        return coworkerDraft
      }
      return server.draft
    })
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id) => id === coworkerDraft.id
      ? { draftId: coworkerDraft.id, revision: coworkerDraft.revision, items: [] }
      : { draftId: server.draft.id, revision: server.draft.revision, items: server.files })
    const { wrapper, expense, drafts } = await mountView((auth) => { auth.session = sessions.personal }, false, mobile)
    try {
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('为本人报销')
      expect(drafts.files).toEqual([activeFile])
      expense.items[0]!.description = '切换前保存的费用说明'
      await nextTick()
      await wrapper.get('[data-testid="select-reimbursement-employee"]').trigger('click')
      await wrapper.get('input[aria-label="员工姓名或 userId"]').setValue(coworker.name)
      await wrapper.get('.employee-search').trigger('submit')
      await flushPromises()
      const matches = wrapper.findAll('.employee-match')
      expect(matches).toHaveLength(2)
      expect(matches[0]!.text()).toContain('合成采购部')
      expect(matches[0]!.text()).toContain('synthetic-same-name')
      expect(matches[1]!.text()).toContain('合成同事部门、合成项目部')
      expect(matches[1]!.text()).toContain(coworker.userId)
      await matches[1]!.trigger('click')
      await flushPromises()
      expect(prepareReimbursementContext).toHaveBeenCalledWith(coworker.userId, expect.any(AbortSignal))
      expect(updateReimbursementDraft).toHaveBeenCalledWith(
        server.draft.id, 1, expect.objectContaining({ items: [expect.objectContaining({ description: '切换前保存的费用说明' })] }),
        expect.anything(),
      )
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('正在为合成同事报销')
      expect(wrapper.getComponent(TravelApprovalSelectorStub).props('delegated')).toBe(true)
      expect(drafts.currentDraft?.id).toBe(coworkerDraft.id)
      expect(drafts.files).toEqual([])
      await wrapper.get('[data-testid="return-to-personal-reimbursement"]').trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('为本人报销')
      expect(wrapper.getComponent(TravelApprovalSelectorStub).props('delegated')).toBe(false)
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(drafts.files).toEqual([activeFile])
      expect(expense.items[0]?.description).toBe('切换前保存的费用说明')
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['unchanged', 'department', 'renamed', 'replaced'].map(state => ({ mobile, state }))))(
    'adopts a consistent employee workspace across department changes and rejects replacement, mobile=$mobile state=$state',
    async ({ mobile, state }) => {
      server.draft = makeDraft({ input: canonicalNoSubsidyInput() })
      const first = { id: '300', name: '合成同事原部门' }
      const second = { id: '400', name: '合成同事新部门' }
      const targetSession = { ...sessions.delegated, departments: [first, second], selectedDepartment: first }
      const targetFile = { ...activeFile, id: 'synthetic-coworker-source' }
      const initial = makeDraft({
        id: 'synthetic-coworker-current', department: first,
        input: { ...canonicalNoSubsidyInput(), items: [{ ...canonicalNoSubsidyInput().items[0]!, sourceFileId: targetFile.id }] },
        relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
      })
      const latest = {
        ...initial, revision: state === 'unchanged' ? 1 : 2,
        department: state === 'department' ? second : state === 'renamed' ? { ...first, name: '合成同事更名部门' } : first,
        workspaceRetired: state === 'replaced',
      }
      vi.mocked(listReimbursementEmployees).mockResolvedValue([coworker])
      vi.mocked(prepareReimbursementContext).mockResolvedValue(targetSession)
      vi.mocked(listWorkspaceReimbursements).mockImplementation(async request => ({
        items: [request?.reimbursementContext ? initial : server.draft], total: 1,
      }))
      vi.mocked(getReimbursementDraft).mockImplementation(async (id, request) => {
        if (id !== initial.id) return server.draft
        expect(request?.reimbursementContext).toBe(targetSession.reimbursementContext)
        return latest
      })
      vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id, request) => {
        if (id !== initial.id) return { draftId: id, revision: server.draft.revision, items: server.files }
        expect(request?.reimbursementContext).toBe(targetSession.reimbursementContext)
        return { draftId: id, revision: latest.revision, items: [targetFile] }
      })
      const { wrapper, drafts, expense } = await mountView(auth => { auth.session = sessions.personal }, false, mobile)
      try {
        await selectCoworker(wrapper)
        if (state === 'replaced') {
          expect(useAuthStore().session?.user.userId).toBe(sessions.personal.user.userId)
          expect(drafts.currentDraft?.id).toBe(server.draft.id)
          expect(drafts.files).toEqual(server.files)
          expect(wrapper.text()).toContain('目标报销已发生变化，请重新选择报销人')
        } else {
          expect(useAuthStore().session?.user.userId).toBe(coworker.userId)
          expect(drafts.currentDraft).toMatchObject({
            id: initial.id, revision: latest.revision, department: latest.department,
            input: latest.input, relatedApprovals: initial.relatedApprovals,
          })
          expect(drafts.files).toEqual([targetFile])
          expect(expense.items[0]?.sourceFileId).toBe(targetFile.id)
          expect(expense.items[0]?.description).toBe(initial.input.items[0]!.description)
          expect(wrapper.text()).not.toContain('目标报销已发生变化，请重新选择报销人')
        }
        expect(openReimbursementWorkspace).not.toHaveBeenCalled()
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
        expect(submitOaReimbursement).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('shows workspace loading in the title while delegation is disabled, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ input: canonicalNoSubsidyInput() })
    const workspace = deferred<Awaited<ReturnType<typeof listWorkspaceReimbursements>>>()
    vi.mocked(listWorkspaceReimbursements).mockReturnValueOnce(workspace.promise)
    const { wrapper } = await mountView((auth) => { auth.session = sessions.personal }, false, mobile)
    try {
      const selector = wrapper.get('[data-testid="select-reimbursement-employee"]')
      const status = wrapper.get('[data-testid="autosave-status"]')
      expect(wrapper.find('.content-card[aria-busy="true"]').exists()).toBe(true)
      expect(status.text()).toBe('加载中')
      expect(selector.attributes('disabled')).toBeDefined()
      expect(wrapper.find('.reimbursement-subject .reimbursement-switch-note').exists()).toBe(false)

      workspace.resolve({ items: [server.draft], total: 1 })
      await flushPromises()
      expect(status.text()).toBe('已保存')
      expect(selector.attributes('disabled')).toBeUndefined()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('holds a switch during upload and keeps the original when target loading fails, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ input: canonicalNoSubsidyInput() })
    vi.mocked(listReimbursementEmployees).mockResolvedValue([coworker])
    vi.mocked(prepareReimbursementContext).mockResolvedValue(sessions.delegated)
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async (request) => {
      if (request?.reimbursementContext) throw new Error('目标报销不可用')
      return { items: [server.draft], total: 1 }
    })
    const { wrapper, drafts } = await mountView((auth) => { auth.session = sessions.personal }, false, mobile)
    try {
      drafts.processingFiles = true
      await nextTick()
      const delegate = wrapper.get('[data-testid="select-reimbursement-employee"]')
      expect(delegate.attributes('disabled')).toBeDefined()
      expect(delegate.text()).toBe('材料处理中')
      expect(wrapper.find('.reimbursement-subject .reimbursement-switch-note').exists()).toBe(false)
      drafts.processingFiles = false
      await nextTick()
      await selectCoworker(wrapper)
      expect(wrapper.text()).toContain('目标报销不可用')
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('为本人报销')
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(drafts.files).toEqual([activeFile])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows the autosave after materials without an extra delegation row, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ input: canonicalNoSubsidyInput() })
    const { wrapper, drafts, expense } = await mountView(auth => { auth.session = sessions.personal }, false, mobile)
    const save = deferred<void>()
    const persist = vi.mocked(updateReimbursementDraft).getMockImplementation()!
    vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (...args) => {
      await save.promise
      return persist(...args)
    })
    vi.useFakeTimers()
    try {
      drafts.processingFiles = true
      await nextTick()
      expect(wrapper.get('[data-testid="select-reimbursement-employee"]').text()).toBe('材料处理中')
      expense.items[0]!.description = '材料处理后更新说明'
      drafts.processingFiles = false
      await vi.advanceTimersByTimeAsync(650)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('保存中')
      expect(wrapper.find('.reimbursement-subject .reimbursement-switch-note').exists()).toBe(false)
      save.resolve()
      await flushPromises()
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    } finally { save.resolve(); wrapper.unmount() }
  })

  it.each([false, true])('shows return progress in the header and a separate failure, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ department: coworkerDepartment, input: canonicalNoSubsidyInput() })
    const returning = deferred<never>()
    vi.mocked(prepareReimbursementContext).mockReturnValueOnce(returning.promise)
    vi.mocked(fetchReadiness).mockRejectedValueOnce(new Error('合成服务失败'))
    const { wrapper } = await mountView(auth => { auth.session = sessions.delegated }, false, mobile)
    try {
      const button = wrapper.get('[data-testid="return-to-personal-reimbursement"]')
      await button.trigger('click')
      expect(wrapper.get('.save-indicator').text()).toBe('切换中')
      expect(wrapper.find('.reimbursement-subject .reimbursement-switch-note').exists()).toBe(false)
      returning.reject(new Error('合成返回本人失败'))
      await flushPromises()
      const notice = mobile ? '[data-testid="mobile-workspace-notice"]' : '.reimbursement-switch-error'
      expect(wrapper.get(notice).text()).toContain('合成返回本人失败')
      expect(button.attributes('disabled')).toBeUndefined()
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('正在为合成同事报销')
      await wrapper.get(`${notice} [aria-label="收起提示"]`).trigger('click')
      if (!mobile) expect(wrapper.find(notice).exists()).toBe(false)
      const service = wrapper.get('.workspace-service-status.actionable-alert--compact')
      expect(service.text()).toContain('服务暂不可用')
      expect(service.get('button').text()).toBe('重新检查服务')
      expect(button.attributes('disabled')).toBeUndefined()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('blocks a switch when the original input cannot be saved, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ input: canonicalNoSubsidyInput() })
    vi.mocked(listReimbursementEmployees).mockResolvedValue([coworker])
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('合成保存失败'), {
      isAxiosError: true, response: { status: 422, data: { error: { message: '合成保存失败' } } },
    }))
    const { wrapper, expense, drafts } = await mountView((auth) => { auth.session = sessions.personal }, false, mobile)
    try {
      expense.items[0]!.description = '待保存的合成说明'
      await nextTick()
      await selectCoworker(wrapper)
      expect(wrapper.text()).toContain('合成保存失败')
      expect(prepareReimbursementContext).not.toHaveBeenCalled()
      expect(expense.items[0]?.description).toBe('待保存的合成说明')
      expect(drafts.files).toEqual([activeFile])
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => [
    { mobile, status: 403, code: 'REIMBURSEMENT_DELEGATION_FORBIDDEN' },
    { mobile, status: 503, code: 'REIMBURSEMENT_DELEGATION_INVALID' },
  ]))('preserves edits until returning to personal reimbursement is confirmed, $code mobile=$mobile', async ({ mobile, status, code }) => {
    server.draft = makeDraft({ id: 'revoked-delegate', department: coworkerDepartment, input: canonicalNoSubsidyInput() })
    const ownDraft = makeDraft({ id: 'own-draft', input: canonicalNoSubsidyInput() })
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async request => ({
      items: [request?.reimbursementContext === null ? ownDraft : server.draft], total: 1,
    }))
    vi.mocked(getReimbursementDraft).mockImplementation(async id => id === ownDraft.id ? ownDraft : server.draft)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({
      draftId: id, revision: 1, items: id === ownDraft.id ? [] : [activeFile],
    }))
    vi.mocked(prepareReimbursementContext).mockResolvedValue(sessions.personal)
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('合成撤权'), {
      isAxiosError: true, response: { status, data: { error: { code } } },
    }))
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
      .mockResolvedValue('confirm' as never)
    const { wrapper, expense, drafts } = await mountView(auth => { auth.session = sessions.delegated }, false, mobile)
    try {
      await nextTick()
      expense.items[0]!.description = '撤权前未保存的说明'
      await nextTick()
      const returnButton = wrapper.get('[data-testid="return-to-personal-reimbursement"]')
      await returnButton.trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(prepareReimbursementContext).not.toHaveBeenCalled()
      expect(expense.items[0]?.description).toBe('撤权前未保存的说明')
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(drafts.files).toEqual([activeFile])
      expect(wrapper.text()).toContain('代报权限已失效，请返回本人报销')
      vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('合成本人草稿读取失败'))
      await returnButton.trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(prepareReimbursementContext).toHaveBeenCalledOnce()
      expect(wrapper.text()).toContain('合成本人草稿读取失败')
      expect(expense.items[0]?.description).toBe('撤权前未保存的说明')
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(drafts.files).toEqual([activeFile])
      await returnButton.trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(3)
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      expect(prepareReimbursementContext).toHaveBeenCalledWith(null, expect.anything())
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('为本人报销')
      expect(drafts.currentDraft?.id).toBe(ownDraft.id)
      expect(server.draft.input.items[0]?.description).toBe('机场至酒店')
    } finally { wrapper.unmount() }
  })

  it.each([
    { mobile: false, blocker: 'conflict' },
    { mobile: true, blocker: 'conflict' },
    { mobile: false, blocker: 'ocr' },
    { mobile: true, blocker: 'ocr' },
  ])('checks delegation before bypassing $blocker on return, mobile=$mobile', async ({ mobile, blocker }) => {
    server.draft = makeDraft({ id: 'blocked-delegate', department: coworkerDepartment, input: canonicalNoSubsidyInput() })
    const ownDraft = makeDraft({ id: 'own-draft', input: canonicalNoSubsidyInput() })
    const delegatedFile = blocker === 'ocr' ? { ...activeFile, ocrStatus: 'RUNNING' as const } : activeFile
    const ownSession = blocker === 'conflict' ? {
      ...sessions.personal,
      departments: [...sessions.personal.departments, coworkerDepartment],
      selectedDepartment: null,
    } : sessions.personal
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async request => ({
      items: [request?.reimbursementContext === null ? ownDraft : server.draft], total: 1,
    }))
    vi.mocked(getReimbursementDraft).mockImplementation(async id => id === ownDraft.id ? ownDraft : server.draft)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({
      draftId: id, revision: 1, items: id === ownDraft.id ? [] : [delegatedFile],
    }))
    vi.mocked(getMe).mockResolvedValueOnce(sessions.delegated)
      .mockRejectedValueOnce(Object.assign(new Error('合成撤权'), {
        isAxiosError: true,
        response: {
          status: 403, data: { error: { code: blocker === 'conflict'
            ? 'REIMBURSEMENT_CONTEXT_INVALID' : 'REIMBURSEMENT_DELEGATION_FORBIDDEN' } },
        },
      }))
    vi.mocked(prepareReimbursementContext).mockResolvedValue(ownSession)
    vi.mocked(openReimbursementWorkspace).mockResolvedValue({ selectedDepartment: ownDraft.department })
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, expense, drafts } = await mountView(auth => { auth.session = sessions.delegated }, false, mobile)
    try {
      await nextTick()
      expense.items[0]!.description = '必须确认的未保存说明'
      if (blocker === 'conflict') drafts.revisionConflict = true
      await nextTick()
      const returnButton = wrapper.get('[data-testid="return-to-personal-reimbursement"]')
      await returnButton.trigger('click')
      await flushPromises()
      expect(getMe).toHaveBeenCalledWith(sessions.delegated.reimbursementContext, expect.any(AbortSignal))
      expect(prepareReimbursementContext).not.toHaveBeenCalled()
      expect(confirm).not.toHaveBeenCalled()
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(expense.items[0]?.description).toBe('必须确认的未保存说明')
      await returnButton.trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('为本人报销')
      expect(drafts.currentDraft?.id).toBe(ownDraft.id)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('returns to an existing personal draft during an OA option outage, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ id: 'delegate-draft', department: coworkerDepartment, input: canonicalNoSubsidyInput() })
    const ownDraft = makeDraft({ id: 'own-draft', input: canonicalNoSubsidyInput() })
    const ownFile = { ...activeFile, id: 'own-file', name: '本人票据.png' }
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async request => ({
      items: [request?.reimbursementContext === null ? ownDraft : server.draft], total: 1,
    }))
    vi.mocked(getReimbursementDraft).mockImplementation(async id => id === ownDraft.id ? ownDraft : server.draft)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({
      draftId: id, revision: 1, items: id === ownDraft.id ? [ownFile] : [activeFile],
    }))
    vi.mocked(prepareReimbursementContext).mockResolvedValue(sessions.personal)
    vi.mocked(getOaReimbursementOptions).mockImplementation(async request => {
      if (request?.reimbursementContext === null) throw new Error('合成 OA 选项暂时不可用')
      return options
    })
    const { wrapper, drafts } = await mountView(auth => { auth.session = sessions.delegated }, false, mobile)
    try {
      await wrapper.get('[data-testid="return-to-personal-reimbursement"]').trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('为本人报销')
      expect(drafts.currentDraft?.id).toBe(ownDraft.id)
      expect(drafts.files).toEqual([ownFile])
      expect(drafts.reimbursementOptionsError).toBe('合成 OA 选项暂时不可用')
      expect(wrapper.get('[data-attention-target="options"]').get('.el-alert--error').text()).toContain('暂时无法读取报销表单')
      expect(wrapper.get('[data-testid="reimbursement-attention"]').element
        .closest('.attention-notice')?.classList.contains('attention-notice--warning')).toBe(false)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      await visibleButton(wrapper, '刷新表单与审批').trigger('click')
      await flushPromises()
      expect(drafts.reimbursementOptionsError).toBe('')
      expect(drafts.currentDraft?.id).toBe(ownDraft.id)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('loads categories when delegating before choosing a personal department, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ id: 'cold-delegate', department: coworkerDepartment, input: canonicalNoSubsidyInput() })
    const categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    vi.mocked(getExpenseCategories).mockResolvedValue(categories)
    vi.mocked(listReimbursementEmployees).mockResolvedValue([coworker])
    vi.mocked(prepareReimbursementContext).mockResolvedValue(sessions.delegated)
    const { wrapper, expense, drafts } = await mountView(auth => {
      auth.session = { ...sessions.personal, departments: [...sessions.personal.departments, coworkerDepartment],
        selectedDepartment: null }
      auth.status = 'department_required'
    }, false, mobile)
    try {
      expense.categories = []
      expect(getExpenseCategories).not.toHaveBeenCalled()
      await selectCoworker(wrapper)
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(getExpenseCategories).toHaveBeenCalledOnce()
      expect(expense.manualCategories).toEqual(categories)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('accepts exact userId after DingTalk denies name search, mobile=%s', async (mobile) => {
    vi.mocked(listReimbursementEmployees).mockRejectedValueOnce(Object.assign(new Error('姓名搜索需要钉钉权限'), {
      isAxiosError: true, response: { status: 502, data: { error: { code: 'REIMBURSEMENT_EMPLOYEE_SEARCH_UNAVAILABLE' } } },
    })).mockResolvedValueOnce([coworker])
    const { wrapper } = await mountView((auth) => { auth.session = sessions.personal }, false, mobile)
    try {
      await wrapper.get('[data-testid="select-reimbursement-employee"]').trigger('click')
      const query = wrapper.get('input[aria-label="员工姓名或 userId"]')
      const form = wrapper.get('.employee-search')
      await query.setValue(coworker.name)
      await form.trigger('submit')
      await flushPromises()
      expect(wrapper.text()).toContain('请输入准确的员工 userId 后重试')
      await query.setValue(coworker.userId)
      await form.trigger('submit')
      await flushPromises()
      expect(listReimbursementEmployees).toHaveBeenLastCalledWith(coworker.userId, expect.any(AbortSignal))
      expect(wrapper.get('.employee-match').text()).toContain(coworker.name)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps the workbench label and internal userId out of the page header, mobile=%s', async mobile => {
    const { wrapper } = await mountView(undefined, false, mobile)

    const header = wrapper.get('[data-testid="reimbursement-workspace-start"]')
    expect(header.text()).not.toContain('钉钉工作台应用')
    expect(header.text()).not.toContain('synthetic-user')
    wrapper.unmount()
  })

  it('renders the /m presentation as four mobile steps while reusing the same expense editor', async () => {
    const { wrapper } = await mountView(undefined, false, true)

    expect(wrapper.text()).not.toContain('基础服务已就绪')
    expect(wrapper.get('.hero-links').text()).toContain('系统设置')
    expect(wrapper.get('.hero-links a').attributes('data-to')).toBe('/m/settings')
    expect(wrapper.findAll('.mobile-step-nav button').map((button) => button.text())).toEqual([
      '1关联审批', '2出差补助', '3费用材料', '4核对提交',
    ])
    expect(wrapper.get('[data-testid="mobile-approval-step"]').isVisible()).toBe(true)
    expect(wrapper.get('[data-testid="expense-items"]').attributes('data-mobile')).toBe('true')
    expect(wrapper.findComponent(TravelApprovalSelectorStub).props('mobile')).toBe(true)
    expect(wrapper.findComponent(TripSubsidyCardStub).props('mobile')).toBe(true)
    expect(wrapper.findAll('.mobile-step-panel > h2.visually-hidden')).toHaveLength(4)

    await wrapper.findAll('.mobile-step-nav button')[2]!.trigger('click')

    expect(wrapper.get('[data-testid="mobile-approval-step"]').isVisible()).toBe(false)
    expect(wrapper.get('[data-testid="mobile-material-step"]').isVisible()).toBe(true)
    expect(wrapper.find('.mobile-step-footer').text()).toContain('¥44.89')
    wrapper.unmount()
  })

  it('switches all four mobile steps without forcing the heading to the top', async () => {
    const { wrapper } = await mountView(undefined, false, true)
    const scrollIntoView = vi.fn()
    for (const heading of wrapper.findAll('.mobile-step-panel > h2')) {
      Object.defineProperty(heading.element, 'scrollIntoView', { value: scrollIntoView })
    }
    const buttons = wrapper.findAll('.mobile-step-nav button')
    for (const index of [1, 2, 3, 0, 0]) {
      await buttons[index]!.trigger('click')
      await flushPromises()
      expect(buttons[index]!.attributes('aria-current')).toBe('step')
      expect(wrapper.get(`#reimbursement-step-${index}`).isVisible()).toBe(true)
      expect(scrollIntoView).not.toHaveBeenCalled()
    }
    await buttons[1]!.trigger('click')
    await visibleButton(wrapper, '下一步：费用材料').trigger('click')
    expect(buttons[2]!.attributes('aria-current')).toBe('step')
    await visibleButton(wrapper, '上一步').trigger('click')
    expect(buttons[1]!.attributes('aria-current')).toBe('step')
    expect(scrollIntoView).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('reserves the measured height of the fixed mobile footer', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ height: 128 } as DOMRect)
    const { wrapper } = await mountView(undefined, false, true)

    expect(wrapper.get('.page-shell--mobile').attributes('style')).toContain('--mobile-footer-height: 128px')
    expect(wrapper.get('.mobile-step-footer-dock').find('.mobile-step-footer').exists()).toBe(true)
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => ['delete', 'lost response', 'clear'].map(action => ({ mobile, action }))))(
    'recalculates once with the remaining items after receipt removal ($action, mobile=$mobile)', async ({ mobile, action }) => {
      vi.useFakeTimers()
      const { readback } = savedExpenseReadbackFixture()
      delete readback.items[0]!.sourceFileId
      server.draft.input = { ...readback, items: [...canonicalNoSubsidyInput().items, ...readback.items] }
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
      if (action === 'clear') {
        vi.mocked(clearReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, deletedFileIds: ['file-1'] })
      } else {
        vi.mocked(deleteReimbursementDraftFile).mockImplementationOnce(async (draftId, deletedFileId, revision) => {
          server.files = []
          server.draft = { ...server.draft, revision: revision + 1, input: readback }
          if (action === 'lost response') throw new Error('删除响应丢失')
          return { draftId, deletedFileId, revision: revision + 1 }
        })
      }
      const { wrapper, expense } = await mountView(undefined, true, mobile)
      try {
        if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
        await vi.advanceTimersByTimeAsync(300)
        vi.mocked(calculateTotals).mockClear()
        const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
        const button = action === 'clear' ? visibleButton(wrapper, '清空文件') : row.findAll('button').find(b => b.text() === '删除')!
        await button.trigger('click')
        await flushPromises()
        await vi.advanceTimersByTimeAsync(300)
        expect(expense.items).toHaveLength(1)
        expect(calculateTotals).toHaveBeenCalledOnce()
        expect(vi.mocked(calculateTotals).mock.calls[0]![1]).toMatchObject([{ amount: '44.80' }])
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['add', 'remove'].flatMap(change =>
    ['conflict', 'lost response'].map(failure => ({ mobile, change, failure })))))(
    'pauses saving when a different attachment changes during OCR retry ($change, $failure, mobile=$mobile)', async ({ mobile, change, failure }) => {
      vi.useFakeTimers()
      server.draft.input = canonicalNoSubsidyInput()
      const attachment = reimbursementFileFixture({ id: 'other', role: 'ATTACHMENT_ONLY', sortOrder: 1 })
      if (change === 'remove') server.files.push(attachment)
      vi.mocked(recognizeReimbursementDraftFile).mockImplementationOnce(async () => {
        server.draft = { ...server.draft, revision: 2 }
        server.files = change === 'add' ? [activeFile, attachment] : [activeFile]
        if (failure === 'lost response') throw new Error('识别响应丢失')
        throw { isAxiosError: true, response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT' } } } }
      })
      const { wrapper, expense, drafts } = await mountView(undefined, true, mobile)
      try {
        if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
        expense.items[0]!.description = '本页未保存的费用'
        await visibleButton(wrapper, '重试识别').trigger('click')
        await flushPromises()
        await vi.advanceTimersByTimeAsync(1000)
        expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
        expect(drafts.revisionConflict).toBe(true)
        expect(wrapper.text()).toContain('核对最新报销内容')
        expect(expense.items[0]?.description).toBe('本页未保存的费用')
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('calculates once per category change and saved expense, mobile=%s', async mobile => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, expense } = await mountView(undefined, true, mobile)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      expense.categories.push({ id: 'office', name: '办公费', order: 2, manualSelectable: true })
      await vi.advanceTimersByTimeAsync(300)
      vi.mocked(calculateTotals).mockClear()
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
      row.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'office')
      await vi.advanceTimersByTimeAsync(300)
      expect(expense.items[0]?.category).toBe('office')
      expect(calculateTotals).toHaveBeenCalledOnce()

      vi.mocked(calculateTotals).mockClear()
      await row.get('[data-testid="edit-expense-item"]').trigger('click')
      await wrapper.get('.expense-item-editor textarea').setValue('更新后的合成用途')
      await visibleButton(wrapper, '保存').trigger('click')
      await vi.advanceTimersByTimeAsync(300)
      expect(expense.items[0]?.description).toBe('更新后的合成用途')
      expect(calculateTotals).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it.each(['mock_required', 'department_required'] as const)(
    'does not calculate before authentication and department selection (%s), then calculates after login',
    async (status) => {
      vi.useFakeTimers()
      const { wrapper, expense } = await mountView((auth) => {
        auth.status = status
        if (status === 'mock_required') auth.session = null
        else auth.session!.selectedDepartment = null
      })
      expense.reset()
      await nextTick()
      await vi.advanceTimersByTimeAsync(300)
      expect(calculateTotals).not.toHaveBeenCalled()
      const auth = useAuthStore()
      auth.session = {
        user: { userId: 'synthetic-user', name: '测试用户' },
        departments: [{ id: '100', name: '测试部门' }],
        selectedDepartment: { id: '100', name: '测试部门' },
        isAdmin: true, csrfToken: 'new-csrf',
      }
      auth.status = 'authenticated'
      await flushPromises()
      await vi.advanceTimersByTimeAsync(300)
      expect(calculateTotals).toHaveBeenCalledOnce()
      wrapper.unmount()
    },
  )

  it.each([false, true])(
    'derives a multi-department user scope from the selected travel approval without showing a submission-stage state (mobile=%s)',
    async (mobile) => {
    const businessDepartment = { id: '200', name: '示例业务部门' }
    server.draft = { ...server.draft, department: businessDepartment, relatedApprovals: [linkedApproval] }
    const { wrapper } = await mountView((auth) => {
      auth.status = 'department_required'
      auth.session!.selectedDepartment = null
      auth.session!.departments = [
        { id: '100', name: '示例管理部门' },
        businessDepartment,
      ]
    }, false, mobile)
    const departmentResolution = deferred<Awaited<ReturnType<typeof selectDepartmentFromTravelApproval>>>()
    vi.mocked(selectDepartmentFromTravelApproval).mockReturnValue(departmentResolution.promise)
    const resolvedDepartment = {
      selectedDepartment: businessDepartment,
      reservedDraftId: server.draft.id,
      selectionRequired: false,
      departments: [
        { id: '100', name: '示例管理部门' },
        businessDepartment,
      ],
    }

    expect(wrapper.text()).not.toContain('选择本次报销部门')
    expect(wrapper.text()).not.toContain('确认部门')
    const headerActions = () => wrapper.get('.hero-links').findAll('button').map(button => button.text())
    expect(headerActions()).toEqual(['报销记录', '新开一笔'])
    const selector = wrapper.findComponent(TravelApprovalSelectorStub)
    expect(selector.props('single')).toBe(true)
    selector.vm.$emit('update:modelValue', [selection])
    await nextTick()
    await vi.waitFor(() => expect(selectDepartmentFromTravelApproval).toHaveBeenCalledOnce())

    expect(selector.props('busy')).toBe(true)
    expect(selector.props('readonly')).toBe(false)

    departmentResolution.resolve(resolvedDepartment)
    await flushPromises()

    expect(selectDepartmentFromTravelApproval).toHaveBeenCalledWith(selection, undefined, false, undefined, true)
    expect(useAuthStore().session?.selectedDepartment).toEqual({
      id: '200', name: '示例业务部门',
    })
    expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
    expect(headerActions()).toEqual(['报销记录', '新开一笔'])
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
      .mockRejectedValueOnce('cancel')
      .mockResolvedValueOnce(undefined as never)
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledWith(expect.any(String), '新开一笔报销', expect.anything())
    expect(wrapper.find('[data-testid="reimbursement-department-gate"]').exists()).toBe(false)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(useReimbursementDraftStore().currentDraft?.id).toBe('draft-created')
    expect(wrapper.findComponent(TravelApprovalSelectorStub).props('modelValue')).toEqual([])
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()
    expect(correctReimbursementDepartment).toHaveBeenLastCalledWith(
      'draft-created', expect.any(Number), undefined, selection,
    )
    expect(confirm).toHaveBeenCalledTimes(2)
    await openHistoryDialog(wrapper)
    await flushPromises()
    expect(listReimbursementSubmissionHistory).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
    })
    wrapper.unmount()
    },
  )

  it.each([false, true].flatMap(mobile => [false, true].map(removed => ({ mobile, removed }))))(
    'adopts the authoritative first travel draft without resaving approvals, mobile=$mobile removed=$removed',
    async ({ mobile, removed }) => {
    const department = { id: '200', name: '示例业务部门' }
    vi.mocked(listWorkspaceReimbursements).mockResolvedValueOnce({ items: [], total: 0 })
    const { wrapper, drafts } = await mountView(auth => {
      auth.status = 'department_required'
      auth.session!.selectedDepartment = null
      auth.session!.departments = [{ id: '100', name: '测试部门' }, department]
    }, false, mobile)
    try {
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      vi.mocked(selectDepartmentFromTravelApproval).mockImplementationOnce(async () => {
        server.draft = makeDraft({
          department, revision: removed ? 2 : 1,
          relatedApprovals: removed ? [] : [{ ...linkedApproval, processInstanceId: selection.processInstanceId }],
        })
        return {
          selectedDepartment: department, selectionRequired: false, reservedDraftId: server.draft.id,
          departments: [{ id: '100', name: '测试部门' }, department],
        }
      })
      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(selectDepartmentFromTravelApproval).toHaveBeenCalledExactlyOnceWith(selection, undefined, false, undefined, true)
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(drafts.currentDraft?.relatedApprovals.map(approval => approval.processInstanceId))
        .toEqual(removed ? [] : [selection.processInstanceId])
      expect(getOaReimbursementOptions).toHaveBeenLastCalledWith({
        reuseRecent: true, signal: expect.any(AbortSignal),
      })
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile =>
    ['REIMBURSEMENT_CURRENT_EXISTS', 'REIMBURSEMENT_DEPARTMENT_CORRECTION_REQUIRED', 'lost-response', 'read-error']
      .map(scenario => ({ mobile, scenario })),
  ))('recovers the current draft through reads after first travel selection, mobile=$mobile scenario=$scenario', async ({ mobile, scenario }) => {
    const department = { id: '200', name: '示例业务部门' }
    const { wrapper, drafts } = await mountView(auth => {
      auth.status = 'department_required'
      auth.session!.selectedDepartment = null
      auth.session!.departments = [{ id: '100', name: '测试部门' }, department]
    }, false, mobile)
    try {
      server.draft = makeDraft({ department, id: 'existing-travel', revision: 2, relatedApprovals: [] })
      const uncertain = scenario === 'lost-response' || scenario === 'read-error'
      vi.mocked(selectDepartmentFromTravelApproval).mockRejectedValueOnce(
        uncertain ? new Error('合成响应丢失') : {
          isAxiosError: true, response: { status: 409, data: { error: { code: scenario, message: '已有当前报销' } } },
        },
      )
      if (scenario === 'read-error') {
        vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('合成读取失败'))
      }
      vi.mocked(listWorkspaceReimbursements).mockResolvedValueOnce({ items: [server.draft], total: 1 })
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      if (scenario === 'read-error') {
        expect(wrapper.getComponent(TravelApprovalSelectorStub).props('busy')).toBe(true)
        await visibleButton(wrapper, '重新加载报销').trigger('click')
        await flushPromises()
      }
      expect(openReimbursementWorkspace).toHaveBeenCalledOnce()
      expect(drafts.currentDraft).toMatchObject({ id: 'existing-travel', revision: 2, relatedApprovals: [] })
      expect(selectDepartmentFromTravelApproval).toHaveBeenCalledOnce()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])(
    'asks for a filtered current department when the approval department is historical (mobile=%s)',
    async (mobile) => {
      const { wrapper } = await mountView((auth) => {
        auth.status = 'department_required'
        auth.session!.selectedDepartment = null
        auth.session!.departments = [
          { id: 'other', name: '其他临时部门' },
          { id: '100', name: '示例管理部门' },
          { id: '300', name: '示例管理部门' },
          { id: '400', name: '产品开发部' },
        ]
      }, false, mobile)
      vi.mocked(selectDepartmentFromTravelApproval).mockImplementation(
        async (_selection, selectedDepartmentId) => selectedDepartmentId
          ? {
              selectedDepartment: { id: '400', name: '产品开发部' },
              reservedDraftId: server.draft.id,
              selectionRequired: false,
              departments: [
                { id: '100', name: '示例管理部门' },
                { id: '400', name: '产品开发部' },
              ],
            }
          : {
              selectedDepartment: null,
              selectionRequired: true,
              departments: [
                { id: 'other', name: '其他临时部门' },
                { id: '100', name: '示例管理部门' },
                { id: '300', name: '示例管理部门' },
                { id: '400', name: '产品开发部' },
              ],
            },
      )

      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit(
        'update:modelValue',
        [selection],
      )
      await flushPromises()

      const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find(
        (component) => component.props('title') === '确认本次报销部门',
      )!
      expect(dialog.props('modelValue')).toBe(true)
      expect(wrapper.findAllComponents({ name: 'ElOption' }).map(
        (option) => option.props('label'),
      )).toEqual(['示例管理部门', '产品开发部'])
      wrapper.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', '400')
      await nextTick()
      server.draft = { ...server.draft, department: { id: '400', name: '产品开发部' },
        relatedApprovals: [linkedApproval] }
      await visibleButton(wrapper, '确认部门').trigger('click')
      await flushPromises()

      expect(selectDepartmentFromTravelApproval).toHaveBeenNthCalledWith(
        1,
        selection,
        undefined,
        false,
        undefined,
        true,
      )
      expect(selectDepartmentFromTravelApproval).toHaveBeenNthCalledWith(
        2,
        selection,
        '400',
        false,
        undefined,
        true,
      )
      expect(useAuthStore().session?.selectedDepartment).toEqual({
        id: '400',
        name: '产品开发部',
      })
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
      wrapper.unmount()
    },
  )

  it.each([false, true])('verifies the travel approval before correcting the current department, mobile=%s', async mobile => {
    const target = { id: '200', name: '第二部门' }
    const { wrapper, drafts, expense } = await mountView(auth => { auth.session!.departments.push(target) }, false, mobile)
    const pending = deferred<Awaited<ReturnType<typeof correctReimbursementDepartment>>>()
    vi.mocked(correctReimbursementDepartment).mockReturnValueOnce(pending.promise)
    try {
      const before = JSON.parse(JSON.stringify(drafts.files))
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(correctReimbursementDepartment).toHaveBeenCalledWith('draft-1', expect.any(Number), undefined, selection)
      expect(useAuthStore().session?.selectedDepartment?.id).toBe('100')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      server.draft = { ...server.draft, revision: 2, department: target, relatedApprovals: [linkedApproval] }
      pending.resolve({ draft: server.draft, selectedDepartment: target }); await flushPromises()
      expect(useAuthStore().session?.selectedDepartment).toEqual(target)
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(drafts.files).toEqual(before)
      expect(expense.items).toHaveLength(1)
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
      expect(selectDepartmentFromTravelApproval).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it('cancels a pending calculation when authentication ends', async () => {
    vi.useFakeTimers()
    const { wrapper, expense } = await mountView()
    await vi.advanceTimersByTimeAsync(300)
    vi.mocked(calculateTotals).mockClear()
    expense.items[0]!.amount = '45.00'
    await nextTick()
    useAuthStore().session = null
    useAuthStore().status = 'unauthorized'
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    expect(calculateTotals).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('loads DingTalk budget choices and restores one form without project or draft management', async () => {
    const { wrapper, expense, drafts } = await mountView()
    expect(getOaReimbursementOptions).toHaveBeenCalledOnce()
    expect(drafts.reimbursementOptions).toEqual(options)
    expect(expense.manualProjectText).toBe('DEMO-001 · 示例项目')
    expect(expense.items).toHaveLength(1)
    expect(wrapper.get('[data-testid="derived-accounting-summary"]').findAll('dt').map(label => label.text())).toContain('预算代码')
    expect(wrapper.text()).not.toContain('草稿')
    expect(wrapper.text()).not.toContain('内部项目')
    expect(wrapper.text()).not.toContain('项目管理')
    const basics = wrapper.get('[data-testid="reimbursement-basics-card"]')
    expect(basics.text()).toContain('北京分公司')
    expect(basics.text()).toContain('DEMO-001 · 示例项目')
    expect(wrapper.findAllComponents({ name: 'ElSelect' })).toHaveLength(0)
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => [false, true].map(optionsFirst => ({ mobile, optionsFirst }))))(
    'queries first-entry approvals once after workspace and options are ready, mobile=$mobile optionsFirst=$optionsFirst',
    async ({ mobile, optionsFirst }) => {
      const optionsRead = deferred<typeof options>()
      const workspaceRead = deferred<{ items: []; total: number }>()
      const result: OaTravelApprovalList = {
        templateConfigVersion: 12, reimbursementOptions: options, queryWindow: selection.queryWindow,
        items: [{ ...linkedApproval, profileDisplayName: '合成出差', createdAt: '2026-09-01T08:00:00Z', finishedAt: '2026-09-01T09:00:00Z',
          travelTypeOption: { value: 'business', label: '出差', key: null },
          companyOption: { value: '北京', label: '北京分公司', key: null },
          budgetCodeOption: { value: 'DEMO-001', label: '示例项目', key: null } }],
      }
      vi.mocked(getOaReimbursementOptions).mockReturnValueOnce(optionsRead.promise)
      vi.mocked(listWorkspaceReimbursements).mockReturnValueOnce(workspaceRead.promise)
      vi.mocked(listOaTravelApprovals).mockResolvedValue(result)
      const { wrapper, drafts } = await mountView(auth => {
        auth.session!.selectedDepartment = null
        auth.status = 'department_required'
      }, false, mobile, false, true)
      try {
        expect(listOaTravelApprovals).not.toHaveBeenCalled()
        expect(wrapper.find('[aria-label="正在恢复当前报销"]').exists()).toBe(true)
        if (optionsFirst) optionsRead.resolve(options)
        else workspaceRead.resolve({ items: [], total: 0 })
        await flushPromises()
        expect(listOaTravelApprovals).not.toHaveBeenCalled()
        if (optionsFirst) workspaceRead.resolve({ items: [], total: 0 })
        else optionsRead.resolve(options)
        await flushPromises()
        expect(listOaTravelApprovals).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ reuseRecentOptions: true }),
        )
        const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
        expect(gate.text()).toContain(linkedApproval.title)
        expect(gate.text()).not.toContain('当前查询范围内没有')
        expect(drafts.travelApprovals.map(a => a.processInstanceId)).toEqual([linkedApproval.processInstanceId])
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['workspace', 'options'].map(failedRead => ({ mobile, failedRead }))))(
    'retries first-entry initialization before querying approvals, mobile=$mobile failedRead=$failedRead',
    async ({ mobile, failedRead }) => {
      const message = '合成初始化失败，请重试'
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
      if (failedRead === 'workspace') vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error(message))
      else vi.mocked(getOaReimbursementOptions).mockRejectedValueOnce(new Error(message))
      const { wrapper } = await mountView(auth => {
        auth.session!.selectedDepartment = null
        auth.status = 'department_required'
      }, false, mobile, false, true)
      try {
        const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
        expect(gate.text()).toContain(message)
        expect(listOaTravelApprovals).not.toHaveBeenCalled()
        await gate.get('.workspace-alert button').trigger('click')
        await flushPromises()
        expect(listOaTravelApprovals).toHaveBeenCalledTimes(1)
        expect(gate.text()).not.toContain(message)
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('silently updates queried budgets while retaining unsaved expenses, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ input: canonicalNoSubsidyInput() })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      expense.items[0]!.description = '本页尚未保存的合成说明'
      const latest = {
        ...structuredClone(options),
        budgetCodeOptions: [{ value: 'DEMO-001', label: 'DEMO-001 · 更新后的预算名称', key: null }],
      }
      vi.mocked(listOaTravelApprovals).mockResolvedValueOnce({
        templateConfigVersion: 12, queryWindow: selection.queryWindow, items: [],
        reimbursementOptions: latest,
      })
      const id = drafts.currentDraft!.id
      await drafts.loadTravelApprovals()
      await nextTick()
      expect(wrapper.get('[data-testid="reimbursement-basics-card"]').text()).toContain('更新后的预算名称')
      expect(expense.items[0]!.description).toBe('本页尚未保存的合成说明')
      expect(drafts.currentDraft!.id).toBe(id)
      expect(drafts.files).toEqual([activeFile])
      expect(wrapper.text()).not.toContain('请前往系统设置确认 OA 表单')
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('refreshes options once when returning to the foreground and stops after leaving, mobile=%s', async (mobile) => {
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    const initialCalls = vi.mocked(getOaReimbursementOptions).mock.calls.length
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    try {
      const latest = { ...structuredClone(options), budgetCodeOptions: [{ value: 'DEMO-001', label: '返回前台后的预算名称', key: null }] }
      vi.mocked(getOaReimbursementOptions).mockResolvedValue(latest)
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      await flushPromises()
      expect(getOaReimbursementOptions).toHaveBeenCalledTimes(initialCalls + 1)
      expect(getOaReimbursementOptions).toHaveBeenLastCalledWith({
        background: true, signal: expect.any(AbortSignal),
      })
      expect(drafts.reimbursementOptions).toEqual(latest)
      expect(expense.items).toHaveLength(1)
      wrapper.unmount()
      window.dispatchEvent(new Event('focus'))
      await flushPromises()
      expect(getOaReimbursementOptions).toHaveBeenCalledTimes(initialCalls + 1)
    } finally {
      if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
      else Reflect.deleteProperty(document, 'visibilityState')
    }
  })

  it.each([false, true])('keeps the form editable when foreground option sync hits the API quota, mobile=%s', async (mobile) => {
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    const initialCalls = vi.mocked(getOaReimbursementOptions).mock.calls.length
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    vi.mocked(getOaReimbursementOptions).mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 503, data: { error: {
        code: 'DINGTALK_API_QUOTA_EXCEEDED', message: '钉钉企业 API 调用额度已达上限',
      } } },
    })
    try {
      window.dispatchEvent(new Event('focus'))
      await flushPromises()

      expect(getOaReimbursementOptions).toHaveBeenCalledTimes(initialCalls + 1)
      expect(drafts.reimbursementOptions).toEqual(options)
      expect(wrapper.getComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(expense.items).toHaveLength(1)
    } finally {
      wrapper.unmount()
      if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
      else Reflect.deleteProperty(document, 'visibilityState')
    }
  })

  it.each([false, true])('keeps ordinary expenses when a budget changes and prompts only if it disappears, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ kind: 'general', input: { ...baseInput,
      items: [{ ...baseInput.items[0]!, subjectValue: 'synthetic-traffic' }],
    } })
    const generalOptions = { ...options, travelProfiles: [], subjectOptions: [
      { value: 'synthetic-traffic', label: '交通费', key: null, categoryId: 'local_transport' as const },
    ] }
    vi.mocked(getOaReimbursementOptions).mockResolvedValue(generalOptions)
    const { wrapper, drafts, expense } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      const basics = wrapper.get('[data-testid="reimbursement-basics-card"]')
      const renamed = { value: 'DEMO-001', label: '日常预算新名称', key: null }
      const added = { value: 'DEMO-002', label: '新预算', key: null }
      vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...generalOptions, budgetCodeOptions: [renamed, added] })
      await drafts.loadReimbursementOptions({ background: true })
      await flushPromises()
      expect(basics.text()).toContain(renamed.label)
      expect(basics.text()).not.toContain('原预算代码已停用')
      vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...generalOptions, budgetCodeOptions: [added] })
      await drafts.loadReimbursementOptions({ background: true })
      await flushPromises()
      await vi.waitFor(() => expect(basics.text()).toContain('原预算代码已停用，请重新选择'))
      const budget = basics.get('input[aria-label="预算代码"]')
      expect(budget.attributes('aria-invalid')).toBe('true')
      const errorId = basics.get('.general-accounting-form .el-form-item__error').attributes('id')
      expect(errorId).toBeTruthy()
      expect(budget.attributes('aria-describedby')?.split(' ')).toContain(errorId)
      expect(expense.items[0]?.description).toBe(baseInput.items[0]?.description)
      expect(drafts.files).toEqual([activeFile])
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      basics.findAllComponents({ name: 'ElSelect' })[1]!.vm.$emit('update:modelValue', added.value)
      await nextTick()
      expect(budget.attributes('aria-invalid')).toBeUndefined()
      expect(budget.attributes('aria-describedby')?.split(' ') ?? []).not.toContain(errorId)
      expect(basics.text()).not.toContain('原预算代码已停用')
      expect(basics.text()).toContain(added.label)
    } finally { wrapper.unmount() }
  })

  it('automatically provisions an empty form before company, budget or receipts are entered', async () => {
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
    const { wrapper, drafts } = await mountView()
    expect(createReimbursementDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        companyValue: '', budgetCodeValue: '', items: [], trip: null,
        editingState: expect.objectContaining({ includeSubsidy: false }),
      }),
      { signal: expect.any(AbortSignal), reuseExisting: true, expectedDepartment: { id: '100', name: '测试部门' } },
    )
    expect(drafts.currentDraft?.id).toBe('draft-created')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(wrapper.text()).not.toContain('创建')
    wrapper.unmount()
  })

  it.each([false, true])('keeps approval selection editable after a canonical server save of an unbound trip, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, input) => {
      // Pydantic emits null for the optional relatedApprovalId in editingState.trip.
      const canonicalInput = JSON.parse(JSON.stringify({
        ...input,
        editingState: {
          ...input.editingState,
          trip: { ...input.editingState!.trip, relatedApprovalId: input.editingState!.trip.relatedApprovalId ?? null },
        },
      })) as ReimbursementDraftInput
      server.draft = { ...server.draft, revision: revision + 1, input: canonicalInput }
      return server.draft
    })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '选择审批前已保存的说明'
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalled()
    const selector = wrapper.findComponent(TravelApprovalSelectorStub)
    for (const selections of [[selection], [], [selection]]) {
      selector.vm.$emit('update:modelValue', selections)
      await flushPromises()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(wrapper.text()).not.toContain('报销内容已更新，请核对最新报销内容')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(expense.items[0]?.description).toBe('选择审批前已保存的说明')
    }
    expect(server.draft.relatedApprovals.map((approval) => approval.processInstanceId)).toEqual([selection.processInstanceId])
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => [
    { mobile, entered: '100', canonical: '100.00' },
    { mobile, entered: '12.3', canonical: '12.30' },
    { mobile, entered: '999999999999999.9', canonical: '999999999999999.90' },
  ]))('accepts canonical decimal precision in saved original currency, $entered mobile=$mobile', async ({ mobile, entered, canonical }) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, input) => {
      const canonicalInput = structuredClone(input)
      canonicalInput.items[0]!.originalAmount = canonical
      server.draft = { ...server.draft, revision: revision + 1, input: canonicalInput }
      return server.draft
    })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expense.upsertManualItem({ ...expense.items[0]!, originalCurrency: 'USD', originalAmount: entered,
      originalDetailsEdited: true, cnyAmountConfirmed: true })
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(server.draft.input.items[0]?.originalAmount).toBe(canonical)
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()
    expect(wrapper.text()).not.toContain('报销内容已更新，请核对最新报销内容')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(expense.items[0]?.originalAmount).toBe(entered)
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => ['100.000', '0100.00'].map((invalid) => ({ mobile, invalid }))))(
    'does not skip server validation for unsupported original amount format, $invalid mobile=$mobile', async ({ mobile, invalid }) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    Object.assign(server.draft.input.items[0]!, { originalCurrency: 'USD', originalAmount: '100.00',
      originalDetailsEdited: true, cnyAmountConfirmed: true, requiresCnyConfirmation: true })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    vi.mocked(updateReimbursementDraft).mockClear()
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(new Error('原币金额格式不符合要求'))
    expense.upsertManualItem({ ...expense.items[0]!, originalAmount: invalid })
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(wrapper.text()).toContain('原币金额格式不符合要求')
    expect(expense.items[0]?.originalAmount).toBe(invalid)
    wrapper.unmount()
  })

  it.each([false, true])('clears derived dates before re-linking an approval without a subsidy, mobile=%s', async mobile => {
    vi.useFakeTimers()
    server.draft.input = { ...canonicalNoSubsidyInput(), companyValue: '', budgetCodeValue: '' }
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    try {
      const selector = wrapper.getComponent(TravelApprovalSelectorStub)
      selector.vm.$emit('update:modelValue', [selection])
      await flushPromises()
      await vi.advanceTimersByTimeAsync(650)
      expect(server.draft.input.editingState?.trips).toHaveLength(1)
      selector.vm.$emit('update:modelValue', [])
      await flushPromises()
      await vi.advanceTimersByTimeAsync(650)
      expect(server.draft.input.editingState).toMatchObject({
        includeSubsidy: false, trip: { startDate: '', endDate: '' }, trips: [],
      })
      selector.vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(expense.legacySubsidyReviewRequired).toBe(false)
      expect(expense.subsidyTrips[0]?.relatedApprovalId).toBe(selection.processInstanceId)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => [false, true].map(responseLost => ({ mobile, responseLost }))))(
    'turns off subsidy after the last approval is removed, mobile=$mobile responseLost=$responseLost', async ({ mobile, responseLost }) => {
    vi.useFakeTimers()
    server.draft.input = { ...server.draft.input, companyValue: '', budgetCodeValue: '' }
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      const selector = wrapper.findComponent(TravelApprovalSelectorStub)
      const basics = wrapper.get('[data-testid="reimbursement-basics-card"]')
      expect(basics.findComponent(TravelApprovalSelectorStub).exists()).toBe(true)
      expect(basics.text().indexOf('基本信息')).toBeLessThan(basics.text().indexOf('关联出差审批'))
      selector.vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
      const accounting = wrapper.get('[data-testid="derived-accounting-summary"]')
      expect(accounting.text()).toContain('北京分公司')
      expect(accounting.text()).toContain('DEMO-001 · 示例项目')
      expect(accounting.text()).not.toContain('关联审批后自动带入')
      const items = JSON.parse(JSON.stringify(expense.items))
      expense.setSubsidyIncluded(true)
      const group = groupOverlappingSubsidyTrips(expense.subsidyTrips)[0]!
      expect(updateSubsidyWindow(group, 'startDate', '2026-09-01')).toBe('')
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      expect(server.draft.input.editingState?.includeSubsidy).toBe(true)
      server.draft.totals = { ...server.draft.totals, expenseTotal: '100.00', subsidyTotal: '100.00', totalAmount: '200.00' }
      if (responseLost) {
        const persistRelatedApprovals = vi.mocked(replaceReimbursementRelatedApprovals).getMockImplementation()!
        vi.mocked(replaceReimbursementRelatedApprovals).mockImplementationOnce(async (...args) => {
          await persistRelatedApprovals(...args)
          throw new Error('已写入关联审批，但响应超时')
        })
      }
      selector.vm.$emit('update:modelValue', [])
      await flushPromises()
      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledTimes(2)
      expect(accounting.get('h2').text()).toBe('审批信息')
      expect(accounting.text()).not.toContain('关联审批后自动带入')
      expect(accounting.findAll('dt').map(label => label.text())).toEqual(['所属公司', '预算代码', '出差类别', '出差日期'])
      expect(accounting.findAll('dd').map(value => value.text())).toEqual(['—', '—', '—', '—'])
      expect(expense.items).toEqual(items)
      expect(expense.includeSubsidy).toBe(false)
      expect(expense.displaySubsidyTotal).toBe('0.00')
      expect(drafts.currentDraft?.totals).toMatchObject({
        expenseTotal: '100.00', totalAmount: '100.00', subsidyTotal: '0.00', subsidy: null, subsidies: [],
      })
      expect(drafts.revisionConflict).toBe(false)
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(server.draft.input.editingState?.includeSubsidy).toBe(false)
      expect(server.draft.input.trips ?? []).toEqual([])
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])(
    'shows all approval-derived fields immediately while the server verifies them (mobile=%s)',
    async (mobile) => {
      vi.useFakeTimers()
      server.draft.input = { ...server.draft.input, companyValue: '', budgetCodeValue: '' }
      const { wrapper, drafts } = await mountView(auth => { auth.session = sessions.personal }, false, mobile)
      drafts.travelApprovals = [{
        ...linkedApproval,
        originatorDepartmentId: '100',
        profileDisplayName: '境内出差',
        travelTypeOption: { value: 'business', label: '境内出差', key: null },
        companyOption: options.companyOptions[0]!,
        budgetCodeOption: options.budgetCodeOptions[0]!,
        unavailableReason: null,
        createdAt: '2026-08-30T00:00:00Z',
        finishedAt: '2026-08-31T00:00:00Z',
      }]
      const pendingSave = deferred<ReimbursementDraft>()
      vi.mocked(replaceReimbursementRelatedApprovals).mockReturnValueOnce(pendingSave.promise)

      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await nextTick()
      await Promise.resolve()

      const summary = wrapper.get('[data-testid="derived-accounting-summary"]')
      expect(summary.text()).toContain('北京分公司')
      expect(summary.text()).toContain('DEMO-001 · 示例项目')
      expect(summary.text()).toContain('境内出差')
      expect(summary.text()).toContain('2026-08-31')
      expect(summary.text()).toContain('2026-09-02')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(true)
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('readonly')).toBe(false)
      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
      const subject = wrapper.get('.reimbursement-subject')
      expect(subject.get('.reimbursement-subject__actions').attributes('title')).toBe('请等待当前操作完成')
      expect(subject.attributes('data-waiting')).toBe('true')
      expect(subject.get('.reimbursement-switch-note').text()).toBe('请等待当前操作完成')

      server.draft = makeDraft({
        revision: 2,
        relatedApprovalCount: 1,
        input: {
          ...server.draft.input,
          companyValue: '北京',
          budgetCodeValue: 'DEMO-001',
          accountingSourceVerified: true,
        },
        relatedApprovals: [linkedApproval],
        relatedApprovalSummary: {
          count: 1,
          startDate: linkedApproval.startDate,
          endDate: linkedApproval.endDate,
        },
      })
      pendingSave.resolve(server.draft)
      await flushPromises()
      expect(subject.attributes('data-waiting')).toBeUndefined()

      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)
      expect(summary.find('[data-testid="related-approval-verification-status"]').exists()).toBe(false)
      wrapper.unmount()
    },
  )

  it.each([false, true])(
    'restores the authoritative approval fields when immediate verification fails (mobile=%s)',
    async (mobile) => {
      server.draft.input = { ...server.draft.input, companyValue: '', budgetCodeValue: '' }
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      drafts.travelApprovals = [{
        ...linkedApproval,
        originatorDepartmentId: '100',
        profileDisplayName: '境内出差',
        travelTypeOption: { value: 'business', label: '境内出差', key: null },
        companyOption: options.companyOptions[0]!,
        budgetCodeOption: options.budgetCodeOptions[0]!,
        unavailableReason: null,
        createdAt: '2026-08-30T00:00:00Z',
        finishedAt: '2026-08-31T00:00:00Z',
      }]
      vi.mocked(replaceReimbursementRelatedApprovals).mockRejectedValueOnce(
        new Error('网络中断'),
      )

      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()

      const summary = wrapper.get('[data-testid="derived-accounting-summary"]')
      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
      expect(drafts.currentDraft?.relatedApprovals).toEqual([])
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('modelValue')).toEqual([])
      expect(summary.text()).not.toContain('北京分公司')
      expect(summary.text()).not.toContain('DEMO-001 · 示例项目')
      expect(summary.text()).not.toContain('网络中断')
      expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('网络中断')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)
      wrapper.unmount()
    },
  )

  it.each([false, true])(
    'switches all approval-derived fields to authoritative values after verification (mobile=%s)',
    async (mobile) => {
      vi.useFakeTimers()
      server.draft.input = { ...server.draft.input, companyValue: '', budgetCodeValue: '' }
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      drafts.reimbursementOptions = {
        ...options,
        travelProfiles: [{
          ...options.travelProfiles[0]!,
          travelTypeMappings: {
            internal: { value: 'internal', label: '公司内部出差', key: null },
          },
          subsidyTripTypeMappings: { internal: 'internal' },
        }],
      }
      drafts.travelApprovals = [{
        ...linkedApproval,
        startDate: '2026-08-31',
        endDate: '2026-09-02',
        originatorDepartmentId: '100',
        profileDisplayName: '境内出差',
        travelTypeOption: { value: 'business', label: '查询时的出差类别', key: null },
        companyOption: options.companyOptions[0]!,
        budgetCodeOption: options.budgetCodeOptions[0]!,
        unavailableReason: null,
        createdAt: '2026-08-30T00:00:00Z',
        finishedAt: '2026-08-31T00:00:00Z',
      }]
      const pendingSave = deferred<ReimbursementDraft>()
      vi.mocked(replaceReimbursementRelatedApprovals).mockReturnValueOnce(pendingSave.promise)

      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await nextTick()

      const summary = wrapper.get('[data-testid="derived-accounting-summary"]')
      expect(summary.text()).toContain('查询时的出差类别')
      expect(summary.text()).toContain('2026-08-31')
      expect(summary.text()).toContain('2026-09-02')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(true)
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('readonly')).toBe(false)

      const authoritativeApproval: ReimbursementRelatedApproval = {
        ...linkedApproval,
        sourceTravelTypeValue: 'internal',
        startDate: '2026-09-05',
        endDate: '2026-09-06',
      }
      server.draft = makeDraft({
        revision: 2,
        relatedApprovalCount: 1,
        input: {
          ...server.draft.input,
          companyValue: '北京',
          budgetCodeValue: 'DEMO-001',
          accountingSourceVerified: true,
        },
        relatedApprovals: [authoritativeApproval],
        relatedApprovalSummary: {
          count: 1,
          startDate: authoritativeApproval.startDate,
          endDate: authoritativeApproval.endDate,
        },
      })
      pendingSave.resolve(server.draft)
      await flushPromises()

      expect(summary.text()).toContain('公司内部出差')
      expect(summary.text()).toContain('2026-09-05')
      expect(summary.text()).toContain('2026-09-06')
      expect(summary.text()).not.toContain('查询时的出差类别')
      expect(summary.text()).not.toContain('2026-08-31')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)
      wrapper.unmount()
    },
  )

  it.each([false, true])(
    'accepts the reloaded server result when approval verification succeeded but its response was lost (mobile=%s)',
    async (mobile) => {
      server.draft.input = { ...server.draft.input, companyValue: '', budgetCodeValue: '' }
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      drafts.travelApprovals = [{
        ...linkedApproval,
        originatorDepartmentId: '100',
        profileDisplayName: '境内出差',
        travelTypeOption: { value: 'business', label: '境内出差', key: null },
        companyOption: options.companyOptions[0]!,
        budgetCodeOption: options.budgetCodeOptions[0]!,
        unavailableReason: null,
        createdAt: '2026-08-30T00:00:00Z',
        finishedAt: '2026-08-31T00:00:00Z',
      }]
      server.draft = makeDraft({
        revision: 2,
        relatedApprovalCount: 1,
        input: {
          ...server.draft.input,
          companyValue: '北京',
          budgetCodeValue: 'DEMO-001',
          accountingSourceVerified: true,
        },
        relatedApprovals: [linkedApproval],
        relatedApprovalSummary: {
          count: 1,
          startDate: linkedApproval.startDate,
          endDate: linkedApproval.endDate,
        },
      })
      vi.mocked(replaceReimbursementRelatedApprovals).mockRejectedValueOnce(
        new Error('响应丢失'),
      )

      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()

      const summary = wrapper.get('[data-testid="derived-accounting-summary"]')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('modelValue')).toEqual([selection])
      expect(summary.text()).toContain('北京分公司')
      expect(summary.text()).toContain('DEMO-001 · 示例项目')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)
      expect(summary.text()).not.toContain('响应丢失')
      expect(wrapper.get('[data-testid="autosave-status"]').text()).not.toContain('保存失败')
      expect(drafts.mutationError).toBe('')
      wrapper.unmount()
    },
  )

  it.each([false, true])('saves an expense before clearing a retired travel budget, mobile=%s', async mobile => {
    vi.useFakeTimers()
    const accounting = { companyValue: '北京', budgetCodeValue: 'DEMO-001', accountingSourceVerified: true,
      project: { mode: 'manual' as const, text: '已停用的项目' } }
    server.draft = makeDraft({ relatedApprovalCount: 1, relatedApprovals: [linkedApproval],
      input: { ...canonicalNoSubsidyInput(), ...accounting } })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      await vi.advanceTimersByTimeAsync(1000)
      drafts.reimbursementOptions = { ...options, budgetCodeOptions: [] }
      await nextTick()
      const revision = drafts.currentDraft!.revision
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_, expectedRevision, input) => {
        server.draft = { ...server.draft, revision: expectedRevision + 1,
          input: { ...structuredClone(input), ...accounting } }
        throw new Error('已保存费用但响应丢失')
      })
      expense.items[0]!.description = '调整后的费用'
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(drafts.currentDraft?.revision).toBe(revision + 1)
      expect(drafts.currentDraft?.input.project).toEqual(accounting.project)
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [])
      await flushPromises()
      expect(vi.mocked(replaceReimbursementRelatedApprovals).mock.calls[0]?.slice(0, 3))
        .toEqual([server.draft.id, revision + 1, []])
      expect(drafts.currentDraft?.input.budgetCodeValue).toBe('')
      expect(drafts.currentDraft?.input.items[0]?.description).toBe('调整后的费用')
      expect(drafts.files).toEqual(server.files)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])(
    'reconciles a lost response from explicit approval reconfirmation (mobile=%s)',
    async (mobile) => {
      server.draft = makeDraft({
        relatedApprovalCount: 1,
        input: { ...server.draft.input, accountingSourceVerified: false },
        relatedApprovals: [linkedApproval],
        relatedApprovalSummary: {
          count: 1,
          startDate: linkedApproval.startDate,
          endDate: linkedApproval.endDate,
        },
      })
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      await openReviewStep(wrapper, mobile)
      const recovery = wrapper.get('[data-testid="accounting-options-recovery"]')
      expect(recovery.isVisible()).toBe(true)
      expect(visibleButton(wrapper, '提交 OA').attributes()).toHaveProperty('disabled')
      server.draft = makeDraft({
        revision: 2,
        relatedApprovalCount: 1,
        input: { ...server.draft.input, accountingSourceVerified: true },
        relatedApprovals: [linkedApproval],
        relatedApprovalSummary: {
          count: 1,
          startDate: linkedApproval.startDate,
          endDate: linkedApproval.endDate,
        },
      })
      vi.mocked(replaceReimbursementRelatedApprovals).mockRejectedValueOnce(
        new Error('重新核验响应丢失'),
      )

      await visibleButton(wrapper, '重新确认出差审批').trigger('click')
      await flushPromises()

      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)
      expect(wrapper.text()).not.toContain('重新核验响应丢失')
      expect(drafts.mutationError).toBe('')
      wrapper.unmount()
    },
  )

  it.each([false, true])(
    'keeps a later ordinary-input save failure visible after approval verification (mobile=%s)',
    async (mobile) => {
      vi.useFakeTimers()
      server.draft.input = { ...server.draft.input, companyValue: '', budgetCodeValue: '' }
      const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
      drafts.travelApprovals = [{
        ...linkedApproval,
        originatorDepartmentId: '100',
        profileDisplayName: '境内出差',
        travelTypeOption: { value: 'business', label: '境内出差', key: null },
        companyOption: options.companyOptions[0]!,
        budgetCodeOption: options.budgetCodeOptions[0]!,
        unavailableReason: null,
        createdAt: '2026-08-30T00:00:00Z',
        finishedAt: '2026-08-31T00:00:00Z',
      }]
      expense.items[0]!.description = '尚未保存的说明'
      vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(
        new Error('普通输入保存失败'),
      )

      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()

      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)

      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()

      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      await vi.waitFor(() => expect(drafts.mutationError).toContain('普通输入保存失败'))
      expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('保存失败')
      wrapper.unmount()
    },
  )

  it.each([
    { processCode: 'PROC-OLD', configVersion: 12 },
    { processCode: 'PROC-REIMBURSEMENT', configVersion: 11 },
  ])('requires confirmation before replacing an outdated unlocked form (%j)', async (template) => {
    server.draft.template = { ...server.draft.template, ...template }
    const oldDraft = server.draft
    const oldFiles = [...server.files]
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
      .mockRejectedValueOnce('cancel')
      .mockResolvedValueOnce(undefined as never)
    const { wrapper, drafts } = await mountView()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(visibleButton(wrapper, '提交 OA').attributes()).toHaveProperty('disabled')
    await visibleButton(wrapper, '按新表单重新填写').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(drafts.currentDraft?.id).toBe('draft-1')
    await visibleButton(wrapper, '按新表单重新填写').trigger('click')
    await flushPromises()
    expect(createReimbursementDraft).toHaveBeenCalledOnce()
    expect(drafts.currentDraft?.id).toBe('draft-created')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(oldDraft.input.items).toEqual(baseInput.items)
    expect(oldFiles).toEqual([activeFile])
    expect(deleteReimbursementDraft).not.toHaveBeenCalled()
    expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])(
    'treats omitted and explicit input defaults as the same saved form (mobile=%s)',
    async (mobile) => {
      vi.useFakeTimers()
      server.draft.input = canonicalNoSubsidyInput()
      const { wrapper } = await mountView(undefined, false, mobile)
      await vi.advanceTimersByTimeAsync(1_000)
      await flushPromises()

      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      const indicator = wrapper.get('.hero-title [data-testid="autosave-status"]')
      expect(indicator.text()).toBe('已保存')
      expect(indicator.attributes('data-state')).toBe('saved')
      wrapper.unmount()
    },
  )

  it.each(['locked', 'tracked'] as const)('cancels template replacement if the old form becomes %s during confirmation', async (state) => {
    server.draft.template.configVersion = 11
    const confirmation = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    vi.spyOn(ElMessageBox, 'confirm').mockReturnValueOnce(confirmation.promise)
    const { wrapper, drafts } = await mountView()
    await visibleButton(wrapper, '按新表单重新填写').trigger('click')
    await vi.waitFor(() => expect(ElMessageBox.confirm).toHaveBeenCalledOnce())
    if (state === 'locked') drafts.currentDraft = { ...drafts.currentDraft!, status: 'LOCKED' }
    else {
      const submission = useReimbursementSubmissionStore()
      submission.activeDraftId = 'draft-1'
      submission.idempotencyKey = 'pending-submit-key'
    }
    confirmation.resolve(undefined as never)
    await flushPromises()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(drafts.currentDraft?.id).toBe('draft-1')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    wrapper.unmount()
  })

  it.each(['outdated template'] as const)(
    'retains the previous form when creating its replacement fails (%s)',
    async (reason) => {
      server.draft.relatedApprovals = [linkedApproval]
      server.draft.relatedApprovalCount = 1
      if (reason === 'outdated template') server.draft.template.configVersion = 11
      else {
        server.draft.status = 'LOCKED'
        vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
          status: 'FAILED_FINAL', pollAfterMs: 0,
        }))
      }
      const pending = deferred<ReimbursementDraft>()
      vi.mocked(createReimbursementDraft).mockReturnValueOnce(pending.promise)
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
      const { wrapper, drafts, expense } = await mountView()
      const previousItems = JSON.parse(JSON.stringify(expense.items))
      const previousTrip = { ...expense.trip }
      const previousSelections = wrapper.findComponent(TravelApprovalSelectorStub).props('modelValue')
      await visibleButton(wrapper, reason === 'outdated template' ? '按新表单重新填写' : '重新填写').trigger('click')
      await vi.waitFor(() => expect(createReimbursementDraft).toHaveBeenCalledOnce())
      expect(expense.items).toEqual(previousItems)
      expect(createReimbursementDraft).toHaveBeenCalledWith(expect.objectContaining({
        companyValue: '', budgetCodeValue: '', items: [], trip: null,
      }), { signal: expect.any(AbortSignal), reuseExisting: true, replaceCurrent: { id: 'draft-1', revision: 1 }, expectedDepartment: { id: '100', name: '测试部门' } })
      pending.reject(new Error('创建连接失败'))
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(drafts.files).toEqual([activeFile])
      expect(expense.items).toEqual(previousItems)
      expect(expense.trip).toEqual(previousTrip)
      expect(wrapper.get('[data-testid="derived-accounting-summary"]').text()).toContain('北京分公司')
      expect(wrapper.get('[data-testid="derived-accounting-summary"]').text()).toContain('DEMO-001 · 示例项目')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('modelValue')).toEqual(previousSelections)
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      wrapper.unmount()
    },
  )

  it.each([false, true].flatMap(mobile => ['readonly', 'materials'].map(block => ({ mobile, block }))))(
    'pauses scheduled autosave when the form becomes $block and retains live edits, mobile=$mobile', async ({ mobile, block }) => {
      vi.useFakeTimers()
      server.draft.input = canonicalNoSubsidyInput()
      const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      vi.mocked(updateReimbursementDraft).mockClear()
      expense.items[0]!.amount = '95.00'
      await nextTick()
      await vi.advanceTimersByTimeAsync(200)
      if (block === 'readonly') drafts.reimbursementOptionsError = '合成 OA 模板读取故障'
      else drafts.processingFiles = true
      await nextTick()
      await vi.advanceTimersByTimeAsync(700)
      await flushPromises()
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      expect(expense.items[0]!.amount).toBe('95.00')
      expect(wrapper.text()).not.toContain('保存失败')
      drafts.reimbursementOptionsError = ''
      drafts.processingFiles = false
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      expect(vi.mocked(updateReimbursementDraft).mock.calls[0]![2].items[0]!.amount).toBe('95.00')
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
      wrapper.unmount()
    },
  )

  it('automatically saves incomplete subsidy dates and unfinished OCR amounts', async () => {
    vi.useFakeTimers()
    const { wrapper, expense } = await mountView()
    vi.mocked(updateReimbursementDraft).mockClear()
    expense.includeSubsidy = true
    expense.trip.startDate = '2026-09-01'
    expense.trip.endDate = ''
    expense.items[0]!.amount = ''
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    const sent = vi.mocked(updateReimbursementDraft).mock.calls[0]![2]
    expect(sent.trip).toBeNull()
    expect(sent.editingState).toEqual(expect.objectContaining({
      includeSubsidy: true, trip: expect.objectContaining({ startDate: '2026-09-01', endDate: '' }),
    }))
    expect(sent.items[0]?.amount).toBeNull()
    expect(sent).not.toHaveProperty('project')
    await flushPromises()
    expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    wrapper.unmount()
  })

  it.each([false, true])('autosaves exclusions and retains unfinished ranges across reload and subsidy toggles, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expense.includeSubsidy = true
    Object.assign(expense.trip, {
      startDate: '2026-09-01', endDate: '2026-09-03', excludedPeriods: [{
        startDate: '2026-09-01', startTime: '09:00', endDate: '2026-09-02', endTime: '18:00',
      }],
    })
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    vi.mocked(updateReimbursementDraft).mockClear()
    expense.trip.excludedPeriods[0]!.endDate = '2026-09-03'
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(vi.mocked(updateReimbursementDraft).mock.calls[0]![2].trip?.excludedPeriods?.[0]?.endDate)
      .toBe('2026-09-03')
    vi.mocked(updateReimbursementDraft).mockClear()
    expense.trip.excludedPeriods[0]!.endDate = ''
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    const sent = vi.mocked(updateReimbursementDraft).mock.calls[0]![2]
    expect(sent.trip).toBeNull()
    expect(sent.editingState?.trip.excludedPeriods?.[0]?.endDate).toBe('')
    wrapper.unmount()
    const restored = await mountView(undefined, false, mobile)
    expect(restored.expense.includeSubsidy).toBe(true)
    expect(restored.expense.trip.excludedPeriods[0]?.endDate).toBe('')
    expect(restored.expense.policyInputError).toContain('请补齐每个非补助时段')
    restored.expense.setSubsidyIncluded(false)
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    const disabled = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
    expect(disabled.trip).toBeNull()
    expect(disabled.editingState?.includeSubsidy).toBe(false)
    expect(disabled.editingState?.trip.excludedPeriods?.[0]?.endDate).toBe('')
    restored.wrapper.unmount()
    const reopened = await mountView(undefined, false, mobile)
    expect(reopened.expense.includeSubsidy).toBe(false)
    expect(reopened.expense.trip.excludedPeriods[0]?.startDate).toBe('2026-09-01')
    expect(reopened.expense.trip.excludedPeriods[0]?.endDate).toBe('')
    reopened.expense.setSubsidyIncluded(true)
    expect(reopened.expense.policyInputError).toContain('请补齐每个非补助时段')
    reopened.wrapper.unmount()
  })

  it.each([false, true])('persists matching half-day times for restored per-approval subsidies, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId,
      tripType: 'business' as const,
      startDate: '2026-09-01', startTime: '08:00', endDate: '2026-09-03', endTime: '21:00',
      excludedPeriods: [{ startDate: '2026-09-01', startTime: '09:00', endDate: '2026-09-03', endTime: '18:00' }],
    }
    server.draft = makeDraft({
      input: {
        ...baseInput, trips: [trip],
        editingState: { includeSubsidy: true, trip, trips: [trip] },
      },
      relatedApprovalCount: 1,
      relatedApprovals: [{ ...linkedApproval, startDate: trip.startDate, endDate: trip.endDate }],
    })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    await vi.advanceTimersByTimeAsync(650)
    const sent = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
    expect(sent.trips?.[0]).toMatchObject({ startTime: '09:00', endTime: '18:00', excludedPeriods: trip.excludedPeriods })
    expect(sent.editingState?.trips?.[0]).toMatchObject({ startTime: '09:00', endTime: '18:00' })
    expense.subsidyTrips[0]!.excludedPeriods![0]!.endDate = ''
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    const incomplete = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
    expect(incomplete.trips).toEqual([])
    expect(incomplete.editingState?.trips?.[0]).toMatchObject({
      startTime: '08:00', excludedPeriods: [expect.objectContaining({ endDate: '' })],
    })
    wrapper.unmount()
  })

  it.each([false, true])('waits for exclusion edits to save before opening settings and restores them, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense, router } = await mountView(undefined, false, mobile)
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pending.promise)
    expense.includeSubsidy = true
    expense.trip.excludedPeriods.push({ startDate: '2026-09-01', startTime: '09:00', endDate: '', endTime: '18:00' })
    await nextTick()
    const home = mobile ? '/m' : '/'
    const leaving = router.push(mobile ? '/m/settings' : '/admin/settings')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe(home)
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    const input = vi.mocked(updateReimbursementDraft).mock.calls[0]![2]
    server.draft = makeDraft({ revision: 2, input })
    pending.resolve(server.draft)
    await leaving
    expect(router.currentRoute.value.path).toContain('/settings')
    await router.push(home)
    await flushPromises()
    expect(expense.trip.excludedPeriods[0]?.endDate).toBe('')
    expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    wrapper.unmount()
  })

  it.each([false, true])('keeps the saved draft open while a local material batch is running, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const warning = vi.spyOn(shortNotice, 'warning')
    const { wrapper, drafts, router } = await mountView(undefined, false, mobile)
    try {
      const home = mobile ? '/m' : '/'
      const settings = mobile ? '/m/settings' : '/admin/settings'
      await vi.advanceTimersByTimeAsync(650)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
      drafts.processingFiles = true
      const unload = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(unload)
      expect(unload.defaultPrevented).toBe(true)
      await router.push(settings)
      expect(router.currentRoute.value.path).toBe(home)
      expect(warning).toHaveBeenCalledWith('请等待材料处理完成后重试')
      drafts.processingFiles = false
      const settingsCheck = deferred<void>()
      const settingsAllowed = deferred<void>()
      const removeSettingsCheck = router.beforeEach(async (to) => {
        if (to.path !== settings) return
        settingsCheck.resolve()
        await settingsAllowed.promise
      })
      const pendingNavigation = router.push(settings)
      await settingsCheck.promise
      drafts.processingFiles = true
      settingsAllowed.resolve()
      await pendingNavigation
      removeSettingsCheck()
      expect(router.currentRoute.value.path).toBe(home)
      expect(warning).toHaveBeenCalledTimes(2)
      drafts.processingFiles = false
      await router.push(settings)
      expect(router.currentRoute.value.path).toBe(settings)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('retains edits on the form when saving before navigation fails or materials are busy, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const warning = vi.spyOn(shortNotice, 'warning')
    const { wrapper, expense, drafts, router } = await mountView(undefined, false, mobile)
    expense.trip.excludedPeriods.push({ startDate: '', startTime: '09:00', endDate: '', endTime: '18:00' })
    await nextTick()
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(new Error('连接暂时中断'))
    const settings = mobile ? '/m/settings' : '/admin/settings'
    const home = mobile ? '/m' : '/'
    await router.push(settings)
    expect(router.currentRoute.value.path).toBe(home)
    expect(wrapper.text()).toContain('连接暂时中断')
    expect(expense.trip.excludedPeriods).toHaveLength(1)
    vi.mocked(updateReimbursementDraft).mockClear()
    drafts.processingFiles = true
    await router.push(settings)
    expect(router.currentRoute.value.path).toBe(home)
    expect(warning).toHaveBeenCalledWith('请等待材料处理完成后重试')
    expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('连接暂时中断')
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    drafts.processingFiles = false
    await router.push(settings)
    expect(router.currentRoute.value.path).toBe(settings)
    wrapper.unmount()
  })

  it.each([false, true])('resumes autosave after waiting to leave during a local upload, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { request, readback } = savedExpenseReadbackFixture()
    server.draft.input = canonicalNoSubsidyInput()
    vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision) => {
      server.draft = { ...server.draft, revision: revision + 1, input: readback }
      return server.draft
    })
    const { wrapper, expense, drafts, router } = await mountView(undefined, false, mobile)
    const settings = mobile ? '/m/settings' : '/admin/settings'
    try {
      expense.items[0]!.amount = request.items[0]!.amount!
      expense.items[0]!.description = request.items[0]!.description
      drafts.processingFiles = true
      await nextTick()
      await router.push(settings)
      expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
      expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toContain('待保存')
      await vi.advanceTimersByTimeAsync(650)
      expect(updateReimbursementDraft).not.toHaveBeenCalled()

      server.files.push(reimbursementFileFixture({
        id: 'proof-1', role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof', ocrStatus: 'COMPLETE',
      }))
      await drafts.refreshCurrentFiles()
      drafts.processingFiles = false
      await vi.advanceTimersByTimeAsync(650)
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      expect(vi.mocked(updateReimbursementDraft).mock.calls[0]?.[2].items[0]?.description).toBe(request.items[0]!.description)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
      await router.push(settings)
      expect(router.currentRoute.value.path).toBe(settings)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('opens settings from a locked draft without attempting to rewrite it, mobile=%s', async (mobile) => {
    server.draft.status = 'LOCKED'
    const { wrapper, router } = await mountView(undefined, false, mobile)
    await router.push(mobile ? '/m/settings' : '/admin/settings')
    expect(router.currentRoute.value.path).toContain('/settings')
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('autosaves and restores overlapping exclusion input for correction, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expense.includeSubsidy = true
    Object.assign(expense.trip, {
      startDate: '2026-09-01', endDate: '2026-09-03', excludedPeriods: [
        { startDate: '2026-09-01', startTime: '18:00', endDate: '2026-09-03', endTime: '09:00' },
        { startDate: '2026-09-02', startTime: '18:00', endDate: '2026-09-03', endTime: '09:00' },
      ],
    })
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    const sent = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
    expect(sent.trip).toBeNull()
    expect(sent.editingState?.trip.excludedPeriods).toHaveLength(2)
    wrapper.unmount()
    const restored = await mountView(undefined, false, mobile)
    expect(restored.expense.trip.excludedPeriods).toHaveLength(2)
    expect(restored.expense.policyInputError).toContain('非补助时段 1 与时段 2 重叠')
    restored.expense.trip.excludedPeriods.pop()
    expect(restored.expense.policyInputError).toBe('')
    restored.wrapper.unmount()
  })

  it.each([false, true])('autosaves an updated subsidy window with retained conflicting absences and restores them for manual repair, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const absence = { startDate: linkedApproval.startDate, startTime: '09:00', endDate: linkedApproval.startDate, endTime: '09:00' }
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId, tripType: 'business' as const,
      startDate: linkedApproval.startDate, startTime: '09:00',
      endDate: linkedApproval.endDate, endTime: '18:00', excludedPeriods: [absence],
    }
    server.draft = makeDraft({
      relatedApprovalCount: 1, relatedApprovals: [linkedApproval],
      input: {
        ...structuredClone(baseInput), trip: null, trips: [trip],
        editingState: { includeSubsidy: true, trip, trips: [trip] },
      },
    })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    const group = groupOverlappingSubsidyTrips(expense.subsidyTrips)[0]!
    expect(updateSubsidyWindow(group, 'startDate', linkedApproval.endDate)).toBe('')
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    const sent = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
    expect(sent.trips).toEqual([])
    expect(sent.editingState?.trips?.[0]?.excludedPeriods).toEqual([
      absence,
      { type: 'late_departure', endDate: linkedApproval.endDate, endTime: '09:00' },
    ])
    expect(expense.policyInputError).not.toBe('')
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).not.toBe('')
    wrapper.unmount()
    const restored = await mountView(undefined, false, mobile)
    const saved = restored.expense.subsidyTrips[0]!
    expect(saved.excludedPeriods).toEqual(sent.editingState!.trips![0]!.excludedPeriods)
    expect(restored.expense.policyInputError).not.toBe('')
    saved.excludedPeriods![0]!.startDate = linkedApproval.endDate
    saved.excludedPeriods![0]!.endDate = linkedApproval.endDate
    await nextTick()
    expect(restored.expense.policyInputError).toBe('')
    expect(restored.expense.tripPayloads()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(650)
    expect(vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2].trips).toHaveLength(1)
    restored.wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => ['empty', 'one', 'unset', 'absence', 'trip-only'].map(kind => ({ mobile, kind }))))(
    'preserves legacy city attendance on opening the draft, mobile=$mobile kind=$kind', async ({ mobile, kind }) => {
      vi.useFakeTimers()
      const cityOptions = { ...structuredClone(options), attendanceCalendar: { years: [2026], days: {} } }
      cityOptions.travelProfiles[0]!.travelTypeOption = { value: 'city', label: '境内市内项目出差（长/短期）', key: null }
      vi.mocked(getOaReimbursementOptions).mockResolvedValue(cityOptions)
      const attendanceDates = kind === 'unset' ? undefined : kind === 'empty' ? [] : [linkedApproval.endDate]
      const excludedPeriods = kind === 'absence' ? [{
        startDate: linkedApproval.startDate, startTime: '09:00', endDate: linkedApproval.startDate, endTime: '18:00',
      }] : []
      const trip = {
        tripType: 'same_city_project' as const, startDate: linkedApproval.startDate, startTime: '09:00',
        endDate: linkedApproval.endDate, endTime: '18:00', attendanceDates, excludedPeriods,
      }
      server.draft = makeDraft({ relatedApprovalCount: 1, relatedApprovals: [linkedApproval], input: {
        ...structuredClone(baseInput), trip: excludedPeriods.length || !attendanceDates ? null : trip,
        editingState: kind === 'trip-only' ? undefined : { includeSubsidy: true, trip, trips: [] },
      } })
      const { wrapper, expense } = await mountView(undefined, false, mobile)
      try {
        await vi.advanceTimersByTimeAsync(1300)
        await flushPromises()
        expect(expense.subsidyTrips[0]?.attendanceDates).toEqual(attendanceDates)
        const unload = new Event('beforeunload', { cancelable: true })
        window.dispatchEvent(unload)
        expect(unload.defaultPrevented).toBe(false)
        const sent = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
        expect(sent.editingState!.trips![0]?.attendanceDates).toEqual(attendanceDates)
        if (kind === 'absence' || kind === 'unset') {
          expect(expense.policyInputError).toContain('核对')
          expect(sent.trips).toEqual([])
          if (kind === 'absence') expect(sent.editingState!.trips![0]?.excludedPeriods).toEqual(excludedPeriods)
        } else {
          expect(sent.trips![0]?.attendanceDates).toEqual(attendanceDates)
        }
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['business', 'old-id', 'editing-id'].map(kind => ({ mobile, kind }))))(
    'requires confirmation across reloads for an unmatched legacy trip, mobile=$mobile kind=$kind', async ({ mobile, kind }) => {
      vi.useFakeTimers()
      const city = kind !== 'business'
      if (city) {
        const catalog = { ...structuredClone(options), attendanceCalendar: { years: [2026], days: {} } }
        catalog.travelProfiles[0]!.travelTypeOption = { value: 'city', label: '境内市内项目出差（长/短期）', key: null }
        vi.mocked(getOaReimbursementOptions).mockResolvedValue(catalog)
      }
      const trip = {
        tripType: city ? 'same_city_project' as const : 'business' as const,
        startDate: city ? linkedApproval.startDate : '2026-09-01', startTime: '09:00',
        endDate: city ? linkedApproval.endDate : '2026-09-01', endTime: '18:00',
        ...(city ? { relatedApprovalId: 'old-id', attendanceDates: [linkedApproval.startDate] } : {}),
      }
      server.draft = makeDraft({
        relatedApprovalCount: 1, relatedApprovals: [linkedApproval],
        input: {
          ...structuredClone(baseInput), accountingSourceVerified: true,
          trip: kind === 'editing-id' ? null : trip,
          editingState: kind === 'business' ? undefined : {
            includeSubsidy: true, trip: kind === 'editing-id' ? trip : { ...trip, relatedApprovalId: undefined }, trips: [],
          },
        },
      })
      for (let opening = 0; opening < 2; opening++) {
        const { wrapper, expense } = await mountView(undefined, false, mobile)
        try {
          await vi.advanceTimersByTimeAsync(1300)
          await flushPromises()
          expect(expense.policyInputError).toContain('核对旧稿')
          expect(expense.tripPayloads()).toEqual([])
          expect(server.draft.input.editingState?.trip).toMatchObject(trip)
          expect(server.draft.input.trips ?? []).toEqual([])
          if (kind !== 'editing-id') expect(server.draft.input.trip).toMatchObject(trip)
        } finally { wrapper.unmount() }
      }
    },
  )

  it.each([false, true])('waits for an explicit attendance choice after the calendar is supplied, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const catalog = { ...structuredClone(options), attendanceCalendar: { years: [], days: {} } }
    catalog.travelProfiles[0]!.travelTypeOption = { value: 'city', label: '境内市内项目出差（长/短期）', key: null }
    vi.mocked(getOaReimbursementOptions).mockResolvedValue(catalog)
    server.draft = makeDraft({ relatedApprovalCount: 1, relatedApprovals: [linkedApproval], input: {
      ...structuredClone(baseInput), accountingSourceVerified: true,
    } })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      expense.setSubsidyIncluded(true)
      await vi.advanceTimersByTimeAsync(1300)
      expect(expense.policyInputError).toContain('节假日')
      drafts.reimbursementOptions!.attendanceCalendar = { years: [2026], days: {} }
      await vi.advanceTimersByTimeAsync(1300)
      expect(expense.policyInputError).toContain('核对并选择')
      expect(server.draft.input.editingState?.trips?.[0]?.attendanceDates).toBeUndefined()
      expect(server.draft.input.trips).toEqual([])
      expense.subsidyTrips[0]!.attendanceDates = []
      await vi.advanceTimersByTimeAsync(1300)
      expect(server.draft.input.trips?.[0]?.attendanceDates).toEqual([])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps city attendance choices when approvals overlap and change, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const catalog = { ...structuredClone(options), attendanceCalendar: { years: [2026], days: {} } }
    catalog.travelProfiles[0]!.travelTypeOption = { value: 'city', label: '境内市内项目出差（长/短期）', key: null }
    vi.mocked(getOaReimbursementOptions).mockResolvedValue(catalog)
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId, tripType: 'same_city_project' as const,
      startDate: linkedApproval.startDate, startTime: '09:00', endDate: linkedApproval.endDate, endTime: '18:00',
      attendanceDates: [linkedApproval.startDate, linkedApproval.endDate],
    }
    server.draft = makeDraft({ relatedApprovalCount: 1, relatedApprovals: [linkedApproval], input: {
      ...structuredClone(baseInput), accountingSourceVerified: true, trips: [trip],
      editingState: { includeSubsidy: true, trip, trips: [trip] },
    } })
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      const other = { ...linkedApproval, processInstanceId: 'B', startDate: '2026-09-01', endDate: '2026-09-03' }
      const picker = wrapper.getComponent(TravelApprovalSelectorStub)
      for (const rows of [[linkedApproval, other], [other]]) {
        vi.mocked(replaceReimbursementRelatedApprovals).mockImplementationOnce(async (_id, revision) => {
          server.draft = { ...server.draft, revision: revision + 1, relatedApprovalCount: rows.length, relatedApprovals: rows }
          return server.draft
        })
        picker.vm.$emit('update:modelValue', rows.map(row => ({ ...selection, processInstanceId: row.processInstanceId })))
        await flushPromises()
        await vi.advanceTimersByTimeAsync(1300)
        await flushPromises()
        expect(server.draft.input.trips).toHaveLength(rows.length)
        const days = server.draft.input.trips!.flatMap(item => item.attendanceDates).sort()
        expect(days).toEqual(rows.length === 2 ? ['2026-08-31', '2026-09-02', '2026-09-03'] : ['2026-09-02', '2026-09-03'])
      }
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps ambiguous legacy attendance for review instead of splitting it, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const cityOptions = { ...structuredClone(options), attendanceCalendar: { years: [2025, 2026], days: {} } }
    cityOptions.travelProfiles[0]!.travelTypeOption = { value: 'city', label: '境内市内项目出差（长/短期）', key: null }
    vi.mocked(getOaReimbursementOptions).mockResolvedValue(cityOptions)
    const trip = {
      tripType: 'same_city_project' as const, startDate: '2025-12-31', startTime: '09:00',
      endDate: '2026-01-02', endTime: '18:00', attendanceDates: ['2025-12-31'],
    }
    server.draft = makeDraft({
      relatedApprovalCount: 2,
      relatedApprovals: [
        { ...linkedApproval, startDate: trip.startDate, endDate: '2026-01-01' },
        { ...linkedApproval, processInstanceId: 'other', startDate: '2026-01-01', endDate: trip.endDate },
      ],
      input: { ...structuredClone(baseInput), trip, editingState: { includeSubsidy: true, trip, trips: [] } },
    })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    try {
      await vi.advanceTimersByTimeAsync(1300)
      await flushPromises()
      expect(expense.subsidyTrips).toEqual([])
      expect(expense.policyInputError).toContain('核对旧稿')
      expect(server.draft.input.trip?.attendanceDates).toEqual(['2025-12-31'])
      expect(server.draft.input.editingState?.trip.attendanceDates).toEqual(['2025-12-31'])
      expect(expense.tripPayloads()).toEqual([])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('removes approvals individually when the remaining proof is expired, mobile=%s', async (mobile) => {
    const first = { ...linkedApproval, processInstanceId: 'A', title: '合成审批 A' }
    const second = { ...linkedApproval, processInstanceId: 'B', title: '合成审批 B' }
    server.draft = makeDraft({ relatedApprovals: [first, second], relatedApprovalCount: 2,
      input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true } })
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile, false, true)
    try {
      const panel = wrapper.get('[data-testid="travel-approval-section"]')
      const remove = (title: string) => panel.findAll('.travel-approval-row')
        .find(row => row.text().includes(title))!.get<HTMLInputElement>('input[type="checkbox"]').setValue(false)
      const count = panel.get('.travel-approval-count')
      const originalItems = expense.buildDraftExpenseItems()
      const originalFiles = structuredClone(server.files)
      expect(count.text()).toBe('已选 2 张')
      expect(panel.findAll('button').some(button => button.text() === '清空已选审批')).toBe(false)

      vi.mocked(replaceReimbursementRelatedApprovals).mockImplementationOnce(async (_id, revision) => {
        server.draft = { ...server.draft, revision: revision + 1, relatedApprovals: [second], relatedApprovalCount: 1,
          input: { ...server.draft.input, accountingSourceVerified: false } }
        return server.draft
      })
      await remove(first.title)
      await flushPromises()
      expect(count.text()).toBe('已选 1 张')
      expect(drafts.currentDraft?.relatedApprovals).toEqual([second])
      expect(wrapper.text()).not.toContain('所选出差审批未保存')
      expect(wrapper.text()).toContain('重新确认出差审批')
      expect(replaceReimbursementRelatedApprovals).toHaveBeenLastCalledWith('draft-1', 1,
        [expect.objectContaining({ processInstanceId: second.processInstanceId })], expect.anything())

      await remove(second.title)
      await flushPromises()
      expect(count.text()).toBe('已选 0 张')
      expect(replaceReimbursementRelatedApprovals).toHaveBeenLastCalledWith('draft-1', 2, [], expect.anything())
      expect(expense.buildDraftExpenseItems()).toEqual(originalItems)
      expect(drafts.files).toEqual(originalFiles)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => [false, true].map(changed => ({ mobile, changed }))))(
    'retries removing the last approval only if the saved selection is unchanged, mobile=$mobile changed=$changed',
    async ({ mobile, changed }) => {
      server.draft = makeDraft({ relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
        input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true } })
      const { wrapper } = await mountView(undefined, false, mobile)
      try {
        const picker = wrapper.getComponent(TravelApprovalSelectorStub)
        vi.mocked(replaceReimbursementRelatedApprovals).mockImplementationOnce(async () => {
          if (changed) {
            server.draft = { ...server.draft, revision: 2, relatedApprovalCount: 2,
              relatedApprovals: [linkedApproval, { ...linkedApproval, processInstanceId: 'concurrent-approval' }] }
          }
          throw new Error('合成请求超时')
        })
        picker.vm.$emit('update:modelValue', [])
        await flushPromises()
        expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
        expect(picker.props('modelValue')).toHaveLength(changed ? 2 : 1)
        if (changed) {
          expect(wrapper.text()).not.toContain('重试保存')
          await visibleButton(wrapper, '核对最新报销内容').trigger('click')
          await flushPromises()
          expect(picker.props('modelValue')).toHaveLength(2)
          expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
        } else {
          await visibleButton(wrapper, '重试保存').trigger('click')
          await flushPromises()
          expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledTimes(2)
          expect(picker.props('modelValue')).toEqual([])
        }
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => [false, true].map(expenseFailed => ({ mobile, expenseFailed }))))(
    'retries last-approval removal on the acknowledged expense revision, mobile=$mobile expenseFailed=$expenseFailed',
    async ({ mobile, expenseFailed }) => {
      vi.useFakeTimers()
      server.draft = makeDraft({ relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
        input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true } })
      const { wrapper, expense } = await mountView(undefined, false, mobile)
      try {
        const gate = deferred<void>()
        const save = vi.mocked(updateReimbursementDraft).getMockImplementation()!
        vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (...args) => {
          await gate.promise
          return save(...args)
        })
        if (!expenseFailed) {
          vi.mocked(replaceReimbursementRelatedApprovals).mockRejectedValueOnce(new Error('合成审批保存超时'))
        }
        expense.items[0]!.description = '本页保存的费用说明'
        await nextTick()
        await vi.advanceTimersByTimeAsync(650)
        expect(updateReimbursementDraft).toHaveBeenCalledOnce()
        const picker = wrapper.getComponent(TravelApprovalSelectorStub)
        picker.vm.$emit('update:modelValue', [])
        await flushPromises()
        expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
        if (expenseFailed) gate.reject(new Error('合成费用保存失败'))
        else gate.resolve(undefined)
        await flushPromises()
        expect(picker.props('modelValue')).toHaveLength(1)

        await visibleButton(wrapper, '重试保存').trigger('click')
        await flushPromises()
        expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledTimes(expenseFailed ? 1 : 2)
        expect(replaceReimbursementRelatedApprovals).toHaveBeenLastCalledWith('draft-1', 2, [], expect.anything())
        expect(picker.props('modelValue')).toEqual([])
        expect(server.draft.input.items[0]?.description).toBe('本页保存的费用说明')
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('autosaves and restores exact attendance dates after changing only a day selection, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const cityOptions = { ...structuredClone(options), attendanceCalendar: { years: [2026], days: { [linkedApproval.startDate]: { working: false, name: "合成休息日" } } } }
    cityOptions.travelProfiles[0]!.travelTypeOption = { value: 'city', label: '境内市内项目出差（长/短期）', key: null }
    vi.mocked(getOaReimbursementOptions).mockResolvedValue(cityOptions)
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId, tripType: 'same_city_project' as const,
      startDate: linkedApproval.startDate, startTime: '09:00', endDate: linkedApproval.endDate, endTime: '18:00',
      attendanceDates: [linkedApproval.startDate, linkedApproval.endDate],
    }
    server.draft = makeDraft({ relatedApprovalCount: 1, relatedApprovals: [linkedApproval], input: {
      ...structuredClone(baseInput), trip: null, trips: [trip], editingState: { includeSubsidy: true, trip, trips: [trip] },
    } })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expect(expense.attendanceCalendar).toEqual(cityOptions.attendanceCalendar)
    expect(expense.subsidyTrips[0]!.attendanceDates).toContain(linkedApproval.startDate)
    expense.subsidyTrips[0]!.attendanceDates = [linkedApproval.endDate]
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    const sent = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
    expect(sent.trips![0]!.attendanceDates).toEqual([linkedApproval.endDate])
    expect(sent.editingState!.trips![0]!.attendanceDates).toEqual([linkedApproval.endDate])
    wrapper.unmount()
    const restored = await mountView(undefined, false, mobile)
    expect(restored.expense.subsidyTrips[0]!.attendanceDates).toEqual([linkedApproval.endDate])
    restored.wrapper.unmount()
  })

  it('restores incomplete editing state after reload without turning the subsidy switch off', async () => {
    server.draft.input = {
      ...server.draft.input,
      trip: null,
      editingState: {
        includeSubsidy: true,
        trip: { tripType: 'project', startDate: '2026-09-01', startTime: '09:00', endDate: '', endTime: '18:00' },
      },
      items: [{ ...baseInput.items[0]!, amount: null }],
    }
    const { wrapper, expense } = await mountView()
    expect(expense.includeSubsidy).toBe(true)
    expect(expense.trip.startDate).toBe('2026-09-01')
    expect(expense.trip.endDate).toBe('')
    expect(expense.items[0]?.amount).toBe('')
    wrapper.unmount()
  })

  it('keeps edits enabled during a slow autosave and persists the newer edit next', async () => {
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pending.promise)
    const { wrapper, expense } = await mountView()
    expense.items[0]!.description = '请求中的说明'
    const saving = saveCurrent(wrapper)
    await vi.waitFor(() => expect(updateReimbursementDraft).toHaveBeenCalledOnce())
    const input = vi.mocked(updateReimbursementDraft).mock.calls[0]![2]
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expense.items[0]!.description = '请求发出后的新说明'
    pending.resolve(makeDraft({ revision: 2, input }))
    await saving
    expect(expense.items[0]?.description).toBe('请求发出后的新说明')
    expect(updateReimbursementDraft).toHaveBeenCalledTimes(2)
    expect(vi.mocked(updateReimbursementDraft).mock.calls[1]?.[1]).toBe(2)
    expect(vi.mocked(updateReimbursementDraft).mock.calls[1]?.[2].items[0]?.description).toBe('请求发出后的新说明')
    expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    wrapper.unmount()
  })

  it.each([false, true])('keeps autosave errors visible without scrolling or losing edits, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    const scroll = observeScrollIntoView()
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('自动保存暂时中断'), {
      isAxiosError: true,
      response: { status: 503, data: { error: { message: '自动保存暂时中断' }, requestId: 'synthetic-save-id' } },
    }))
    expense.items[0]!.description = '失败后仍在编辑的内容'
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(wrapper.get('[data-testid="reimbursement-attention"]').text()).toContain('保存失败')
    const alert = wrapper.get('[data-testid="autosave-error"]')
    expect(alert.find('.el-alert__icon').exists()).toBe(true)
    expect(alert.get('.save-error-detail').text()).toContain('自动保存暂时中断')
    expect(alert.get('.request-reference').text()).toContain('synthetic-save-id')
    expect(alert.find('button[aria-label="复制请求编号"]').exists()).toBe(true)
    expect(alert.text()).not.toContain('（请求编号')
    expect(scroll).not.toHaveBeenCalled()
    expect(expense.items[0]?.description).toBe('失败后仍在编辑的内容')
    await visibleButton(wrapper, '查看并处理').trigger('click')
    await flushPromises()
    expect(scroll.mock.contexts.at(-1)).toBe(wrapper.get('[data-attention-target="save"]').element)
    await visibleButton(wrapper, '重试保存').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="reimbursement-attention"]').exists()).toBe(false)
    expect(expense.items[0]?.description).toBe('失败后仍在编辑的内容')
    wrapper.unmount()
  })

  it('shows save failure and retries without losing the current edit', async () => {
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(new Error('连接暂时中断'))
    const { wrapper, expense } = await mountView()
    expense.items[0]!.description = '本页的新内容'
    await expect(saveCurrent(wrapper)).rejects.toThrow('连接暂时中断')
    await nextTick()
    const error = wrapper.get('[data-testid="autosave-error"]')
    expect(error.text()).toContain('保存失败')
    expect(error.text()).toContain('连接暂时中断')
    expect(wrapper.find('[data-testid="autosave-status"]').exists()).toBe(false)
    expect(expense.items[0]?.description).toBe('本页的新内容')
    await error.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    expect(updateReimbursementDraft).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('does not turn an ordinary failed save into an endless automatic retry loop', async () => {
    vi.useFakeTimers()
    const { wrapper, expense } = await mountView()
    vi.mocked(updateReimbursementDraft).mockRejectedValue(new Error('连接暂时中断'))
    expense.items[0]!.description = '需要保留的修改'
    await nextTick()
    await vi.advanceTimersByTimeAsync(3000)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('保存失败')
    wrapper.unmount()
  })

  it('derives one subsidy period directly from each selected approval', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const { wrapper, expense, drafts } = await mountView()
    drafts.travelApprovals = [{
      ...linkedApproval,
      profileDisplayName: '境内出差',
      travelTypeOption: { value: 'business', label: '境内出差', key: null },
      companyOption: options.companyOptions[0]!,
      budgetCodeOption: options.budgetCodeOptions[0]!,
      unavailableReason: null,
      createdAt: '2026-08-30T00:00:00Z',
      finishedAt: '2026-08-31T00:00:00Z',
    }]
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    expense.includeSubsidy = true
    await flushPromises()

    expect(wrapper.findComponent(TravelApprovalSelectorStub).props()).toMatchObject({
      requiredStartDate: '',
      requiredEndDate: '',
    })
    expect(expense.subsidyTrips).toEqual([expect.objectContaining({
      relatedApprovalId: 'travel-instance-1',
      startDate: '2026-08-31',
      endDate: '2026-09-02',
    })])
    server.draft.totals = { ...server.draft.totals, subsidyTotal: '300.00', totalAmount: '344.89' }
    vi.mocked(calculateTotals).mockResolvedValue(server.draft.totals)
    await expense.refreshCalculations()
    await visibleButton(wrapper, '提交 OA').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true])(
    'renders multiple travel periods as separate responsive rows (mobile=%s)',
    async (mobile) => {
      const { wrapper, expense } = await mountView(undefined, false, mobile)
      expense.subsidyTrips = [
        {
          relatedApprovalId: 'travel-instance-1', tripType: 'business',
          startDate: '2026-06-30', startTime: '09:00', endDate: '2026-07-03', endTime: '18:00',
        },
        {
          relatedApprovalId: 'travel-instance-2', tripType: 'business',
          startDate: '2026-07-04', startTime: '09:00', endDate: '2026-07-07', endTime: '18:00',
        },
      ]
      await nextTick()

      const summary = wrapper.get('[data-testid="derived-accounting-summary"]')
      expect(summary.findAll('dl')).toHaveLength(1)
      expect(summary.get('dl').classes().includes('derived-accounting-list--desktop')).toBe(!mobile)
      expect(summary.get('.travel-periods__count').text()).toBe('共 2 个时间段')
      const rows = summary.get('[data-testid="travel-periods"]').findAll('.travel-periods__item')
      expect(rows.map(row => row.text())).toEqual([
        '2026-06-30至2026-07-03',
        '2026-07-04至2026-07-07',
      ])
      expect(rows[1]?.attributes('aria-label')).toBe('2026-07-04 至 2026-07-07')

      expense.subsidyTrips = [{ ...expense.subsidyTrips[0]!, endDate: '2026-06-30' }]
      await nextTick()
      expect(summary.find('.travel-periods__count').exists()).toBe(false)
      expect(summary.get('[data-testid="travel-periods"]').findAll('time')).toHaveLength(1)
      wrapper.unmount()
    },
  )

  it('recalculates restored per-approval subsidies after workspace initialization', async () => {
    vi.useFakeTimers()
    const restoredTrip = {
      relatedApprovalId: linkedApproval.processInstanceId,
      tripType: 'business' as const,
      startDate: linkedApproval.startDate,
      startTime: '09:00',
      endDate: linkedApproval.endDate,
      endTime: '18:00',
      policyConfirmed: false,
    }
    server.draft = makeDraft({
      input: {
        ...structuredClone(baseInput),
        trip: null,
        trips: [],
        editingState: {
          includeSubsidy: true,
          trip: { ...restoredTrip },
          trips: [{ ...restoredTrip }],
        },
      },
      relatedApprovalCount: 1,
      relatedApprovals: [linkedApproval],
    })
    vi.mocked(calculateTotals).mockResolvedValue({
      ...server.draft.totals,
      subsidyTotal: '300.00',
      totalAmount: '344.89',
      subsidy: {
        relatedApprovalId: linkedApproval.processInstanceId,
        tripType: 'business', calendarDays: 3, effectiveDays: '3.0',
        dailyRate: '100.00', total: '300.00',
      },
      subsidies: [{
        relatedApprovalId: linkedApproval.processInstanceId,
        tripType: 'business', calendarDays: 3, effectiveDays: '3.0',
        dailyRate: '100.00', total: '300.00',
      }],
    })

    const { wrapper, expense } = await mountView()
    vi.mocked(calculateTotals).mockClear()
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()

    expect(calculateTotals).toHaveBeenCalledWith(
      [expect.objectContaining({ relatedApprovalId: linkedApproval.processInstanceId })],
      expect.any(Array),
    )
    expect(expense.totals?.subsidyTotal).toBe('300.00')
    wrapper.unmount()
    vi.useRealTimers()
  })

  it('recalculates when a per-approval departure or return period changes', async () => {
    vi.useFakeTimers()
    server.draft = makeDraft({
      relatedApprovalCount: 1,
      relatedApprovals: [linkedApproval],
    })
    const { wrapper, expense } = await mountView()
    expense.setSubsidyIncluded(true)
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()
    vi.mocked(calculateTotals).mockClear()

    expense.subsidyTrips[0]!.startTime = '18:00'
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()

    expect(calculateTotals).toHaveBeenCalledWith(
      [expect.objectContaining({
        relatedApprovalId: linkedApproval.processInstanceId,
        startTime: '18:00',
      })],
      expect.any(Array),
    )
    wrapper.unmount()
    vi.useRealTimers()
  })

  it.each([false, true])('offers save retry when changing department cannot save local edits, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts, expense } = await mountView((auth) => {
      auth.session!.departments.push({ id: '200', name: '另一演示部门' })
    }, false, mobile)
    drafts.travelApprovals = [{
      ...linkedApproval, originatorDepartmentId: '200', profileDisplayName: '境内出差',
      travelTypeOption: { value: 'business', label: '境内出差', key: null },
      companyOption: options.companyOptions[0]!, budgetCodeOption: options.budgetCodeOptions[0]!,
      unavailableReason: null, createdAt: '2026-08-30T00:00:00Z', finishedAt: '2026-08-31T00:00:00Z',
    }]
    expense.items[0]!.description = '切换部门前的本页输入'
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(new Error('保存连接中断'))
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()

    expect(selectDepartmentFromTravelApproval).not.toHaveBeenCalled()
    expect(wrapper.findAll('button').some((button) => button.text() === '重新加载')).toBe(false)
    expect(expense.items[0]?.description).toBe('切换部门前的本页输入')
    await visibleButton(wrapper, '重试保存').trigger('click')
    await flushPromises()
    expect(server.draft.input.items[0]?.description).toBe('切换部门前的本页输入')
    wrapper.unmount()
  })

  it.each([false, true])('keeps dirty input when a template change makes the page readonly, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense, drafts, router } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '新版模板加载前的编辑'
    drafts.reimbursementOptions = { ...options, templateConfigVersion: options.templateConfigVersion + 1 }
    await nextTick()
    await router.push(mobile ? '/m/settings' : '/admin/settings')
    expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(expense.items[0]?.description).toBe('新版模板加载前的编辑')
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).map(kind => ({ mobile, kind }))))(
    'opens settings from an unconfigured blank workspace without a discard warning, mobile=$mobile kind=$kind',
    async ({ mobile, kind }) => {
      vi.useFakeTimers()
      const unavailable = Object.assign(new Error('请先配置 OA 表单'), {
        isAxiosError: true,
        response: { data: { error: { code: kind === 'general' ? 'OA_GENERAL_TEMPLATE_NOT_CONFIGURED' : 'OA_TEMPLATE_NOT_CONFIGURED' } } },
      })
      vi.mocked(getOaReimbursementOptions).mockRejectedValue(unavailable)
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
      const { wrapper, drafts, router } = await mountView(() => {
        useReimbursementDraftStore().reimbursementKind = kind
      }, false, mobile)
      try {
        expect(drafts.currentDraft).toBeNull()
        const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
        await router.push(mobile ? '/m/settings' : '/admin/settings')
        expect(confirm).not.toHaveBeenCalled()
        expect(router.currentRoute.value.path).toBe(mobile ? '/m/settings' : '/admin/settings')
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).map(kind => ({ mobile, kind }))))(
    'opens settings after switching to an unconfigured empty reimbursement type, mobile=$mobile kind=$kind',
    async ({ mobile, kind }) => {
      vi.useFakeTimers()
      const sourceKind = kind === 'general' ? 'travel' : 'general'
      server.draft = makeDraft({ kind: sourceKind, input: canonicalNoSubsidyInput(),
        ...(sourceKind === 'travel' ? { relatedApprovals: [linkedApproval], relatedApprovalCount: 1 } : {}) })
      const unavailable = Object.assign(new Error('请先配置 OA 表单'), {
        isAxiosError: true,
        response: { data: { error: { code: kind === 'general' ? 'OA_GENERAL_TEMPLATE_NOT_CONFIGURED' : 'OA_TEMPLATE_NOT_CONFIGURED' } } },
      })
      vi.mocked(getOaReimbursementOptions).mockImplementation(async request => {
        if ((request?.kind ?? 'travel') === kind) throw unavailable
        return options
      })
      const { wrapper, drafts, router } = await mountView(() => {
        useReimbursementDraftStore().reimbursementKind = sourceKind
      }, false, mobile)
      try {
        expect(drafts.currentDraft?.id).toBe(server.draft.id)
        await wrapper.get(`[data-testid="switch-${kind}"]`).trigger('click')
        await flushPromises()
        expect(drafts.reimbursementKind).toBe(kind)
        expect(drafts.currentDraft).toBeNull()
        const sourceInput = structuredClone(server.draft.input)
        vi.mocked(updateReimbursementDraft).mockClear()
        const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
        await router.push(mobile ? '/m/settings' : '/admin/settings')
        expect(confirm).not.toHaveBeenCalled()
        expect(router.currentRoute.value.path).toBe(mobile ? '/m/settings' : '/admin/settings')
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
        expect(server.draft.input).toEqual(sourceInput)
        expect(server.files).toEqual([activeFile])
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).map(kind => ({ mobile, kind }))))('lets an administrator enter settings to repair unavailable OA templates after confirming unsaved input, mobile=$mobile kind=$kind', async ({ mobile, kind }) => {
    server.draft = makeDraft({ kind, input: canonicalNoSubsidyInput() })
    const unavailable = Object.assign(new Error('请先确认 OA 表单'), {
      isAxiosError: true,
      response: { data: { error: { code: 'OA_TEMPLATE_CONFIRMATION_REQUIRED', message: '请先确认 OA 表单' } } },
    })
    vi.mocked(getOaReimbursementOptions).mockRejectedValue(unavailable)
    const { wrapper, expense, router } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = kind
    }, false, mobile)
    expense.items[0]!.description = '表单不可用时仍保留的本页说明'
    await nextTick()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValueOnce(undefined as never)
    await router.push(mobile ? '/m/settings' : '/admin/settings')
    expect(confirm).toHaveBeenCalledOnce()
    expect(router.currentRoute.value.path).toBe(mobile ? '/m/settings' : '/admin/settings')
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    expect(server.draft.input.items[0]?.description).not.toBe('表单不可用时仍保留的本页说明')
    wrapper.unmount()
  })

  it.each([false, true])('opens template settings from a blocked restored draft without treating normalization as an edit, mobile=%s', async (mobile) => {
    const unavailable = Object.assign(new Error('请先确认 OA 表单'), {
      isAxiosError: true,
      response: { data: { error: { code: 'OA_TEMPLATE_CONFIRMATION_REQUIRED', message: '请先确认 OA 表单' } } },
    })
    vi.mocked(getOaReimbursementOptions).mockRejectedValue(unavailable)
    const { wrapper, router } = await mountView(undefined, false, mobile)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
    const warning = vi.spyOn(shortNotice, 'warning')
    await visibleButton(wrapper, '重新检查表单').trigger('click')
    await flushPromises()
    expect(getOaReimbursementOptions).toHaveBeenCalledTimes(2)
    expect(wrapper.get('[data-attention-target="options"]').text()).toContain('请前往系统设置确认 OA 表单')
    expect(warning).not.toHaveBeenCalled()
    await visibleButton(wrapper, '前往系统设置确认表单').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe(mobile ? '/m/settings' : '/admin/settings')
    expect(router.currentRoute.value.hash).toBe('#oa-template-catalog')
    expect(confirm).not.toHaveBeenCalled()
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    vi.mocked(getOaReimbursementOptions).mockResolvedValue(options)
    await router.push(mobile ? '/m' : '/')
    await flushPromises()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).map(kind => ({ mobile, kind }))))('keeps real unsaved input when the administrator cancels opening template settings, mobile=$mobile kind=$kind', async ({ mobile, kind }) => {
    server.draft = makeDraft({ kind, input: canonicalNoSubsidyInput() })
    const { wrapper, expense, drafts, router } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = kind
    }, false, mobile)
    expense.items[0]!.description = '需要保留的本页修改'
    drafts.reimbursementOptionsError = 'OA 表单需要确认'
    drafts.reimbursementOptionsErrorCode = 'OA_TEMPLATE_CONFIRMATION_REQUIRED'
    await nextTick()
    vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
    await router.push(mobile ? '/m/settings' : '/admin/settings')
    expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
    expect(expense.items[0]?.description).toBe('需要保留的本页修改')
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('offers a new form when an open draft expires, mobile=%s', async (mobile) => {
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '过期时还没保存的费用说明'
    drafts.currentDraft = { ...drafts.currentDraft!, status: 'EXPIRED' }
    await nextTick()
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
      .mockRejectedValueOnce('cancel')
      .mockResolvedValueOnce(undefined as never)
    const restart = visibleButton(wrapper, '重新填写')
    expect(restart.isVisible()).toBe(true)
    await restart.trigger('click')
    await flushPromises()
    expect(expense.items[0]?.description).toBe('过期时还没保存的费用说明')
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    await restart.trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(drafts.currentDraft?.id).toBe('draft-created')
    expect(wrapper.get('[data-testid="mobile-approval-step"]').isVisible()).toBe(true)
    expect(deleteReimbursementDraft).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('updates a travel department in place without opening completed history, mobile=%s', async mobile => {
    const destination = { id: '200', name: '第二部门' }
    const { wrapper, drafts } = await mountView(auth => { auth.session!.departments.push(destination) }, false, mobile)
    try {
      vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async (_id, revision) => {
        server.draft = { ...server.draft, revision: revision + 1, department: destination,
          relatedApprovals: [linkedApproval] }
        return { draft: server.draft, selectedDepartment: destination }
      })
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection]); await flushPromises()
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(drafts.currentDraft?.status).toBe('DRAFT')
      expect(drafts.currentDraft?.department).toEqual(destination)
      expect(getOaReimbursementSubmissionForDraft).not.toHaveBeenCalled()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('refreshes unavailable options without replacing the draft, mobile=%s', async (mobile) => {
    vi.mocked(getOaReimbursementOptions).mockRejectedValueOnce(new Error('报销选项暂不可用'))
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    expect(wrapper.findComponent(TravelApprovalSelectorStub).props('readonly')).toBe(true)
    const refresh = visibleButton(wrapper, '刷新表单与审批')
    expect(refresh.isVisible()).toBe(true)
    await refresh.trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('draft-1')
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    expect(getOaReimbursementOptions).toHaveBeenCalledTimes(2)
    expect(wrapper.findComponent(TravelApprovalSelectorStub).props('readonly')).toBe(false)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => (['amount', 'originalAmount', 'relatedApprovalId'] as const)
    .map((field) => ({ mobile, field }))))('pauses autosave when an approval timeout reads another tab’s $field edits, mobile=$mobile', async ({ mobile, field }) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    if (field === 'originalAmount') Object.assign(server.draft.input.items[0]!, {
      originalCurrency: 'USD', originalAmount: '999999999999999.90',
    })
    if (field === 'relatedApprovalId') server.draft.input.editingState!.trip.relatedApprovalId = 'saved-approval'
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '本页尚未保存的说明'
    const concurrent = structuredClone(server.draft.input)
    if (field === 'amount') concurrent.items[0]!.amount = '88.88'
    else if (field === 'originalAmount') concurrent.items[0]!.originalAmount = '999999999999999.91'
    else concurrent.editingState!.trip.relatedApprovalId = 'other-approval'
    server.draft = { ...server.draft, revision: 2, input: concurrent }
    vi.mocked(replaceReimbursementRelatedApprovals).mockRejectedValueOnce(new Error('审批保存响应超时'))
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()
    await vi.advanceTimersByTimeAsync(1200)
    expect(drafts.currentDraft?.revision).toBe(2)
    expect(expense.items[0]?.description).toBe('本页尚未保存的说明')
    expect(visibleButton(wrapper, '核对最新报销内容').isVisible()).toBe(true)
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    expect(server.draft.input).toEqual(concurrent)
    wrapper.unmount()
  })

  it.each([false, true])('keeps saved subsidy exclusions when approval removal fails, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId, tripType: 'business' as const,
      startDate: linkedApproval.startDate, endDate: linkedApproval.endDate, startTime: '09:00', endTime: '18:00',
      excludedPeriods: [{ startDate: linkedApproval.startDate, endDate: linkedApproval.startDate, startTime: '09:00', endTime: '18:00' }],
    }
    server.draft = makeDraft({
      input: { ...baseInput, trip: null, trips: [trip], editingState: { includeSubsidy: true, trip, trips: [trip] } },
      relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
    })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    await vi.advanceTimersByTimeAsync(650)
    vi.mocked(updateReimbursementDraft).mockClear()
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(replaceReimbursementRelatedApprovals).mockReturnValueOnce(pending.promise)
    const approvalSelector = wrapper.findComponent(TravelApprovalSelectorStub)
    approvalSelector.vm.$emit('update:modelValue', [])
    await flushPromises()
    expect(expense.subsidyTrips[0]?.excludedPeriods).toMatchObject(trip.excludedPeriods)
    pending.reject(new Error('审批保存响应超时'))
    await flushPromises()
    await vi.advanceTimersByTimeAsync(1200)
    expect(approvalSelector.props('modelValue')).toHaveLength(1)
    expect(expense.subsidyTrips[0]?.excludedPeriods).toMatchObject(trip.excludedPeriods)
    expect(server.draft.input.editingState?.trips?.[0]?.excludedPeriods).toMatchObject(trip.excludedPeriods)
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('resumes a paused autosave when new reimbursement is cancelled, mobile=%s', async mobile => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const pending = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    vi.spyOn(ElMessageBox, 'confirm').mockReturnValueOnce(pending.promise)
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    try {
      expense.items[0]!.description = '继续原单'
      await nextTick()
      await visibleButton(wrapper, '新开一笔').trigger('click')
      await vi.advanceTimersByTimeAsync(750)
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      pending.reject('cancel')
      await flushPromises()
      await vi.advanceTimersByTimeAsync(1250)
      await flushPromises()
      expect(server.draft.input.items[0]?.description).toBe('继续原单')
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('retries an autosave once when only the revision changed, mobile=%s', async mobile => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async () => {
        const input = structuredClone(server.draft.input)
        delete input.items[0]!.paymentProofFileIds
        server.draft = { ...server.draft, revision: 3, input }
        throw { isAxiosError: true, response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT' } } } }
      })
      expense.items[0]!.description = '本页新说明'
      await nextTick()
      await vi.advanceTimersByTimeAsync(850)
      await flushPromises()
      expect(server.draft.input.items[0]?.description).toBe('本页新说明')
      expect(server.draft.revision).toBe(4)
      expect(drafts.revisionConflict).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('does not replay conflicting edits before an explicit reload, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const conflict = Object.assign(new Error('报销内容版本已更新'), {
      isAxiosError: true,
      response: { data: { error: { code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT' } } },
    })
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(conflict)
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    const remoteInput = structuredClone(baseInput)
    remoteInput.items[0]!.description = '服务器已有的修改'
    server.draft = makeDraft({ revision: 2, input: remoteInput })
    expense.items[0]!.description = '本页尚未保存的修改'
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(expense.items[0]?.description).toBe('本页尚未保存的修改')
    expect(wrapper.find('[data-testid="autosave-status"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="autosave-error"]').text()).not.toContain('重试保存')
    expect(visibleButton(wrapper, '核对最新报销内容').isVisible()).toBe(true)
    await vi.advanceTimersByTimeAsync(1200)
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
      .mockResolvedValueOnce('confirm' as never)
    await visibleButton(wrapper, '核对最新报销内容').trigger('click')
    await flushPromises()
    expect(expense.items[0]?.description).toBe('本页尚未保存的修改')
    await visibleButton(wrapper, '核对最新报销内容').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(expense.items[0]?.description).toBe('服务器已有的修改')
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true])('releases the reload confirmation after history is cancelled, mobile=%s', async mobile => {
    server.draft = makeDraft({ status: 'EXPIRED', input: canonicalNoSubsidyInput() })
    vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
      { id: 'synthetic-history-cancel', lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 1 },
    ])
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const pending = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockReturnValueOnce(pending.promise).mockRejectedValueOnce('cancel')
    try {
      expense.items[0]!.description = '关闭历史后仍要留在本页的输入'
      await nextTick()
      await openHistoryDialog(wrapper)
      await flushPromises()
      await visibleButton(wrapper, '查看明细').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      const history = wrapper.findAllComponents({ name: mobile ? 'ElDrawer' : 'ElDialog' })
        .find(overlay => overlay.props('title') === '报销记录')!
      expect(history.exists()).toBe(true)
      if (mobile) expect(history.props('direction')).toBe('btt')
      history.vm.$emit('update:modelValue', false)
      await flushPromises()
      pending.resolve(undefined as never)
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(expense.items[0]?.description).toBe('关闭历史后仍要留在本页的输入')
      expect(visibleButton(wrapper, '报销记录').attributes('disabled')).toBeUndefined()
      await openHistoryDialog(wrapper)
      await flushPromises()
      await visibleButton(wrapper, '查看明细').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(getOaReimbursementSubmissionForDraft).not.toHaveBeenCalled()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { pending.resolve(undefined as never); wrapper.unmount() }
  })

  it.each([false, true])('keeps the failed form when cancelling new from the header, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 }))
    vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    const originalId = drafts.currentDraft!.id
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(originalId)
    expect(visibleButton(wrapper, '保留内容重新处理').isVisible()).toBe(true)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(recoverReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('keeps new in the header and disables it while recovering, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 }))
    const restoring = deferred<ReimbursementDraft>()
    vi.mocked(recoverReimbursementDraft).mockReturnValueOnce(restoring.promise)
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    await visibleButton(wrapper, '保留内容重新处理').trigger('click')
    expect(visibleButton(wrapper, '保留内容重新处理').classes()).toContain('is-loading')
    expect(visibleButton(wrapper, '新开一笔').attributes()).toHaveProperty('disabled')
    expect(wrapper.get('[data-testid="submission-status"]').findAll('.el-alert__description button')).toHaveLength(1)
    expect(wrapper.get('.hero-links').element.contains(visibleButton(wrapper, '新开一笔').element)).toBe(true)
    expect(wrapper.get('.hero-links').findAll('button, a').at(-1)!.text()).toBe('新开一笔')
    server.draft = makeDraft({ id: 'restored-form', recoverySourceDraftId: 'draft-1' })
    restoring.resolve(server.draft)
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(server.draft.id)
    expect(wrapper.get('.hero-links').text()).toContain('新开一笔')
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => [false, true].map((admin) => ({ mobile, admin }))))(
    'keeps header actions in place while preparing and after opening a blank reimbursement, mobile=$mobile admin=$admin', async ({ mobile, admin }) => {
      server.draft.input = canonicalNoSubsidyInput()
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
      const { wrapper, drafts, expense } = await mountView((auth) => { auth.session!.isAdmin = admin }, false, mobile)
      try {
        const labels = admin ? ['系统设置', '报销记录', '新开一笔'] : ['报销记录', '新开一笔']
        const actions = () => wrapper.get('.hero-links').findAll('button, a').map((item) => item.text())
        const history = visibleButton(wrapper, '报销记录').element
        const newButton = visibleButton(wrapper, '新开一笔').element
        const pending = deferred<ReimbursementDraft>()
        vi.mocked(createReimbursementDraft).mockReturnValueOnce(pending.promise)
        await visibleButton(wrapper, '新开一笔').trigger('click')
        await flushPromises()
        expect(actions()).toEqual(labels)
        expect(visibleButton(wrapper, '报销记录').element).toBe(history)
        expect(visibleButton(wrapper, '新开一笔').element).toBe(newButton)
        expect(visibleButton(wrapper, '报销记录').attributes()).toHaveProperty('disabled')
        expect(visibleButton(wrapper, '新开一笔').attributes()).toHaveProperty('disabled')
        server.draft = makeDraft({ id: 'blank-current', input: structuredClone(vi.mocked(createReimbursementDraft).mock.calls[0]![0]) })
        server.files = []
        pending.resolve(server.draft)
        await flushPromises()
        expect(drafts.currentDraft?.id).toBe('blank-current')
        expect(actions()).toEqual(labels)
        expect(visibleButton(wrapper, '报销记录').element).toBe(history)
        expect(visibleButton(wrapper, '新开一笔').element).toBe(newButton)
        expect(visibleButton(wrapper, '报销记录').attributes('disabled')).toBeUndefined()
        expect(visibleButton(wrapper, '新开一笔').attributes()).toHaveProperty('disabled')
        await visibleButton(wrapper, '新开一笔').trigger('click')
        await flushPromises()
        expect(createReimbursementDraft).toHaveBeenCalledOnce()
        expect(ElMessageBox.confirm).toHaveBeenCalledOnce()
        expense.items = [{ id: 'manual-new', source: 'manual', category: 'local_transport',
          date: '2026-09-01', displayDate: '2026-09-01', description: '新录入交通费', amount: '44.89', receiptCount: 1 }]
        await nextTick()
        expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeUndefined()
        expect(actions()).toEqual(labels)
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('opens a blank form only after confirming new, mobile=%s', async (mobile) => {
    vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const original = drafts.currentDraft!.id
    expect(wrapper.get('.hero-links').element.contains(visibleButton(wrapper, '新开一笔').element)).toBe(true)
    expect(wrapper.get('.hero-links').findAll('button, a').at(-1)!.text()).toBe('新开一笔')
    expect(wrapper.find('.new-reimbursement-action').exists()).toBe(false)
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(original)
    expect(expense.items).toHaveLength(1)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(createReimbursementDraft).toHaveBeenCalledWith(expect.objectContaining({ items: [] }),
      expect.objectContaining({ replaceCurrent: { id: original, revision: 1 } }))
    expect(drafts.currentDraft?.id).toBe('draft-created')
    expect(expense.items).toHaveLength(0)
    expect(wrapper.text()).not.toContain('待处理报销')
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => ['lost-response', 'concurrent-replacement'].map((reason) => ({ mobile, reason }))))('resolves a server-committed replacement ($reason), mobile=$mobile', async ({ mobile, reason }) => {
    server.draft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [server.draft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      server.draft = makeDraft({ id: 'draft-created-before-disconnect', input: { ...canonicalNoSubsidyInput(), items: [] } })
      throw new Error(reason === 'lost-response' ? '模拟：新单已创建但响应丢失' : '模拟：另一页已新开，版本冲突')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    try {
      expect(drafts.currentDraft?.id).toBe('draft-created-before-disconnect')
      expect(drafts.mutationError).toBe('')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(createReimbursementDraft).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['user', 'session'].map((changed) => ({ mobile, changed }))))('discards old-session recovery errors after $changed changes, mobile=$mobile', async ({ mobile, changed }) => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 }))
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(recoverReimbursementDraft).mockReturnValueOnce(pending.promise)
    let authority!: ReturnType<typeof useAuthStore>
    const { wrapper, drafts } = await mountView((auth) => { authority = auth }, false, mobile)
    await visibleButton(wrapper, '保留内容重新处理').trigger('click')
    await vi.waitFor(() => expect(recoverReimbursementDraft).toHaveBeenCalledOnce())
    server.draft = makeDraft({ id: 'next-session-draft', input: canonicalNoSubsidyInput() })
    if (changed === 'user') authority.session!.user.userId = 'next-synthetic-user'
    else {
      const department = { id: '200', name: '另一个合成部门' }
      server.draft.department = department
      authority.session!.departments = [department]
      authority.session!.selectedDepartment = department
      authority.session!.csrfToken = 'synthetic-new-session'
    }
    await flushPromises()
    await vi.waitFor(() => expect(drafts.currentDraft?.id).toBe('next-session-draft'))
    pending.reject(new Error('仅属于旧会话的恢复失败'))
    await flushPromises()
    try {
      expect(wrapper.text()).not.toContain('仅属于旧会话的恢复失败')
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['workspace', 'detail'].flatMap((unavailable) => [false, true].map((sourceLocked) => ({ mobile, unavailable, sourceLocked })))))('can confirm an uncertain new result after $unavailable read fails, mobile=$mobile locked=$sourceLocked', async ({ mobile, unavailable, sourceLocked }) => {
    server.draft = makeDraft({ status: sourceLocked ? 'LOCKED' : 'DRAFT', input: canonicalNoSubsidyInput() })
    if (sourceLocked) vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 }))
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [server.draft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const previousId = drafts.currentDraft!.id
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      server.draft = makeDraft({ id: 'actual-new-form', input: { ...canonicalNoSubsidyInput(), items: [] } })
      server.files = []
      if (unavailable === 'workspace') vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('工作区暂不可读'))
      else vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('新单暂不可读'))
      throw new Error('模拟：创建完成后断线')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(previousId)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('核对当前报销')
    expect(visibleButton(wrapper, '新开一笔').attributes()).toHaveProperty('disabled')
    if (sourceLocked) expect(visibleButton(wrapper, '保留内容重新处理').attributes()).toHaveProperty('disabled')
    await visibleButton(wrapper, '核对当前报销').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('actual-new-form')
    expect(expense.items).toEqual([])
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(wrapper.find('[data-attention-target="workspace"]').exists()).toBe(false)
    expect(createReimbursementDraft).toHaveBeenCalledOnce()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('offers an inline retry when new is known to have failed, mobile=%s', async mobile => {
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [server.draft], total: 1 }))
    const create = vi.mocked(createReimbursementDraft)
    const createDraft = create.getMockImplementation()!
    const retryPending = deferred<void>()
    create.mockRejectedValueOnce(new Error('新报销暂时无法创建')).mockImplementationOnce(async (...args) => {
      await retryPending.promise
      return createDraft(...args)
    })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    const previousId = drafts.currentDraft!.id
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const error = vi.spyOn(shortNotice, 'error')
    try {
      await visibleButton(wrapper, '新开一笔').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(previousId)
      expect(wrapper.get('[data-attention-target="workspace"]').text()).toContain('新报销暂时无法创建')
      expect(error).not.toHaveBeenCalled()
      await visibleButton(wrapper, '重试新开').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(createReimbursementDraft).toHaveBeenCalledTimes(2)
      expect(drafts.currentDraft?.id).toBe(previousId)
      expect(visibleButton(wrapper, '重试新开').attributes('aria-busy')).toBe('true')
      expect(wrapper.getComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(wrapper.getComponent(TripSubsidyCardStub).props('readonly')).toBe(true)
      expect(wrapper.getComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('请等待当前操作完成')
      retryPending.resolve(undefined)
      await flushPromises()
      expect(drafts.currentDraft?.id).not.toBe(previousId)
      expect(wrapper.getComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(wrapper.find('[data-attention-target="workspace"]').exists()).toBe(false)
    } finally {
      retryPending.resolve(undefined)
      wrapper.unmount()
    }
  })

  it.each([false, true])('preserves local edits if new was not created and readback initially failed, mobile=%s', async (mobile) => {
    server.draft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [server.draft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const previousId = drafts.currentDraft!.id
    expense.items[0]!.description = '新开确实失败后仍须保留的输入'
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('暂时无法核对'))
      throw new Error('创建被拒绝，未生成新单')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    await visibleButton(wrapper, '核对当前报销').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(previousId)
    expect(expense.items[0]!.description).toBe('新开确实失败后仍须保留的输入')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(createReimbursementDraft).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => ['LOCKED', 'EXPIRED', 'recovering'].map((state) => ({ mobile, state }))))('keeps a concurrently changed same-id form readonly after confirmation, mobile=$mobile state=$state', async ({ mobile, state }) => {
    server.draft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [server.draft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('回查暂时中断'))
      throw new Error('新开请求未成功')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    server.draft = { ...server.draft, status: state === 'recovering' ? 'DRAFT' : state as 'LOCKED' | 'EXPIRED', revision: 5, recoveryPending: state === 'recovering', recoverySourceDraftId: state === 'recovering' ? 'failed-source' : undefined, lockedAt: state === 'LOCKED' ? '2026-09-04T00:02:00Z' : null }
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'VERIFYING', pollAfterMs: 0 }))
    await visibleButton(wrapper, '核对当前报销').trigger('click')
    await flushPromises()
    try {
      expect(drafts.currentDraft?.status).toBe(state === 'recovering' ? 'DRAFT' : state)
      expect(drafts.currentDraft?.revision).toBe(5)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['user', 'session', 'return-to-user'].map((change) => ({ mobile, change }))))('ignores an old confirmation continuation after a locked restore and $change switch, mobile=$mobile', async ({ mobile, change }) => {
    server.draft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [server.draft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    let authority!: ReturnType<typeof useAuthStore>
    const { wrapper, drafts } = await mountView((auth) => { authority = auth }, false, mobile)
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      server.draft = makeDraft({ id: 'locked-replacement', status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
      vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('回查暂时中断'))
      throw new Error('新单成功但响应丢失')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    const lockedRestore = deferred<ReimbursementSubmission>()
    vi.mocked(getOaReimbursementSubmissionForDraft).mockReturnValueOnce(lockedRestore.promise)
    void visibleButton(wrapper, '核对当前报销').trigger('click')
    await vi.waitFor(() => expect(getOaReimbursementSubmissionForDraft).toHaveBeenCalledWith('locked-replacement', expect.anything()))
    server.draft = makeDraft({ id: 'new-session-current', input: canonicalNoSubsidyInput() })
    if (change === 'session') {
      const department = { id: '200', name: '下一合成部门' }
      server.draft.department = department
      authority.session!.departments = [department]
      authority.session!.selectedDepartment = department
      authority.session!.csrfToken = 'synthetic-new-session'
    } else authority.session!.user.userId = 'next-confirmation-user'
    await flushPromises()
    await vi.waitFor(() => expect(drafts.currentDraft?.id).toBe('new-session-current'))
    if (change === 'return-to-user') {
      server.draft = makeDraft({ id: 'locked-replacement', status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ draftId: 'locked-replacement', status: 'FAILED_FINAL', pollAfterMs: 0 }))
      authority.session!.user.userId = 'synthetic-user'
      await flushPromises()
      await vi.waitFor(() => expect(drafts.currentDraft?.id).toBe('locked-replacement'))
    }
    vi.mocked(createReimbursementDraft).mockRejectedValueOnce(new Error('当前会话自己的新开错误'))
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('当前会话自己的新开错误')
    await openReviewStep(wrapper, mobile)
    lockedRestore.reject(new Error('旧会话的状态恢复失败'))
    await flushPromises()
    try {
      expect(wrapper.text()).toContain('当前会话自己的新开错误')
      if (mobile) expect(wrapper.findAll('.mobile-step-nav button')[3]!.attributes('aria-current')).toBe('step')
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['LOCKED', 'DRAFT'].map((status) => ({ mobile, status }))))('preserves unsaved input until explicit readback when same-id $status changes, mobile=$mobile', async ({ mobile, status }) => {
    server.draft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [server.draft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValueOnce('confirm' as never).mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '本页未保存的合成说明'
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('回查中断'))
      throw new Error('未新开')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    server.draft = { ...server.draft, status: status as 'DRAFT' | 'LOCKED', revision: 5,
      input: { ...server.draft.input, items: [{ ...server.draft.input.items[0]!, description: '服务器中的合成说明' }] } }
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'VERIFYING', pollAfterMs: 0 }))
    await visibleButton(wrapper, '核对当前报销').trigger('click')
    await flushPromises()
    expect(expense.items[0]!.description).toBe('本页未保存的合成说明')
    expect(drafts.currentDraft?.revision).toBe(1)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(wrapper.get('[data-attention-target="save"]').text()).toContain('本页修改已保留')
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    await visibleButton(wrapper, '核对最新报销内容').trigger('click')
    await flushPromises()
    expect(expense.items[0]!.description).toBe('本页未保存的合成说明')
    await visibleButton(wrapper, '核对最新报销内容').trigger('click')
    await flushPromises()
    expect(expense.items[0]!.description).toBe('服务器中的合成说明')
    expect(drafts.currentDraft?.revision).toBe(5)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(status === 'LOCKED')
    expect(createReimbursementDraft).toHaveBeenCalledOnce()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => ['add', 'remove', 'department', 'rename'].map(change => ({ mobile, change }))))(
    'keeps the entire original form when a failed replacement finds a concurrent $change, mobile=$mobile', async ({ mobile, change }) => {
      vi.useFakeTimers()
      const { request, readback } = savedExpenseReadbackFixture()
      server.draft.input = request
      const attachment = reimbursementFileFixture({ id: 'independent', role: 'ATTACHMENT_ONLY', sortOrder: 1 })
      if (change === 'remove') server.files.push(attachment)
      const originalFiles = structuredClone(server.files)
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
      const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
      try {
        expense.items[0]!.description = '须保留在原单的本页输入'
        vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
          server.draft = { ...server.draft, input: readback, revision: 2 }
          if (change === 'add') server.files.push(attachment)
          if (change === 'remove') server.files = [activeFile]
          if (change === 'department') server.draft.department = { id: '200', name: '另一部门' }
          if (change === 'rename') server.draft.department = { id: '100', name: '更名部门' }
          throw new Error('新开超时')
        })
        await visibleButton(wrapper, '新开一笔').trigger('click')
        await flushPromises()
        await vi.advanceTimersByTimeAsync(1300)
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
        expect(drafts.currentDraft?.revision).toBe(1)
        expect(drafts.currentDraft?.department).toEqual({ id: '100', name: '测试部门' })
        expect(drafts.files).toEqual(originalFiles)
        expect(expense.items[0]!.description).toBe('须保留在原单的本页输入')
        expect(wrapper.getComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
        await visibleButton(wrapper, '核对最新报销内容').trigger('click')
        await flushPromises()
        expect(drafts.currentDraft?.revision).toBe(2)
        expect(drafts.currentDraft?.department).toEqual(server.draft.department)
        expect(drafts.files).toEqual(server.files)
        expect(createReimbursementDraft).toHaveBeenCalledOnce()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('uses a newer compatible revision while retaining local input after confirmation, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { request, readback } = savedExpenseReadbackFixture()
    server.draft.input = request
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [server.draft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '继续保存本页输入'
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('回查中断'))
      throw new Error('未新开')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    server.draft = { ...server.draft, input: readback, revision: 5 }
    await visibleButton(wrapper, '核对当前报销').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.revision).toBe(5)
    expect(expense.items[0]!.description).toBe('继续保存本页输入')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledWith('draft-1', 5,
      expect.objectContaining({ items: [expect.objectContaining({ description: '继续保存本页输入' })] }), expect.anything())
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('resumes autosave after a slow rejected new request and compatible automatic readback, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [server.draft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '慢请求结束后继续保存'
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(createReimbursementDraft).mockReturnValueOnce(pending.promise)
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    await vi.advanceTimersByTimeAsync(650)
    server.draft = { ...server.draft, revision: 5 }
    pending.reject(new Error('新开未成功'))
    await flushPromises()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledWith('draft-1', 5, expect.objectContaining({
      items: [expect.objectContaining({ description: '慢请求结束后继续保存' })],
    }), expect.anything())
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => [false, true].map((committed) => ({ mobile, committed }))))('can recover a failed empty-workspace preparation (committed=$committed), mobile=$mobile', async ({ mobile, committed }) => {
    server.draft = makeDraft({ status: 'EXPIRED', input: canonicalNoSubsidyInput() })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const originalId = drafts.currentDraft!.id
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
    vi.mocked(createReimbursementDraft).mockRejectedValueOnce(new Error('旧单已清理')).mockImplementationOnce(async (input) => {
      if (committed) {
        server.draft = makeDraft({ id: 'prepared-before-disconnect', input })
        server.files = []
        vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [server.draft], total: 1 })
      }
      throw new Error('准备新单连接中断')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(originalId)
    expect(expense.items).toHaveLength(1)
    await visibleButton(wrapper, '核对当前报销').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(committed ? 'prepared-before-disconnect' : 'draft-created')
    expect(expense.items).toEqual([])
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(createReimbursementDraft).toHaveBeenCalledTimes(committed ? 2 : 3)
    for (const call of vi.mocked(createReimbursementDraft).mock.calls.slice(1)) {
      expect(call[1]).not.toHaveProperty('replaceCurrent')
      expect(call[1]).toEqual(expect.objectContaining({ reuseExisting: true }))
    }
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('reuses another page current created after an empty workspace read, mobile=%s', async (mobile) => {
    server.draft = makeDraft({ status: 'EXPIRED', input: canonicalNoSubsidyInput() })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
    vi.mocked(createReimbursementDraft).mockRejectedValueOnce(new Error('旧单已清理')).mockImplementationOnce(async () => {
      server.draft = makeDraft({ id: 'other-page-current', input: canonicalNoSubsidyInput() })
      server.draft.input.items[0]!.description = '另一页已保存的内容'
      return server.draft
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('other-page-current')
    expect(expense.items[0]!.description).toBe('另一页已保存的内容')
    expect(vi.mocked(createReimbursementDraft).mock.calls[1]![1]).toEqual(expect.objectContaining({ reuseExisting: true }))
    expect(vi.mocked(createReimbursementDraft).mock.calls[1]![1]).not.toHaveProperty('replaceCurrent')
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('keeps the current form on settings return despite an older pending task, mobile=%s', async (mobile) => {
    server.draft.input = canonicalNoSubsidyInput()
    const editing = server.draft
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [editing], total: 1 })
    const { wrapper, drafts, router } = await mountView(undefined, false, mobile)
    expect(drafts.currentDraft?.id).toBe(editing.id)
    await router.push(mobile ? '/m/settings' : '/admin/settings')
    await flushPromises()
    await router.push(mobile ? '/m' : '/')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(editing.id)
    expect(wrapper.text()).not.toContain('提交结果待核对')
    expect(wrapper.text()).toContain('报销记录')
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('freezes a replaced workspace without discarding local edits, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    await vi.advanceTimersByTimeAsync(650)
    const previous = server.draft
    server.draft = makeDraft({ id: 'current-in-other-tab', input: canonicalNoSubsidyInput() })
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('已新开另一笔报销，请返回当前报销'), {
      isAxiosError: true,
      response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_REPLACED', message: '已新开另一笔报销，请返回当前报销' } } },
    }))
    expense.items[0]!.description = '旧页尚未保存的说明'
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(previous.id)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(expense.items[0]?.description).toBe('旧页尚未保存的说明')
    expect(wrapper.findAll('button').some((button) => button.text() === '重试保存')).toBe(false)
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
    await visibleButton(wrapper, '打开当前报销').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    expect(drafts.currentDraft?.id).toBe(previous.id)
    expect(expense.items[0]?.description).toBe('旧页尚未保存的说明')
    confirm.mockResolvedValueOnce(undefined as never)
    await visibleButton(wrapper, '打开当前报销').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(server.draft.id)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('protects genuine edits after another tab has locked the draft, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts, router } = await mountView(undefined, false, mobile)
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('报销已锁定'), {
      isAxiosError: true, response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_LOCKED', message: '报销已锁定' } } },
    }))
    expense.items[0]!.description = '锁定前本页未保存的说明'
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(drafts.currentDraft?.status).toBe('LOCKED')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    await router.push(mobile ? '/m/settings' : '/admin/settings')
    expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
    expect(expense.items[0]?.description).toBe('锁定前本页未保存的说明')
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValueOnce(submissionResult({
      status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
    }))
    await visibleButton(wrapper, '重新查找提交记录').trigger('click')
    await flushPromises()
    expect(expense.items[0]?.description).toBe('锁定前本页未保存的说明')
    expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('本页未保存的修改仍保留')
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(expense.items[0]?.description).toBe('锁定前本页未保存的说明')
    confirm.mockRejectedValueOnce('cancel')
    await visibleButton(wrapper, '核对最新报销内容').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(expense.items[0]?.description).toBe('锁定前本页未保存的说明')
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => [false, true].flatMap(newCurrent =>
    (['travel', 'general'] as const).map(historyKind => ({ mobile, newCurrent, historyKind })))))(
    'restores the travel workspace and step after $historyKind history, mobile=$mobile newCurrent=$newCurrent',
    async ({ mobile, newCurrent, historyKind }) => {
      server.draft = makeDraft({ kind: 'travel', input: canonicalNoSubsidyInput() })
      const historical = makeDraft({ id: 'synthetic-history', kind: historyKind, status: 'LOCKED', revision: 8,
        input: { ...canonicalNoSubsidyInput(), items: [] }, relatedApprovals: [], relatedApprovalCount: 0 })
      vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [server.draft], total: 1 }))
      if (newCurrent) vi.mocked(listWorkspaceReimbursements).mockResolvedValueOnce({ items: [], total: 0 })
      vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
        { id: historical.id, kind: historyKind, lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 0 },
      ])
      vi.mocked(getReimbursementDraft).mockImplementation(async id => id === historical.id ? historical : server.draft)
      vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({
        draftId: id, revision: id === historical.id ? historical.revision : server.draft.revision,
        items: id === historical.id ? [] : server.files,
      }))
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
        draftId: historical.id, status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
      }))
      const { wrapper, drafts } = await mountView(auth => {
        auth.session!.departments.push({ id: '200', name: '第二部门' })
      }, false, mobile)
      try {
        const originalId = drafts.currentDraft!.id
        const originalItems = structuredClone(server.draft.input.items)
        const originalFiles = drafts.files.map(file => file.id)
        expect(createReimbursementDraft).toHaveBeenCalledTimes(newCurrent ? 1 : 0)
        if (mobile) await wrapper.findAll('.mobile-step-nav button')[2]!.trigger('click')
        await openHistoryDialog(wrapper); await flushPromises()
        await visibleButton(wrapper, '查看明细').trigger('click'); await flushPromises()
        expect(drafts.currentDraft?.id).toBe(historical.id)
        const reads = vi.mocked(listWorkspaceReimbursements).mock.calls.length
        await visibleButton(wrapper, '返回当前报销').trigger('click'); await flushPromises()
        expect(drafts.currentDraft?.id).toBe(originalId)
        expect(vi.mocked(listWorkspaceReimbursements).mock.calls.length).toBeGreaterThan(reads)
        expect(drafts.currentDraft?.input.items).toEqual(originalItems)
        expect(drafts.files.map(file => file.id)).toEqual(originalFiles)
        expect(reimbursementKindInput(wrapper, 'travel').element.checked).toBe(true)
        if (mobile) expect(wrapper.findAll('.mobile-step-nav button')[2]!.attributes('aria-current')).toBe('step')
        expect(createReimbursementDraft).toHaveBeenCalledTimes(newCurrent ? 1 : 0)
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => [false, true].flatMap(concurrentCurrent =>
    [false, true].flatMap(unselected => (['travel', 'general'] as const).map(historyKind =>
      ({ mobile, concurrentCurrent, historyKind, unselected }))))))(
    'checks the general workspace before returning to its first department gate, mobile=$mobile history=$historyKind concurrent=$concurrentCurrent unselected=$unselected',
    async ({ mobile, concurrentCurrent, historyKind, unselected }) => {
      let current: ReimbursementDraft | undefined
      const historical = makeDraft({ id: 'synthetic-history', kind: historyKind, status: 'LOCKED', revision: 8,
        input: { ...canonicalNoSubsidyInput(), items: [] }, relatedApprovals: [], relatedApprovalCount: 0 })
      vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({
        items: current ? [current] : [], total: current ? 1 : 0,
      }))
      vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
        { id: historical.id, kind: historyKind, lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 0 },
      ])
      vi.mocked(getReimbursementDraft).mockImplementation(async id => id === historical.id ? historical : current!)
      vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({
        draftId: id, revision: id === historical.id ? historical.revision : current!.revision, items: [],
      }))
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
        draftId: historical.id, status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
      }))
      vi.mocked(correctReimbursementDepartment).mockImplementation(async (_id, revision, departmentId) => {
        const selected = useAuthStore().session!.departments.find(item => item.id === departmentId)!
        const department = { id: selected.id, name: selected.name }
        current = { ...current!, revision: revision + 1, department }
        return { draft: structuredClone(current), selectedDepartment: department }
      })
      const { wrapper, drafts } = await mountView(auth => {
        auth.session!.departments.push({ id: '200', name: '第二部门' })
        if (unselected) { auth.session!.selectedDepartment = null; auth.status = 'department_required' }
        useReimbursementDraftStore().reimbursementKind = 'general'
      }, false, mobile)
      try {
        expect(drafts.currentDraft).toBeNull()
        expect(wrapper.find('[data-testid="reimbursement-department-gate"]').exists()).toBe(true)
        await openHistoryDialog(wrapper); await flushPromises()
        await visibleButton(wrapper, '查看明细').trigger('click'); await flushPromises()
        expect(drafts.currentDraft?.id).toBe(historical.id)
        if (concurrentCurrent) current = makeDraft({ id: 'synthetic-concurrent-general', kind: 'general',
          department: { id: '200', name: '第二部门' }, input: { ocrDispositionVersion: 1,
            companyValue: '北京', budgetCodeValue: 'DEMO-001', trip: null, items: [], dismissedOcrFileIds: [] } })
        const reads = vi.mocked(listWorkspaceReimbursements).mock.calls.length
        await visibleButton(wrapper, '返回当前报销').trigger('click'); await flushPromises()
        expect(vi.mocked(listWorkspaceReimbursements).mock.calls.length).toBeGreaterThan(reads)
        expect(drafts.currentDraft?.id).toBe(current?.id)
        expect(wrapper.find('[data-testid="reimbursement-department-gate"]').exists()).toBe(!concurrentCurrent)
        expect(reimbursementKindInput(wrapper, 'general').element.checked).toBe(true)
        if (concurrentCurrent) {
          expect(useAuthStore().session?.selectedDepartment?.id).toBe(unselected ? undefined : '100')
          await visibleButton(wrapper, '更换部门').trigger('click'); await flushPromises()
          const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
          expect(gate.getComponent({ name: 'ElSelect' }).props('modelValue')).toBe('200')
          await gate.findAll('button').find(button => button.text() === '取消')!.trigger('click'); await flushPromises()
          expect(drafts.currentDraft?.department.id).toBe('200')
          expect(correctReimbursementDepartment).not.toHaveBeenCalled()
          expect(useAuthStore().session?.selectedDepartment?.id).toBe(unselected ? undefined : '100')
          await visibleButton(wrapper, '更换部门').trigger('click'); await flushPromises()
          wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', '100')
          await nextTick(); await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
          expect(drafts.currentDraft?.id).toBe('synthetic-concurrent-general')
          expect(drafts.currentDraft?.department.id).toBe('100')
          expect(wrapper.find('[data-testid="reimbursement-department-gate"]').exists()).toBe(false)
          expect(correctReimbursementDepartment).toHaveBeenCalledTimes(1)
          expect(selectDepartmentForGeneralReimbursement).not.toHaveBeenCalled()
        }
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('confirms the saved delegated department after removing an approval, mobile=%s', async mobile => {
    const first = { id: '100', name: '原部门' }
    const second = { id: '200', name: '已保存的新部门' }
    const other = { ...linkedApproval, processInstanceId: 'synthetic-other-travel', originatorDepartmentId: second.id }
    server.draft = makeDraft({ department: first, input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovals: [{ ...linkedApproval, originatorDepartmentId: first.id }, other], relatedApprovalCount: 2 })
    vi.mocked(replaceReimbursementRelatedApprovals).mockImplementation(async (_id, revision) => {
      server.draft = { ...server.draft, revision: revision + 1, department: second, relatedApprovals: [other], relatedApprovalCount: 1 }
      return server.draft
    })
    vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, input) => {
      // The backend retains its verified accounting marker during an ordinary save.
      server.draft = { ...server.draft, revision: revision + 1,
        input: { ...structuredClone(input), accountingSourceVerified: true } }
      return server.draft
    })
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
    const { wrapper, drafts } = await mountView(auth => {
      auth.session = { ...sessions.delegated, departments: [first, second], selectedDepartment: first }
    }, false, mobile)
    try {
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [
        { ...selection, processInstanceId: other.processInstanceId },
      ])
      await flushPromises()
      expect(drafts.currentDraft?.department).toEqual(second)
      expect(useAuthStore().session?.selectedDepartment).toEqual(first)
      await openReviewStep(wrapper, mobile)
      expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeUndefined()
      await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining(`${sessions.delegated.user.name}（${second.name}）`),
        '提交报销申请', expect.anything())
      expect(confirm.mock.calls[0]![0]).not.toContain(first.name)
      expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('ignores a late workspace initialization after a session returns mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const staleWorkspace = deferred<{ items: ReimbursementDraft[]; total: number }>()
    const oldA = makeDraft({ id: 'old-a', workspaceRetired: true, input: canonicalNoSubsidyInput() })
    const currentA = makeDraft({ id: 'current-a', input: canonicalNoSubsidyInput() })
    const currentB = makeDraft({ id: 'current-b', department: { id: '200', name: '另一部门' }, input: canonicalNoSubsidyInput() })
    vi.mocked(listWorkspaceReimbursements).mockReturnValueOnce(staleWorkspace.promise)
      .mockResolvedValueOnce({ items: [currentB], total: 1 })
      .mockResolvedValueOnce({ items: [currentA], total: 1 })
    vi.mocked(getReimbursementDraft).mockImplementation(async (id) => id === oldA.id ? oldA : id === currentB.id ? currentB : currentA)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id) => ({ draftId: id, revision: 1, items: [] }))
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const auth = useAuthStore()
    try {
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      auth.session!.csrfToken = 'synthetic-session-b'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(currentB.id)
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      auth.session!.csrfToken = 'synthetic-csrf'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(currentA.id)
      expense.items[0]!.description = '返回原部门后，用户正在填写的新内容'
      await nextTick()
      staleWorkspace.resolve({ items: [oldA], total: 1 })
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(currentA.id)
      expect(expense.items[0]?.description).toBe('返回原部门后，用户正在填写的新内容')
    } finally { staleWorkspace.resolve({ items: [oldA], total: 1 }); wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['legacy', 'empty'].map(oldResult => ({ mobile, oldResult }))))(
    'ignores an old $oldResult workspace while waiting for its options, mobile=$mobile', async ({ mobile, oldResult }) => {
      server.draft.input = canonicalNoSubsidyInput()
      const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
      const pending = deferred<Awaited<ReturnType<typeof getOaReimbursementOptions>>>()
      const options = JSON.parse(JSON.stringify(drafts.reimbursementOptions!))
      try {
        const oldItems = oldResult === 'legacy' ? [makeDraft({ id: 'synthetic-old-a' }), makeDraft({ id: 'synthetic-old-b' })] : []
        vi.mocked(listWorkspaceReimbursements).mockResolvedValueOnce({ items: oldItems, total: oldItems.length })
        vi.mocked(getOaReimbursementOptions).mockReturnValueOnce(pending.promise)
        useAuthStore().session!.csrfToken = 'synthetic-session-b'
        await flushPromises()
        server.draft = makeDraft({ id: 'synthetic-current-after-options', input: canonicalNoSubsidyInput() })
        useAuthStore().session!.csrfToken = 'synthetic-csrf'
        await flushPromises()
        expect(drafts.currentDraft?.id).toBe(server.draft.id)
        expense.items[0]!.description = '新一轮恢复后的输入'
        await nextTick()
        pending.resolve(options)
        await flushPromises()
        expect(wrapper.find('[data-testid="legacy-drafts"]').exists()).toBe(false)
        expect(drafts.currentDraft?.id).toBe(server.draft.id)
        expect(expense.items[0]?.description).toBe('新一轮恢复后的输入')
        expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { pending.resolve(options); wrapper.unmount() }
    },
  )

  it.each([false, true])('ignores a late workspace detail after returning to the original session, mobile=%s', async mobile => {
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const pending = deferred<ReimbursementDraft>()
    const old = makeDraft({ id: 'synthetic-old-detail', input: canonicalNoSubsidyInput() })
    try {
      vi.mocked(getReimbursementDraft).mockReturnValueOnce(pending.promise)
      server.draft = old
      useAuthStore().session!.csrfToken = 'synthetic-session-b'
      await flushPromises()
      const current = makeDraft({ id: 'synthetic-returned-current', input: canonicalNoSubsidyInput() })
      server.draft = current
      useAuthStore().session!.csrfToken = 'synthetic-csrf'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(current.id)
      expense.items[0]!.description = '原会话恢复后继续编辑的说明'
      await nextTick()
      pending.resolve(old)
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(current.id)
      expect(expense.items[0]?.description).toBe('原会话恢复后继续编辑的说明')
      expect(drafts.files).toEqual(server.files)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { pending.resolve(old); wrapper.unmount() }
  })

  it.each([false, true])('does not create an employee workspace after the page unmounts, mobile=%s', async mobile => {
    server.draft.input = canonicalNoSubsidyInput()
    const pending = deferred<Awaited<ReturnType<typeof listWorkspaceReimbursements>>>()
    vi.mocked(listReimbursementEmployees).mockResolvedValue([coworker])
    vi.mocked(prepareReimbursementContext).mockResolvedValue(structuredClone(sessions.delegated))
    vi.mocked(listWorkspaceReimbursements).mockImplementation(request => request?.reimbursementContext
      ? pending.promise : Promise.resolve({ items: [server.draft], total: 1 }))
    const { wrapper } = await mountView(auth => { auth.session = sessions.personal }, false, mobile)
    try {
      await selectCoworker(wrapper)
      expect(getOaReimbursementOptions).toHaveBeenCalledWith(expect.objectContaining({ reimbursementContext: sessions.delegated.reimbursementContext }))
    } finally { wrapper.unmount() }
    pending.resolve({ items: [], total: 0 })
    await flushPromises()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(useAuthStore().session?.user.userId).toBe(sessions.personal.user.userId)
  })

  it.each([false, true])('does not arbitrarily adopt one of multiple legacy workspaces during recovery readback, mobile=%s', async mobile => {
    server.draft = makeDraft({ status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 }))
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      const target = makeDraft({ id: 'synthetic-recovery-target', recoverySourceDraftId: server.draft.id })
      vi.mocked(recoverReimbursementDraft).mockRejectedValueOnce(new Error('合成恢复响应丢失'))
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [target, makeDraft({ id: 'synthetic-legacy-second' })], total: 2 })
      const detailReads = vi.mocked(getReimbursementDraft).mock.calls.length
      await visibleButton(wrapper, '保留内容重新处理').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(wrapper.text()).toContain('合成恢复响应丢失')
      expect(getReimbursementDraft).toHaveBeenCalledTimes(detailReads)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('ignores a late autosave failure after a session roundtrip mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const save = deferred<ReimbursementDraft>()
    server.draft.input = canonicalNoSubsidyInput()
    const currentA = structuredClone(server.draft)
    const currentB = makeDraft({ id: 'b-draft', department: { id: '200', name: '另一部门' }, input: canonicalNoSubsidyInput() })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    const auth = useAuthStore()
    try {
      await vi.advanceTimersByTimeAsync(650)
      vi.mocked(updateReimbursementDraft).mockReturnValueOnce(save.promise)
      expense.items[0]!.description = '旧会话里的输入'
      await vi.advanceTimersByTimeAsync(650)
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [currentB], total: 1 })
      server.draft = currentB
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      auth.session!.csrfToken = 'synthetic-session-b'
      await flushPromises()
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [currentA], total: 1 })
      server.draft = currentA
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      auth.session!.csrfToken = 'synthetic-csrf'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(currentA.id)
      expect(expense.items[0]?.description).toBe(currentA.input.items[0]?.description)
      const newSave = deferred<ReimbursementDraft>()
      vi.mocked(updateReimbursementDraft).mockReturnValueOnce(newSave.promise)
      expense.items[0]!.description = '新会话正在保存的内容'
      await vi.advanceTimersByTimeAsync(650)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('保存中')
      save.reject(new Error('旧会话的保存响应失败'))
      await flushPromises()
      expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('保存中')
      newSave.resolve(makeDraft({ ...currentA, revision: 2, input: {
        ...currentA.input, items: [{ ...currentA.input.items[0]!, description: '新会话正在保存的内容' }],
      } }))
      await flushPromises()
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    } finally { save.reject(new Error('end')); wrapper.unmount() }
  })

  it.each([false, true])('never attaches an old queued approval to a replacement workspace mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const save = deferred<ReimbursementDraft>()
    server.draft.input = canonicalNoSubsidyInput()
    const currentA = makeDraft({ id: 'new-current-a', input: canonicalNoSubsidyInput() })
    const currentB = makeDraft({ id: 'b-draft', department: { id: '200', name: '另一部门' }, input: canonicalNoSubsidyInput() })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    const auth = useAuthStore()
    try {
      await vi.advanceTimersByTimeAsync(650)
      vi.mocked(updateReimbursementDraft).mockReturnValueOnce(save.promise)
      expense.items[0]!.description = '旧会话里的输入'
      await vi.advanceTimersByTimeAsync(650)
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [currentB], total: 1 })
      server.draft = currentB
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      auth.session!.csrfToken = 'synthetic-session-b'
      await flushPromises()
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [currentA], total: 1 })
      server.draft = currentA
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      auth.session!.csrfToken = 'synthetic-csrf'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(currentA.id)
      expect(drafts.currentDraft?.relatedApprovals).toEqual([])
      save.reject(new Error('旧会话的保存响应失败'))
      await flushPromises()
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
      expect(drafts.currentDraft?.relatedApprovals).toEqual([])
    } finally { save.reject(new Error('end')); wrapper.unmount() }
  })

  it.each([false, true])('rechecks the workspace instead of reusing cached detail after returning from settings, mobile=%s', async (mobile) => {
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts, router } = await mountView(undefined, false, mobile)
    try {
      const original = structuredClone(server.draft)
      await router.push(mobile ? '/m/settings' : '/admin/settings')
      await flushPromises()
      server.draft = { ...original, workspaceRetired: true }
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [original], total: 1 })
      await router.push(mobile ? '/m' : '/')
      await flushPromises()
      expect(wrapper.text()).toContain('报销内容加载失败')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      server.draft = makeDraft({ id: 'new-current-after-settings', input: canonicalNoSubsidyInput() })
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [server.draft], total: 1 })
      await visibleButton(wrapper, '重新加载').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(server.draft.id)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('does not restore a workspace retired during initialization, mobile=%s', async (mobile) => {
    const retired = makeDraft({ id: 'retired-during-read', workspaceRetired: true, input: canonicalNoSubsidyInput() })
    server.draft = retired
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [{ ...retired, workspaceRetired: false }], total: 1 })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      expect(drafts.currentDraft).toBeNull()
      expect(wrapper.text()).toContain('报销内容加载失败')
      server.draft = makeDraft({ id: 'live-after-retry', input: canonicalNoSubsidyInput() })
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [server.draft], total: 1 })
      await visibleButton(wrapper, '重新加载').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('live-after-retry')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['replaced', 'empty', 'network', 'empty-retired'].map((state) => ({ mobile, state }))))(
    'returns to the authoritative current reimbursement $state mobile=$mobile', async ({ mobile, state }) => {
      server.draft.input = canonicalNoSubsidyInput()
      const origin = server.draft
      const historical = makeDraft({ id: 'historical-success', status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
      const replacement = makeDraft({ id: 'actual-current-b', input: { ...canonicalNoSubsidyInput(), items: [] } })
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [origin], total: 1 })
      vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
        { id: historical.id, lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 1 },
      ])
      vi.mocked(getReimbursementDraft).mockImplementation(async (id) => {
        if (id === historical.id) return historical
        if (id === origin.id) {
          if (state === 'empty' && origin.workspaceRetired) throw Object.assign(new Error('已清理'), {
            response: { data: { error: { code: 'REIMBURSEMENT_DRAFT_NOT_FOUND' } } },
          })
          return origin
        }
        return server.draft
      })
      vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id) => ({
        draftId: id, revision: id === historical.id ? historical.revision : id === origin.id ? origin.revision : server.draft.revision,
        items: id === origin.id ? [activeFile] : [],
      }))
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
        draftId: historical.id, status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
      }))
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      await openHistoryDialog(wrapper)
      await flushPromises()
      await visibleButton(wrapper, '查看明细').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(historical.id)
      const workspaceReads = vi.mocked(listWorkspaceReimbursements).mock.calls.length
      origin.workspaceRetired = true
      if (state === 'replaced') {
        server.draft = replacement
        vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [replacement], total: 1 })
      } else if (state === 'empty' || state === 'empty-retired') {
        vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
        if (state === 'empty-retired') {
          vi.mocked(createReimbursementDraft).mockImplementationOnce(async (input) => {
            const prepared = makeDraft({ id: 'prepared-b', input })
            server.draft = { ...prepared, workspaceRetired: true }
            return prepared
          })
        }
      } else {
        vi.mocked(listWorkspaceReimbursements).mockRejectedValue(new Error('工作区网络读取失败'))
      }
      await visibleButton(wrapper, '返回当前报销').trigger('click')
      await flushPromises()
      const observed = {
        id: drafts.currentDraft?.id,
        workspaceReads: vi.mocked(listWorkspaceReimbursements).mock.calls.length - workspaceReads,
        creates: vi.mocked(createReimbursementDraft).mock.calls.length,
        error: wrapper.text().includes('工作区网络读取失败') || wrapper.text().includes('当前报销读取失败'),
      }
      if (state === 'empty-retired') {
        expect(drafts.currentDraft?.id).toBe(historical.id)
        expect(wrapper.text()).toContain('当前报销已变化')
        server.draft = replacement
        vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [replacement], total: 1 })
        await visibleButton(wrapper, '返回当前报销').trigger('click')
        await flushPromises()
        expect(drafts.currentDraft?.id).toBe(replacement.id)
        expect(createReimbursementDraft).toHaveBeenCalledOnce()
      }
      wrapper.unmount()
      expect(observed).toMatchObject(state === 'replaced'
        ? { id: replacement.id, workspaceReads: 1, creates: 0 }
        : state === 'empty' ? { id: 'draft-created', workspaceReads: 1, creates: 1 }
          : { id: historical.id, workspaceReads: 1, creates: state === 'empty-retired' ? 1 : 0 })
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    },
  )

  it.each([false, true].flatMap((mobile) => ['saving', 'resolving', 'late-choice'].map((stage) => ({ mobile, stage }))))(
    'cancels old approval department work after an identity switch ($stage), mobile=$mobile', async ({ mobile, stage }) => {
      vi.useFakeTimers()
      server.draft.input = canonicalNoSubsidyInput()
      const pendingSave = deferred<ReimbursementDraft>()
      const pendingDepartment = deferred<Awaited<ReturnType<typeof correctReimbursementDepartment>>>()
      const { wrapper, drafts, expense } = await mountView((auth) => {
        auth.session!.departments.push({ id: '200', name: '另一部门' })
      }, false, mobile)
      if (stage === 'saving') {
        vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pendingSave.promise)
        expense.items[0]!.description = '旧部门尚未保存的输入'
      } else vi.mocked(correctReimbursementDepartment).mockReturnValueOnce(pendingDepartment.promise)
      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      const oldInput = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)?.[2]
      expect(correctReimbursementDepartment).toHaveBeenCalledTimes(stage === 'saving' ? 0 : 1)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(visibleButton(wrapper, '新开一笔').attributes()).toHaveProperty('disabled')
      server.draft = makeDraft({ id: 'new-identity-current', input: canonicalNoSubsidyInput() })
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [server.draft], total: 1 })
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      const auth = useAuthStore()
      auth.session!.user.userId = 'replacement-user'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('new-identity-current')
      if (stage === 'saving') pendingSave.resolve(makeDraft({ revision: 2, input: oldInput! }))
      else if (stage === 'late-choice') pendingDepartment.reject(Object.assign(new Error('请选择办理部门'), {
        isAxiosError: true, response: { status: 422, data: { error: { code: 'REIMBURSEMENT_DEPARTMENT_CHOICE_REQUIRED' } } },
      }))
      else pendingDepartment.resolve({ draft: makeDraft({ department: { id: '200', name: '另一部门' } }), selectedDepartment: { id: '200', name: '另一部门' } })
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('new-identity-current')
      expect(auth.session?.selectedDepartment?.id).toBe('100')
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(wrapper.text()).not.toContain('登录或部门状态已变化')
      expect(wrapper.text()).not.toContain(selection.processInstanceId)
      wrapper.unmount()
    },
  )

  it.each([false, true])('accepts its own saved content after a lost autosave response, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      const { readback } = savedExpenseReadbackFixture()
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision) => {
        server.draft = { ...server.draft, revision: revision + 1, input: readback }
        throw new Error('Synthetic committed response lost')
      })
      expense.items[0]!.amount = '44.8'
      expense.items[0]!.description = '合成员工已保存的修改'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(drafts.currentDraft?.revision).toBe(2)
      expect(drafts.revisionConflict).toBe(false)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
      expect(expense.items[0]!.description).toBe('合成员工已保存的修改')
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('reconciles an unconfirmed earlier save before saving newer local edits, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision, input) => {
        server.draft = { ...server.draft, revision: revision + 1, input: structuredClone(input) }
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback unavailable'))
        throw new Error('Synthetic committed response lost')
      })
      expense.items[0]!.description = '第一次已保存但响应丢失'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(drafts.currentDraft?.revision).toBe(1)
      expense.items[0]!.description = '断连后继续填写的新内容'
      await nextTick()
      await visibleButton(wrapper, '重试保存').trigger('click')
      await flushPromises()
      expect(drafts.revisionConflict).toBe(false)
      expect(server.draft.input.items[0]!.description).toBe('断连后继续填写的新内容')
      expect(expense.items[0]!.description).toBe('断连后继续填写的新内容')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('protects a concurrent server edit after an unconfirmed save, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    server.draft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision, input) => {
        server.draft = { ...server.draft, revision: revision + 1, input: structuredClone(input) }
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback unavailable'))
        throw new Error('Synthetic committed response lost')
      })
      expense.items[0]!.description = '本页第一次保存'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      server.draft = structuredClone(server.draft)
      server.draft.revision += 1
      server.draft.input.items[0]!.description = '另一页面已保存的内容'
      expense.items[0]!.description = '本页断连后继续修改'
      await nextTick()
      await visibleButton(wrapper, '重试保存').trigger('click')
      await flushPromises()
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      expect(server.draft.input.items[0]!.description).toBe('另一页面已保存的内容')
      expect(drafts.revisionConflict).toBe(true)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('continues editing after explicitly adopting the latest input following an unconfirmed save, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision, input) => {
        server.draft = { ...server.draft, revision: revision + 1, input: structuredClone(input) }
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback unavailable'))
        throw new Error('Synthetic committed response lost')
      })
      expense.items[0]!.description = 'Synthetic first save'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      server.draft = structuredClone(server.draft)
      server.draft.revision += 1
      server.draft.input.items[0]!.description = 'Synthetic concurrent server change'
      expense.items[0]!.description = 'Synthetic unsaved local change'
      await nextTick()
      await visibleButton(wrapper, '重试保存').trigger('click')
      await flushPromises()
      expect(drafts.revisionConflict).toBe(true)
      vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
        .mockResolvedValueOnce('confirm' as never)
      await visibleButton(wrapper, '核对最新报销内容').trigger('click')
      await flushPromises()
      expect(drafts.revisionConflict).toBe(true)
      expect(expense.items[0]!.description).toBe('Synthetic unsaved local change')
      await visibleButton(wrapper, '核对最新报销内容').trigger('click')
      await flushPromises()
      expect(drafts.revisionConflict).toBe(false)
      expect(expense.items[0]!.description).toBe('Synthetic concurrent server change')
      expense.items[0]!.description = 'Synthetic new edit after accepted reload'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(drafts.revisionConflict).toBe(false)
      expect(updateReimbursementDraft).toHaveBeenCalledTimes(2)
      expect(server.draft.input.items[0]!.description).toBe('Synthetic new edit after accepted reload')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    } finally { wrapper.unmount() }
  })
})
