import { shortNotice } from '@/utils/shortNotice'
import { createPinia } from 'pinia'
import ElementPlus, { ElMessageBox } from 'element-plus'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { recoverReimbursementSubmission } from '@/api/submissionRecovery'
import { useAuthStore } from '@/stores/auth'
import type { ReimbursementSubmission } from '@/types/reimbursements'
import SubmissionRecoveryCard from './SubmissionRecoveryCard.vue'

vi.mock('@/api/submissionRecovery', () => ({
  recoverReimbursementSubmission: vi.fn(),
}))

const verifying: ReimbursementSubmission = {
  submissionId: 'submission-1',
  draftId: 'draft-1',
  status: 'VERIFYING',
  statusVersion: 3,
  attemptCount: 1,
  processInstanceId: 'oa-1',
  businessId: null,
  approvalUrl: null,
  error: null,
  pollAfterMs: 1000,
  createdAt: '2026-09-14T00:00:00Z',
  updatedAt: '2026-09-14T00:00:01Z',
  submittedAt: null,
}

async function selectPath(wrapper: VueWrapper, path: 'attach' | 'cleanup'): Promise<void> {
  wrapper.get<HTMLDetailsElement>('details').element.open = true
  await wrapper.get<HTMLInputElement>(`input[type="radio"][value="${path}"]`).setValue(true)
}

const submissionInput = 'input[maxlength="36"]'
const instanceInput = 'input[placeholder="填写已找到的钉钉审批实例 ID"]'

