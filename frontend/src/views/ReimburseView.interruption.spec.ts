import {
  ExpenseSummaryCardStub, activeFile, coworkerDepartment, linkedApproval, mountView, options, selection,
  server, sessions, setupReimburseViewTest, visibleButton,
} from './ReimburseView.test-support'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { ElMessageBox } from 'element-plus'
import { describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import {
  correctReimbursementDepartment, createReimbursementDraft, getOaReimbursementOptions, getReimbursementDraft,
  listOaTravelApprovals, listReimbursementDraftFiles, replaceReimbursementRelatedApprovals, updateReimbursementDraft,
  updateReimbursementDraftFile, uploadReimbursementDraftFile,
} from '@/api/reimbursements'
import { deferred } from '@/tests/deferred'
import { noSubsidyReceiptInputFixture, reimbursementFileFixture, savedExpenseReadbackFixture } from '@/tests/fixtures/reimbursements'
import type { ReimbursementDraft } from '@/types/reimbursements'

function denial() {
  return Object.assign(new Error('代报权限已失效'), { isAxiosError: true,
    response: { status: 403, data: { error: { code: 'REIMBURSEMENT_DELEGATION_FORBIDDEN' } } } })
}

async function upload(wrapper: VueWrapper, name: string) {
  const input = wrapper.get('[data-testid="durable-expense-input"]')
  const file = new File([name], name, { type: 'application/pdf' })
  Object.defineProperty(input.element, 'files', { configurable: true, value: [file] })
  await input.trigger('change')
  await flushPromises()
}

describe('ReimburseView interrupted operations', () => {
  setupReimburseViewTest()

  it.each([false, true].flatMap(mobile => ['retry', 'lost response', 'late readback', 'concurrent approval'].map(outcome => ({ mobile, outcome }))))(
    'queues the first cross-department approval after a failed save, $outcome mobile=$mobile', async ({ mobile, outcome }) => {
      vi.useFakeTimers()
      const { request, readback } = savedExpenseReadbackFixture()
      server.draft.input = noSubsidyReceiptInputFixture()
      vi.mocked(listOaTravelApprovals).mockResolvedValueOnce({
        templateConfigVersion: 12, queryWindow: selection.queryWindow,
        items: [{
          ...linkedApproval, originatorDepartmentId: coworkerDepartment.id, profileDisplayName: '境内出差',
          travelTypeOption: { value: 'business', label: '境内出差', key: null },
          companyOption: options.companyOptions[0]!, budgetCodeOption: options.budgetCodeOptions[0]!,
          unavailableReason: null, createdAt: '2026-08-30T00:00:00Z', finishedAt: '2026-08-31T00:00:00Z',
        }],
      })
      const { wrapper, expense } = await mountView(auth => {
        auth.session!.departments.push(coworkerDepartment)
      }, false, mobile, false, true)
      try {
        const pending = deferred<ReimbursementDraft>()
        vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pending.promise).mockImplementationOnce(async (_id, revision) => {
          server.draft = { ...server.draft, revision: revision + 1, input: readback }
          return server.draft
        })
        expense.items[0]!.description = request.items[0]!.description
        expense.items[0]!.amount = request.items[0]!.amount!
        await nextTick()
        await vi.advanceTimersByTimeAsync(610)
        await wrapper.get('[data-testid="travel-approval-section"] input[type=checkbox]').setValue(true)
        if (outcome === 'lost response') server.draft = { ...server.draft, revision: 2, input: readback }
        else vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('回读中断'))
        pending.reject(new Error('费用保存失败'))
        await flushPromises()
        if (outcome === 'lost response') {
          expect(updateReimbursementDraft).toHaveBeenCalledOnce()
          expect(correctReimbursementDepartment).toHaveBeenCalledOnce()
          expect(correctReimbursementDepartment).toHaveBeenCalledWith('draft-1', 2, undefined, selection)
          expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
          return
        }
        await vi.advanceTimersByTimeAsync(2100)
        expect(updateReimbursementDraft).toHaveBeenCalledOnce()
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
        expect(wrapper.getComponent({ name: 'TravelApprovalSelector' }).props('modelValue')).toEqual([selection])
        expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('费用保存失败')
        if (outcome === 'concurrent approval') {
          server.draft = { ...server.draft, revision: 2, relatedApprovals: [{ ...linkedApproval, processInstanceId: 'other' }] }
        } else if (outcome === 'late readback') {
          server.draft = { ...server.draft, revision: 2, input: readback }
        }
        await visibleButton(wrapper, '重试保存').trigger('click')
        await flushPromises()
        expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
        if (outcome === 'concurrent approval') {
          expect(correctReimbursementDepartment).not.toHaveBeenCalled()
          expect(wrapper.text()).toContain('核对最新报销内容')
        } else {
          expect(server.draft.input.items[0]?.description).toBe(request.items[0]!.description)
          expect(correctReimbursementDepartment).toHaveBeenCalledOnce()
          expect(correctReimbursementDepartment).toHaveBeenCalledWith('draft-1', server.draft.revision - 1, undefined, selection)
          expect(server.draft.relatedApprovals).toEqual([linkedApproval])
          expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
        }
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['write', 'readback'].map(stage => ({ mobile, stage }))))(
    'keeps the amount until the editor is closed after $stage denial, mobile=$mobile', async ({ mobile, stage }) => {
      vi.useFakeTimers()
      server.files = [activeFile, reimbursementFileFixture({
        id: 'proof', name: '合成付款材料.pdf', role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof',
      })]
      server.draft = { ...server.draft, department: coworkerDepartment, input: noSubsidyReceiptInputFixture() }
      const { wrapper } = await mountView(auth => { auth.session = sessions.delegated }, true, mobile)
      try {
        if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
        await wrapper.get('[data-testid="edit-reimbursement-material"]').trigger('click')
        await flushPromises()
        const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find(c => c.props('title') === '编辑')!
        const amount = 'input[aria-label="付款金额"]'
        await dialog.get(amount).setValue('40.50')
        vi.mocked(updateReimbursementDraftFile).mockRejectedValueOnce(stage === 'write' ? denial() : new Error('材料响应丢失'))
        if (stage === 'readback') vi.mocked(getReimbursementDraft).mockRejectedValueOnce(denial())
        await visibleButton(dialog, '保存').trigger('click')
        await flushPromises()
        expect(dialog.props('modelValue')).toBe(true)
        expect(dialog.get<HTMLInputElement>(amount).element.value).toBe('40.50')
        expect(dialog.text()).toContain('代报权限已失效')
        expect(visibleButton(dialog, '保存').attributes('disabled')).toBeDefined()
        const unload = new Event('beforeunload', { cancelable: true })
        window.dispatchEvent(unload)
        expect(unload.defaultPrevented).toBe(true)
        await visibleButton(dialog, '取消').trigger('click')
        await flushPromises()
        expect(wrapper.get('[data-testid="return-to-personal-reimbursement"]').attributes('disabled')).toBeUndefined()
        expect(updateReimbursementDraftFile).toHaveBeenCalledOnce()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['new draft', 'template recheck'].map(stage => ({ mobile, stage }))))(
    'keeps local upload failures on the original draft after $stage, mobile=$mobile', async ({ mobile, stage }) => {
      vi.useFakeTimers()
      server.draft.input = noSubsidyReceiptInputFixture()
      const { wrapper, drafts } = await mountView(undefined, true, mobile)
      try {
        if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
        vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('上传失败'))
        await upload(wrapper, '失败票据.pdf')
        const progress = () => wrapper.get('[data-testid="batch-progress"]').text()
        expect(progress()).toContain('重试上传')
        if (stage === 'new draft') {
          vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
          vi.mocked(createReimbursementDraft).mockRejectedValueOnce(new Error('新开未成功'))
          await visibleButton(wrapper, '新开一笔').trigger('click')
          await flushPromises()
          expect(createReimbursementDraft).toHaveBeenCalledOnce()
        } else {
          const options = deferred<Awaited<ReturnType<typeof getOaReimbursementOptions>>>()
          vi.mocked(getOaReimbursementOptions).mockReturnValueOnce(options.promise)
          window.dispatchEvent(new Event('focus'))
          await flushPromises()
          const pending = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
          vi.mocked(uploadReimbursementDraftFile).mockReturnValueOnce(pending.promise)
          await upload(wrapper, '中断票据.pdf')
          expect(drafts.processingFiles).toBe(true)
          options.reject(Object.assign(new Error('表单尚未确认'), { isAxiosError: true,
            response: { status: 409, data: { error: { code: 'OA_TEMPLATE_NOT_CONFIGURED' } } } }))
          await flushPromises()
          pending.reject(new Error('上传已取消'))
          await flushPromises()
          await visibleButton(wrapper, '重新检查表单').trigger('click')
          await flushPromises()
          expect(progress()).toContain('中断票据.pdf')
        }
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(progress()).toContain('失败票据.pdf')
        expect(progress()).toContain('重试上传')
        expect(wrapper.getComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('尚未上传成功')
        expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(stage === 'new draft' ? 1 : 2)
        const unload = new Event('beforeunload', { cancelable: true })
        window.dispatchEvent(unload)
        expect(unload.defaultPrevented).toBe(true)
        if (stage === 'new draft') {
          await visibleButton(wrapper, '新开一笔').trigger('click')
          await flushPromises()
          expect(drafts.currentDraft?.id).toBe('draft-created')
          expect(wrapper.find('[data-testid="batch-progress"]').exists()).toBe(false)
        }
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('ignores a late option denial for the previous draft, mobile=%s', async mobile => {
    vi.useFakeTimers()
    server.draft = { ...server.draft, department: coworkerDepartment, input: noSubsidyReceiptInputFixture() }
    const { wrapper, drafts } = await mountView(auth => { auth.session = sessions.delegated }, false, mobile)
    try {
      const pending = deferred<Awaited<ReturnType<typeof getOaReimbursementOptions>>>()
      vi.mocked(getOaReimbursementOptions).mockClear().mockReturnValueOnce(pending.promise)
      window.dispatchEvent(new Event('focus'))
      await flushPromises()
      expect(getOaReimbursementOptions).toHaveBeenCalledOnce()
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValueOnce('confirm' as never)
      await visibleButton(wrapper, '新开一笔').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('draft-created')
      pending.reject(denial())
      await flushPromises()
      expect(wrapper.getComponent({ name: 'ExpenseItemsCard' }).props('readonly')).toBe(false)
      expect(wrapper.text()).not.toContain('代报权限已失效')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps delegated access on timeout or unrelated approval denial, mobile=%s', async mobile => {
    vi.useFakeTimers()
    server.draft = { ...server.draft, department: coworkerDepartment, input: noSubsidyReceiptInputFixture() }
    const { wrapper } = await mountView(auth => { auth.session = sessions.delegated }, false, mobile, false, true)
    try {
      vi.mocked(listOaTravelApprovals).mockRejectedValueOnce(new Error('合成超时')).mockRejectedValueOnce(
        Object.assign(new Error('审批不可见'), { isAxiosError: true,
          response: { status: 403, data: { error: { code: 'APPROVAL_FORBIDDEN' } } } }))
      for (let i = 0; i < 2; i++) {
        await visibleButton(wrapper, '查询审批').trigger('click')
        await flushPromises()
        expect(wrapper.getComponent({ name: 'ExpenseItemsCard' }).props('readonly')).toBe(false)
        expect(wrapper.text()).not.toContain('代报权限已失效')
      }
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['approvals', 'materials', 'OCR', 'options'].map(source => ({ mobile, source }))))(
    'stops delegated edits and polling on $source read denial, mobile=$mobile', async ({ mobile, source }) => {
      vi.useFakeTimers()
      server.draft = { ...server.draft, department: coworkerDepartment, input: noSubsidyReceiptInputFixture() }
      if (source === 'OCR') server.files = [{ ...activeFile, ocrStatus: 'RUNNING' }]
      const { wrapper, expense, drafts } = await mountView(auth => { auth.session = sessions.delegated }, true, mobile, false, true)
      try {
        vi.mocked(listReimbursementDraftFiles).mockClear()
        if (source === 'materials') {
          if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
          drafts.pendingUploads = [{ id: 'pending', name: '合成材料.pdf', status: 'WRITING' }]
          await nextTick()
          vi.mocked(listReimbursementDraftFiles).mockRejectedValueOnce(denial())
          await visibleButton(wrapper, '刷新材料状态').trigger('click')
        } else if (source === 'approvals') {
          vi.mocked(listOaTravelApprovals).mockRejectedValueOnce(denial())
          await visibleButton(wrapper, '查询审批').trigger('click')
        } else if (source === 'options') {
          vi.mocked(getOaReimbursementOptions).mockRejectedValueOnce(denial())
          window.dispatchEvent(new Event('focus'))
        } else {
          vi.mocked(listReimbursementDraftFiles).mockRejectedValue(denial())
          await vi.advanceTimersByTimeAsync(8100)
          expect(listReimbursementDraftFiles).toHaveBeenCalledOnce()
        }
        await flushPromises()
        expect(wrapper.getComponent({ name: 'ExpenseItemsCard' }).props('readonly')).toBe(true)
        expect(wrapper.text()).toContain('代报权限已失效，请返回本人报销')
        expect(wrapper.get('[data-testid="return-to-personal-reimbursement"]').attributes('disabled')).toBeUndefined()
        expense.items[0]!.description = '撤权后延迟更新'
        await nextTick()
        await vi.advanceTimersByTimeAsync(1200)
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )
})
