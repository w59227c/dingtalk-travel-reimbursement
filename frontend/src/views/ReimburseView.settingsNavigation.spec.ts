import {
  ExpenseItemsCardStub, ExpenseSummaryCardStub, TripSubsidyCardStub, TravelApprovalSelectorStub,
  server, sessions, setupReimburseViewTest, visibleButton,
} from './ReimburseView.test-support'
import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { setActivePinia } from 'pinia'
import { RouterView } from 'vue-router'
import { describe, expect, it, vi } from 'vitest'
import { pinia } from '@/pinia'
import router from '@/router'
import { getMe } from '@/api/auth'
import { updateReimbursementDraft, uploadReimbursementDraftFile } from '@/api/reimbursements'
import { useAuthStore } from '@/stores/auth'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { deferred } from '@/tests/deferred'
import { noSubsidyReceiptInputFixture } from '@/tests/fixtures/reimbursements'

vi.mock('@/views/SettingsAdminView.vue', () => { throw new Error('Synthetic missing settings chunk') })

async function mountAdminWorkspace(mobile: boolean, realMaterials = false) {
  vi.useFakeTimers()
  server.draft.input = noSubsidyReceiptInputFixture()
  setActivePinia(pinia)
  const auth = useAuthStore(pinia)
  auth.session = { ...sessions.personal, isAdmin: true }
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
      ExpenseItemsCard: realMaterials ? false : ExpenseItemsCardStub, ExpenseSummaryCard: ExpenseSummaryCardStub,
      TripSubsidyCard: TripSubsidyCardStub, TravelApprovalSelector: TravelApprovalSelectorStub,
    },
  } })
  await flushPromises()
  return { wrapper, expense, home }
}

describe('ReimburseView settings navigation', () => {
  setupReimburseViewTest()

  it.each([false, true])('blocks reload while a failed upload still needs attention, mobile=%s', async mobile => {
    const { wrapper, home } = await mountAdminWorkspace(mobile, true)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      const pending = deferred<Awaited<ReturnType<typeof getMe>>>()
      vi.mocked(getMe).mockClear().mockReturnValueOnce(pending.promise)
      await wrapper.get('a.hero-link').trigger('click')
      await flushPromises()
      expect(getMe).toHaveBeenCalledOnce()
      vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('上传失败'))
      const input = wrapper.get('[data-testid="durable-expense-input"]')
      const file = new File(['synthetic'], '设置等待期间的材料.pdf', { type: 'application/pdf' })
      Object.defineProperty(input.element, 'files', { value: [file] })
      await input.trigger('change')
      await flushPromises()
      pending.resolve({ ...sessions.personal, isAdmin: true })
      await flushPromises()
      expect(router.currentRoute.value.path).toBe(home)
      expect(wrapper.get('[data-testid="settings-entry-error"]').text()).toContain('尚未上传成功的文件')
      expect(visibleButton(wrapper, '刷新页面').attributes('disabled')).toBeDefined()
      expect(wrapper.get('[data-testid="batch-progress"]').text()).toContain(file.name)
      expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('offers manual reload only after pending input is saved on missing settings assets, mobile=%s', async mobile => {
    const { wrapper, expense, home } = await mountAdminWorkspace(mobile)
    try {
      const pending = deferred<Awaited<ReturnType<typeof getMe>>>()
      vi.mocked(getMe).mockClear().mockReturnValueOnce(pending.promise)
      await wrapper.get('a.hero-link').trigger('click')
      await flushPromises()
      expect(getMe).toHaveBeenCalledOnce()
      expense.items[0]!.description = '保留输入直到主动刷新'
      pending.resolve({ ...sessions.personal, isAdmin: true })
      await flushPromises()
      expect(router.currentRoute.value.path).toBe(home)
      const notice = wrapper.find('[data-testid="settings-entry-error"]')
      expect(notice.exists()).toBe(true)
      expect(notice.text()).toContain('系统设置页面加载失败')
      expect(notice.text()).not.toContain('chunk')
      expect(visibleButton(wrapper, '刷新页面').attributes('disabled')).toBeDefined()
      expect(expense.items[0]!.description).toBe('保留输入直到主动刷新')
      await vi.advanceTimersByTimeAsync(1000)
      await flushPromises()
      expect(server.draft.input.items[0]?.description).toBe('保留输入直到主动刷新')
      expect(visibleButton(wrapper, '刷新页面').attributes('disabled')).toBeUndefined()
      expect(router.currentRoute.value.path).toBe(home)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows retry with the request ID when verification fails, mobile=%s', async mobile => {
    const { wrapper, expense, home } = await mountAdminWorkspace(mobile)
    try {
      const pending = deferred<Awaited<ReturnType<typeof getMe>>>()
      vi.mocked(getMe).mockClear().mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('再次读取失败'))
      await wrapper.get('a.hero-link').trigger('click')
      await flushPromises()
      expect(getMe).toHaveBeenCalledOnce()
      expense.items[0]!.description = '权限读取期间新增'
      pending.reject(Object.assign(new Error('身份读取失败'), { isAxiosError: true,
        response: { status: 503, data: { requestId: 'synthetic-identity',
          error: { code: 'DINGTALK_CONNECTION_FAILED', message: '身份读取失败' } } } }))
      await flushPromises()
      expect(router.currentRoute.value.path).toBe(home)
      expect(expense.items[0]!.description).toBe('权限读取期间新增')
      expect(wrapper.getComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      const notice = () => wrapper.find('[data-testid="settings-entry-error"]')
      expect(notice().exists()).toBe(true)
      expect(notice().text()).toContain('synthetic-identity')
      await visibleButton(wrapper, '重试进入设置').trigger('click')
      await flushPromises()
      expect(getMe).toHaveBeenCalledTimes(2)
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      expect(server.draft.input.items[0]?.description).toBe('权限读取期间新增')
      expect(notice().text()).not.toContain('synthetic-identity')
    } finally { wrapper.unmount() }
  })
})