describe('SubmissionRecoveryCard', () => {
  it.each([false, true])('keeps cleanup recovery usable after an unsupported attachment attempt, mobile=%s', async (mobile) => {
    vi.spyOn(shortNotice, 'success').mockImplementation(() => undefined as never)
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    vi.mocked(recoverReimbursementSubmission).mockRejectedValueOnce({
      isAxiosError: true,
      response: { data: { error: { code: 'OA_ADMIN_RECOVERY_NOT_ALLOWED',
        message: '附件已进入清理，不能绑定审批；请核实 OA 未创建后继续清理' } } },
    }).mockResolvedValueOnce({ ...verifying, status: 'ORPHAN_CLEANUP', processInstanceId: null })
    const wrapper = mount(SubmissionRecoveryCard, {
      props: { mobile }, global: { plugins: [createPinia(), ElementPlus] },
    })
    try {
      await wrapper.get(submissionInput).setValue('submission-1')
      await selectPath(wrapper, 'attach')
      await wrapper.get(instanceInput).setValue('synthetic-instance')
      await wrapper.get('[data-testid="verification-note"]').setValue('合成核对：已找到审批')
      await wrapper.findAll('button').find(button => button.text().includes('绑定审批'))!.trigger('click')
      await flushPromises()
      expect(wrapper.get('.submission-recovery-result').text()).toContain('附件已进入清理')
      expect(wrapper.findComponent({ name: 'ElForm' }).props('disabled')).toBe(false)
      await selectPath(wrapper, 'cleanup')
      expect(wrapper.find(instanceInput).exists()).toBe(false)
      expect(wrapper.get<HTMLTextAreaElement>('[data-testid="verification-note"]').element.value).toBe('')
      await wrapper.get('[data-testid="verification-note"]').setValue('合成核对：确认无审批')
      await wrapper.findAll('button').find(button => button.text().includes('确认未创建'))!.trigger('click')
      await flushPromises()
      expect(recoverReimbursementSubmission).toHaveBeenCalledTimes(2)
      expect(wrapper.find('.submission-recovery-result .el-alert--primary').exists()).toBe(true)
    } finally {
      wrapper.unmount()
    }
  })
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(recoverReimbursementSubmission).mockResolvedValue(verifying)
  })

  it.each([false, true])('requires and submits the administrator verification note when attaching an OA instance, mobile=%s', async (mobile) => {
    const error = vi.spyOn(shortNotice, 'error').mockImplementation(() => undefined as never)
    vi.spyOn(shortNotice, 'success').mockImplementation(() => undefined as never)
    const wrapper = mount(SubmissionRecoveryCard, { props: { mobile }, global: { plugins: [createPinia(), ElementPlus] } })
    expect(wrapper.get('details').attributes('open')).toBeUndefined()
    expect(wrapper.text()).not.toContain('管理员工具')
    expect(wrapper.find('[data-testid="verification-note"]').exists()).toBe(false)
    expect(wrapper.find(instanceInput).exists()).toBe(false)
    expect(wrapper.find('.settings-card-actions').exists()).toBe(false)
    await wrapper.get(submissionInput).setValue('submission-1')
    await selectPath(wrapper, 'attach')
    expect(wrapper.text()).toContain('核对说明')
    expect(wrapper.text()).toContain('随本次恢复操作保存')
    expect(wrapper.findAll('.settings-card-actions button').map(button => button.text())).toEqual(['绑定审批并继续核对'])
    const instance = wrapper.get(instanceInput)
    await instance.setValue('oa-1')

    await wrapper.findAll('button').find((button) => button.text().includes('绑定审批'))!.trigger('click')
    await vi.waitFor(() => expect(wrapper.get('[data-testid="verification-note"]').element.closest('.el-form-item')
      ?.querySelector('.el-form-item__error')?.textContent).toContain('请填写核对说明'))
    const note = wrapper.get('[data-testid="verification-note"]')
    expect(note.attributes('aria-invalid')).toBe('true')
    expect(wrapper.get(`[id="${note.attributes('aria-describedby')}"]`).text()).toContain('请填写核对说明')
    expect(recoverReimbursementSubmission).not.toHaveBeenCalled()

    await wrapper.get('[data-testid="verification-note"]').setValue('已按发起人、时间和全部表单字段核对')
    expect(instance.attributes('maxlength')).toBeUndefined()
    await instance.setValue('x'.repeat(129))
    await wrapper.findAll('button').find((button) => button.text().includes('绑定审批'))!.trigger('click')
    await vi.waitFor(() => expect(instance.element.closest('.el-form-item')?.querySelector('.el-form-item__error')?.textContent)
      .toContain('钉钉审批实例 ID 最多 128 字符'))
    expect(instance.attributes('aria-invalid')).toBe('true')
    expect(wrapper.get(`[id="${instance.attributes('aria-describedby')}"]`).text()).toContain('钉钉审批实例 ID 最多 128 字符')
    expect(error).not.toHaveBeenCalled()
    expect(recoverReimbursementSubmission).not.toHaveBeenCalled()

    await instance.setValue('oa-1')
    await wrapper.findAll('button').find((button) => button.text().includes('绑定审批'))!.trigger('click')
    await flushPromises()

    expect(recoverReimbursementSubmission).toHaveBeenCalledWith('submission-1', {
      action: 'ATTACH_INSTANCE',
      processInstanceId: 'oa-1',
      verificationNote: '已按发起人、时间和全部表单字段核对',
    })
    expect(wrapper.find('.submission-recovery-result .el-alert--success').exists()).toBe(false)
    await selectPath(wrapper, 'cleanup')
    expect(wrapper.find('.submission-recovery-result').exists()).toBe(false)
    expect(wrapper.get<HTMLTextAreaElement>('[data-testid="verification-note"]').element.value).toBe('')
    await selectPath(wrapper, 'attach')
    expect(wrapper.get<HTMLInputElement>(instanceInput).element.value).toBe('oa-1')
    await wrapper.get(submissionInput).setValue('submission-2')
    await selectPath(wrapper, 'attach')
    expect(wrapper.get<HTMLInputElement>(instanceInput).element.value).toBe('')
    expect(wrapper.get<HTMLTextAreaElement>('[data-testid="verification-note"]').element.value).toBe('')
    wrapper.unmount()
  })

  it.each([false, true])('keeps invalid notes for correction before either recovery action, mobile=%s', async mobile => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const wrapper = mount(SubmissionRecoveryCard, { props: { mobile }, global: { plugins: [createPinia(), ElementPlus] } })
    try {
      await wrapper.get(submissionInput).setValue('submission-1')
      for (const path of ['attach', 'cleanup'] as const) {
        await selectPath(wrapper, path)
        if (path === 'attach') await wrapper.get(instanceInput).setValue('oa-1')
        const note = wrapper.get<HTMLTextAreaElement>('[data-testid="verification-note"]')
        for (const [input, reason] of [['已核对\n审批', '换行'], ['已核对\0审批', '空字符']] as const) {
          await note.setValue(input)
          await wrapper.get('.settings-card-actions button').trigger('click')
          expect(note.element.value).toBe(input)
          expect(note.attributes('aria-invalid')).toBe('true')
          expect(wrapper.get(`[id="${note.attributes('aria-describedby')}"]`).text()).toContain(reason)
          expect(confirm).not.toHaveBeenCalled()
          expect(recoverReimbursementSubmission).not.toHaveBeenCalled()
        }
      }
      await selectPath(wrapper, 'attach')
      const note = wrapper.get<HTMLTextAreaElement>('[data-testid="verification-note"]')
      expect(note.element.value).toBe('已核对\0审批')
      await note.setValue(' \n已核对审批\n ')
      expect(note.attributes('aria-invalid')).toBeUndefined()
      await wrapper.get('.settings-card-actions button').trigger('click')
      expect(recoverReimbursementSubmission).toHaveBeenCalledExactlyOnceWith('submission-1', {
        action: 'ATTACH_INSTANCE', verificationNote: '已核对审批', processInstanceId: 'oa-1',
      })
    } finally {
      wrapper.unmount()
      confirm.mockRestore()
    }
  })

  it.each([false, true])('carries the same verification note into the not-created recovery decision, mobile=%s', async (mobile) => {
    vi.spyOn(shortNotice, 'success').mockImplementation(() => undefined as never)
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    vi.mocked(recoverReimbursementSubmission).mockResolvedValueOnce({
      submissionId: 'submission-1',
      draftId: 'draft-1',
      status: 'ORPHAN_CLEANUP',
      statusVersion: 3,
      attemptCount: 1,
      processInstanceId: null,
      businessId: null,
      approvalUrl: null,
      error: null,
      pollAfterMs: 1000,
      createdAt: '2026-09-14T00:00:00Z',
      updatedAt: '2026-09-14T00:00:01Z',
      submittedAt: null,
    })
    const wrapper = mount(SubmissionRecoveryCard, { props: { mobile }, global: { plugins: [createPinia(), ElementPlus] } })
    await wrapper.get(submissionInput).setValue('submission-1')
    await selectPath(wrapper, 'cleanup')
    expect(wrapper.find(instanceInput).exists()).toBe(false)
    expect(wrapper.findAll('.settings-card-actions button').map(button => button.text())).toEqual(['确认未创建并清理'])
    await wrapper.get('[data-testid="verification-note"]').setValue('已检查钉钉审批列表，确认未创建')

    await wrapper.findAll('button').find((button) => button.text().includes('确认未创建'))!.trigger('click')
    await flushPromises()

    expect(recoverReimbursementSubmission).toHaveBeenCalledWith('submission-1', {
      action: 'CONFIRM_NOT_CREATED',
      verificationNote: '已检查钉钉审批列表，确认未创建',
      confirmUncertainUploadsAbsent: false,
    })
    expect(wrapper.find('.submission-recovery-result .el-alert--success').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('blocks duplicate recovery and discards a response after identity changes, mobile=%s', async (mobile) => {
    const pinia = createPinia()
    const success = vi.spyOn(shortNotice, 'success').mockImplementation(() => undefined as never)
    let finish!: (value: ReimbursementSubmission) => void
    vi.mocked(recoverReimbursementSubmission).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const wrapper = mount(SubmissionRecoveryCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get(submissionInput).setValue('submission-1')
    await selectPath(wrapper, 'attach')
    await wrapper.get(instanceInput).setValue('oa-1')
    await wrapper.get('[data-testid="verification-note"]').setValue('合成核对依据')
    const button = wrapper.findAllComponents({ name: 'ElButton' })[0]!
    button.vm.$emit('click')
    button.vm.$emit('click')
    await flushPromises()
    expect(recoverReimbursementSubmission).toHaveBeenCalledTimes(1)
    expect(wrapper.findComponent({ name: 'ElForm' }).props('disabled')).toBe(true)
    useAuthStore(pinia).$patch({ session: { user: { userId: 'changed' }, isAdmin: true } })
    finish(verifying)
    await flushPromises()
    expect(success).not.toHaveBeenCalled()
    expect(wrapper.find('.submission-recovery-result').exists()).toBe(false)
    expect(wrapper.get<HTMLInputElement>(submissionInput).element.value).toBe('')
    expect(wrapper.find('.settings-card-actions').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('keeps the second remote-file confirmation and audit note, mobile=%s', async (mobile) => {
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    vi.spyOn(shortNotice, 'success').mockImplementation(() => undefined as never)
    vi.mocked(recoverReimbursementSubmission).mockRejectedValueOnce({
      isAxiosError: true, response: { data: { error: { code: 'OA_REMOTE_FILE_CONFIRMATION_REQUIRED' } } },
    }).mockResolvedValueOnce({ ...verifying, status: 'ORPHAN_CLEANUP' })
    const wrapper = mount(SubmissionRecoveryCard, { props: { mobile }, global: { plugins: [createPinia(), ElementPlus] } })
    await wrapper.get(submissionInput).setValue('submission-1')
    await selectPath(wrapper, 'cleanup')
    expect(wrapper.find(instanceInput).exists()).toBe(false)
    expect(wrapper.findAll('.settings-card-actions button').map(button => button.text())).toEqual(['确认未创建并清理'])
    await wrapper.get('[data-testid="verification-note"]').setValue('合成核对依据')
    await wrapper.findAll('button').find((button) => button.text().includes('确认未创建'))!.trigger('click')
    await flushPromises()
    expect(ElMessageBox.confirm).toHaveBeenCalledTimes(2)
    expect(recoverReimbursementSubmission).toHaveBeenNthCalledWith(2, 'submission-1', {
      action: 'CONFIRM_NOT_CREATED', verificationNote: '合成核对依据', confirmUncertainUploadsAbsent: true,
    })
    expect(wrapper.text()).toContain('正在清理未关联附件')
    expect(wrapper.find('.submission-recovery-result .el-alert--success').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('does not submit a cancelled confirmation, mobile=%s', async (mobile) => {
    vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
    const wrapper = mount(SubmissionRecoveryCard, { props: { mobile }, global: { plugins: [createPinia(), ElementPlus] } })
    await wrapper.get(submissionInput).setValue('submission-1')
    await selectPath(wrapper, 'cleanup')
    expect(wrapper.find(instanceInput).exists()).toBe(false)
    expect(wrapper.findAll('.settings-card-actions button').map(button => button.text())).toEqual(['确认未创建并清理'])
    await wrapper.get('[data-testid="verification-note"]').setValue('合成核对依据')
    await wrapper.findAll('button').find((button) => button.text().includes('确认未创建'))!.trigger('click')
    await flushPromises()
    expect(recoverReimbursementSubmission).not.toHaveBeenCalled()
    expect(wrapper.findComponent({ name: 'ElForm' }).props('disabled')).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('unlocks after an in-flight recovery input changes, mobile=%s', async (mobile) => {
    let finish!: (result: ReimbursementSubmission) => void
    vi.mocked(recoverReimbursementSubmission).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const wrapper = mount(SubmissionRecoveryCard, { props: { mobile }, global: { plugins: [createPinia(), ElementPlus] } })
    try {
      await wrapper.get(submissionInput).setValue('submission-1')
      await selectPath(wrapper, 'attach')
      await wrapper.get(instanceInput).setValue('oa-1')
      await wrapper.get('[data-testid="verification-note"]').setValue('合成核对说明')
      const action = wrapper.get('.settings-card-actions button')
      await action.trigger('click')
      const noteInput = wrapper.findAllComponents({ name: 'ElInput' }).at(-1)!
      noteInput.vm.$emit('update:modelValue', '禁用前排队的合成输入')
      expect(wrapper.findComponent({ name: 'ElForm' }).props('disabled')).toBe(true)
      finish(verifying)
      await flushPromises()
      expect(wrapper.findComponent({ name: 'ElForm' }).props('disabled')).toBe(false)
      expect(wrapper.get<HTMLTextAreaElement>('[data-testid="verification-note"]').element.value).toBe('禁用前排队的合成输入')
      expect(wrapper.find('.submission-recovery-result').exists()).toBe(false)
      expect(recoverReimbursementSubmission).toHaveBeenCalledOnce()
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('shows the returned failure and its original request number, mobile=%s', async (mobile) => {
    const success = vi.spyOn(shortNotice, 'success').mockImplementation(() => undefined as never)
    vi.mocked(recoverReimbursementSubmission).mockResolvedValueOnce({
      ...verifying, status: 'MANUAL_REVIEW', error: {
        code: 'DINGTALK_API_QUOTA_EXHAUSTED', message: '钉钉 API 调用额度不足', requestId: 'synthetic-quota-request',
      },
    })
    const wrapper = mount(SubmissionRecoveryCard, { props: { mobile }, global: { plugins: [createPinia(), ElementPlus] } })
    try {
      await wrapper.get(submissionInput).setValue('submission-1')
      await selectPath(wrapper, 'attach')
      await wrapper.get(instanceInput).setValue('oa-1')
      await wrapper.get('[data-testid="verification-note"]').setValue('合成核对说明')
      await wrapper.get('.settings-card-actions button').trigger('click')
      await flushPromises()
      const result = wrapper.get('.submission-recovery-result')
      expect(result.text()).toContain('仍需人工核对')
      expect(result.text()).toContain('钉钉 API 调用额度不足')
      expect(result.get('.request-reference').text()).toContain('synthetic-quota-request')
      expect(result.get('.request-reference button').attributes('aria-label')).toBe('复制请求编号')
      expect(success).not.toHaveBeenCalled()
      vi.mocked(recoverReimbursementSubmission).mockRejectedValueOnce({
        isAxiosError: true, response: { status: 503, data: {
          error: { code: 'REVIEW_SYNTHETIC', message: '本次恢复暂时无法完成' }, requestId: 'synthetic-current-recovery',
        } },
      })
      await wrapper.get('.settings-card-actions button').trigger('click')
      await flushPromises()
      const latest = wrapper.get('.submission-recovery-result')
      expect(latest.text()).toContain('本次恢复暂时无法完成')
      expect(latest.text()).not.toContain('synthetic-quota-request')
      expect(latest.get('.request-reference').text()).toContain('synthetic-current-recovery')
    } finally {
      wrapper.unmount()
      success.mockRestore()
    }
  })

})
