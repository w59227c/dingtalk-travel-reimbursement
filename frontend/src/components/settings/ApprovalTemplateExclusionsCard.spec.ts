import ElementPlus from 'element-plus'
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReportedApiError } from '@/api/errors'
import {
  getGeneralApprovalQueryPolicy, getGeneralApprovalQueryTemplates, updateGeneralApprovalQueryPolicy,
  type GeneralApprovalQueryPolicy,
} from '@/api/generalApprovalQueryPolicy'
import ApprovalTemplateExclusionsCard from './ApprovalTemplateExclusionsCard.vue'

vi.mock('@/api/generalApprovalQueryPolicy', () => ({
  getGeneralApprovalQueryPolicy: vi.fn(), getGeneralApprovalQueryTemplates: vi.fn(),
  updateGeneralApprovalQueryPolicy: vi.fn(),
}))
const templates = [
  { processCode: 'PROC-A', name: '合成采购申请' },
  { processCode: 'PROC-B', name: '同名模板' },
  { processCode: 'PROC-C', name: '同名模板' },
]
const empty: GeneralApprovalQueryPolicy = { excludedTemplates: [], revision: 'a'.repeat(64), valid: true }
const saved: GeneralApprovalQueryPolicy = { excludedTemplates: [templates[0]!], revision: 'b'.repeat(64), valid: true }
const mounted: Array<Pick<VueWrapper, 'unmount'>> = []
function checkbox(code: string) {
  const input = document.querySelector<HTMLInputElement>(`[data-template-code="${code}"] input[type="checkbox"]`)
  if (!input) throw new Error(`Missing checkbox ${code}`)
  return new DOMWrapper(input)
}
async function open(mobile: boolean) {
  const wrapper = mount(ApprovalTemplateExclusionsCard, {
    props: { mobile }, attachTo: document.body, global: { plugins: [ElementPlus] },
  })
  mounted.push(wrapper)
  await flushPromises()
  expect(getGeneralApprovalQueryTemplates).not.toHaveBeenCalled()
  await wrapper.get('[data-testid="choose-excluded-templates"]').trigger('click')
  await flushPromises()
  return wrapper
}
function dialogButton(testId: string) {
  const node = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
  if (!node) throw new Error(`Missing button ${testId}`)
  return new DOMWrapper(node)
}
async function refreshDirectory() {
  const refresh = [...document.querySelectorAll('.approval-exclusions-dialog button')]
    .find(button => button.textContent?.trim() === '刷新模板')!
  await new DOMWrapper(refresh).trigger('click')
  await flushPromises()
}
beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(getGeneralApprovalQueryPolicy).mockResolvedValue(empty)
  vi.mocked(getGeneralApprovalQueryTemplates).mockResolvedValue({ items: templates, complete: true })
  vi.mocked(updateGeneralApprovalQueryPolicy).mockResolvedValue(saved)
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
})
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  document.body.innerHTML = ''
})

describe.each([false, true])('approval template exclusions, mobile=%s', mobile => {
  it('opens all templates on demand, searches without merging same-name templates, and saves codes', async () => {
    const wrapper = await open(mobile)
    expect(getGeneralApprovalQueryTemplates).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), false)
    expect(wrapper.getComponent({ name: 'ElDialog' }).props('width'))
      .toBe(mobile ? 'min(520px, calc(100vw - 32px))' : 'min(680px, calc(100vw - 32px))')
    expect(document.querySelector('.approval-exclusions-dialog .settings-picker-toolbar button')?.textContent?.trim()).toBe('刷新模板')
    expect(wrapper.get('h2').text()).toBe('普通费用关联审批查询范围')
    expect(wrapper.get('.settings-card-intro').text()).toContain('不影响已关联的审批')
    expect(wrapper.get('[role="status"]').text()).toBe('当前未排除任何模板')
    expect(document.querySelectorAll('[data-template-code]')).toHaveLength(3)
    const search = document.querySelector<HTMLInputElement>('input[aria-label="搜索审批模板"]')!
    await new DOMWrapper(search).setValue('同名模板')
    expect(document.querySelectorAll('[data-template-code]')).toHaveLength(2)
    expect(checkbox('PROC-B').exists()).toBe(true)
    expect(checkbox('PROC-C').exists()).toBe(true)
    await new DOMWrapper(search).setValue('')
    await checkbox('PROC-A').setValue(true)
    expect(document.querySelector('.approval-exclusions-dialog .el-dialog__footer [role="status"]')?.textContent?.trim()).toBe('已选 1 项')
    await dialogButton('save-template-exclusions').trigger('click')
    await flushPromises()
    expect(updateGeneralApprovalQueryPolicy).toHaveBeenCalledWith(['PROC-A'], empty.revision, expect.any(AbortSignal))
    expect(wrapper.getComponent({ name: 'ElDialog' }).props('modelValue')).toBe(false)
    expect(wrapper.get('[role="status"]').text()).toBe('已排除 1 个模板')
    expect(wrapper.text()).toContain(templates[0]!.name)
  })

  it('cancels draft selections and resets them when reopened', async () => {
    const wrapper = await open(mobile)
    await checkbox('PROC-A').setValue(true)
    const cancel = [...document.querySelectorAll<HTMLButtonElement>('.approval-exclusions-dialog button')].find(button => button.textContent?.trim() === '取消')!
    await new DOMWrapper(cancel).trigger('click')
    expect(updateGeneralApprovalQueryPolicy).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('当前未排除任何模板')
    await wrapper.get('[data-testid="choose-excluded-templates"]').trigger('click')
    await flushPromises()
    expect(checkbox('PROC-A').element.checked).toBe(false)
  })

  it('shows the last complete directory on reopen and allows deselection during a pending refresh', async () => {
    vi.mocked(getGeneralApprovalQueryPolicy).mockResolvedValue(saved)
    let finish!: (value: { items: typeof templates; complete: boolean }) => void
    vi.mocked(getGeneralApprovalQueryTemplates)
      .mockResolvedValueOnce({ items: templates, complete: true })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const wrapper = await open(mobile)
    const cancel = Array.from(document.querySelectorAll<HTMLButtonElement>('.approval-exclusions-dialog button'))
      .find(button => button.textContent?.trim() === '取消')!
    await new DOMWrapper(cancel).trigger('click')
    await wrapper.get('[data-testid="choose-excluded-templates"]').trigger('click')
    await flushPromises()
    const list = document.querySelector('.template-options')!
    expect(list.getAttribute('aria-busy')).toBe('true')
    expect(checkbox('PROC-B').element.disabled).toBe(true)
    expect(list.querySelector('.el-loading-mask')).toBeNull()
    expect(checkbox('PROC-A').element.checked).toBe(true)
    await checkbox('PROC-A').setValue(false)
    expect(checkbox('PROC-A').element.checked).toBe(false)
    finish({ items: templates, complete: true })
    await flushPromises()
    expect(checkbox('PROC-A').element.checked).toBe(false)
    expect(checkbox('PROC-B').element.disabled).toBe(false)
  })

  it('retains missing templates and can restore exclusions despite a directory failure', async () => {
    vi.mocked(getGeneralApprovalQueryPolicy).mockResolvedValue(saved)
    vi.mocked(getGeneralApprovalQueryTemplates).mockRejectedValue(new Error('合成目录读取失败'))
    vi.mocked(updateGeneralApprovalQueryPolicy).mockResolvedValue({ ...empty, revision: 'c'.repeat(64) })
    const wrapper = await open(mobile)
    expect(document.querySelector('.approval-exclusions-dialog .el-alert--error')?.textContent).toContain('合成目录读取失败')
    expect(checkbox('PROC-A').element.checked).toBe(true)
    expect(checkbox('PROC-A').element.disabled).toBe(false)
    await dialogButton('restore-all-templates').trigger('click')
    await dialogButton('save-template-exclusions').trigger('click')
    await flushPromises()
    expect(updateGeneralApprovalQueryPolicy).toHaveBeenCalledWith([], saved.revision, expect.any(AbortSignal))
    expect(wrapper.text()).toContain('当前未排除任何模板')
  })

  it.each([false, true])('can remove exclusions with an incomplete directory, limit=%s', async (limitReached) => {
    vi.mocked(getGeneralApprovalQueryPolicy).mockResolvedValue(saved)
    vi.mocked(getGeneralApprovalQueryTemplates).mockResolvedValue({
      items: templates.slice(1), complete: false, limitReached, requestId: 'synthetic-directory-reference',
    })
    const wrapper = await open(mobile)
    expect(checkbox('PROC-B').element.disabled).toBe(true)
    expect(checkbox('PROC-A').element.disabled).toBe(false)
    await checkbox('PROC-A').setValue(false)
    expect(dialogButton('save-template-exclusions').attributes('disabled')).toBeUndefined()
    expect(wrapper.getComponent({ name: 'ElDialog' }).props('modelValue')).toBe(true)
    const dialog = document.querySelector('.approval-exclusions-dialog')!
    expect(dialog.querySelector('.el-alert--warning')?.textContent)
      .toContain(limitReached ? '达到读取上限' : '尚未读取完整')
    if (limitReached) expect(dialog.textContent).not.toContain('synthetic-directory-reference')
    else expect(dialog.textContent).toContain('请求编号 synthetic-directory-reference')
  })

  it('shows unavailable exclusions separately without losing their selection', async () => {
    vi.mocked(getGeneralApprovalQueryPolicy).mockResolvedValue(saved)
    vi.mocked(getGeneralApprovalQueryTemplates).mockResolvedValue({ items: templates.slice(1), complete: true })
    const wrapper = await open(mobile)
    expect(checkbox('PROC-A').element.checked).toBe(true)
    expect(wrapper.getComponent({ name: 'ElDialog' }).props('modelValue')).toBe(true)
    expect(document.querySelector('.approval-exclusions-dialog')!.textContent).toContain('当前目录未找到')
    expect(dialogButton('save-template-exclusions').attributes('disabled')).toBeDefined()
  })

  it('counts retained missing exclusions towards the limit and allows replacing one after filtering', async () => {
    const retained = Array.from({ length: 999 }, (_, index) => ({
      processCode: `SAVED-${index}`, name: `已排除模板${index}`,
    }))
    const retired = { processCode: 'PROC-OLD', name: '已下线模板' }
    vi.mocked(getGeneralApprovalQueryPolicy).mockResolvedValue({ ...saved, excludedTemplates: [...retained, retired] })
    vi.mocked(getGeneralApprovalQueryTemplates).mockResolvedValue({ items: [...retained, ...templates], complete: true })
    vi.mocked(updateGeneralApprovalQueryPolicy).mockResolvedValue({
      excludedTemplates: [...retained, templates[0]!], revision: 'c'.repeat(64), valid: true,
    })
    await open(mobile)
    const search = document.querySelector<HTMLInputElement>('input[aria-label="搜索审批模板"]')!
    await new DOMWrapper(search).setValue('PROC-')
    const list = document.querySelector('.template-options')!
    expect(document.getElementById(list.getAttribute('aria-describedby')!)?.textContent).toContain('1000 项')
    expect(checkbox('PROC-A').element.disabled).toBe(true)
    expect(checkbox('PROC-OLD').element.disabled).toBe(false)
    await checkbox('PROC-OLD').setValue(false)
    expect(list.hasAttribute('aria-describedby')).toBe(false)
    expect(checkbox('PROC-A').element.disabled).toBe(false)
    await checkbox('PROC-A').setValue(true)
    expect(checkbox('PROC-OLD').element.disabled).toBe(true)
    expect(checkbox('PROC-B').element.disabled).toBe(true)
    expect(checkbox('PROC-A').element.disabled).toBe(false)
    await dialogButton('save-template-exclusions').trigger('click')
    await flushPromises()
    expect(updateGeneralApprovalQueryPolicy).toHaveBeenCalledExactlyOnceWith(
      [...retained.map(item => item.processCode), 'PROC-A'], saved.revision, expect.any(AbortSignal),
    )
  })

  it('drops only missing unsaved picks after a complete refresh and keeps saved exclusions', async () => {
    vi.mocked(getGeneralApprovalQueryPolicy).mockResolvedValue(saved)
    vi.mocked(getGeneralApprovalQueryTemplates)
      .mockResolvedValueOnce({ items: templates, complete: true })
      .mockResolvedValueOnce({ items: [templates[2]!], complete: true })
    vi.mocked(updateGeneralApprovalQueryPolicy).mockResolvedValue({
      excludedTemplates: [templates[0]!, templates[2]!], revision: 'c'.repeat(64), valid: true,
    })
    await open(mobile)
    await checkbox('PROC-B').setValue(true)
    await checkbox('PROC-C').setValue(true)
    await refreshDirectory()
    expect(getGeneralApprovalQueryTemplates).toHaveBeenLastCalledWith(expect.any(AbortSignal), true)
    expect(document.querySelector('[data-template-code="PROC-B"]')).toBeNull()
    expect(checkbox('PROC-A').element.checked).toBe(true)
    expect(checkbox('PROC-C').element.checked).toBe(true)
    expect(document.querySelector('.approval-exclusions-dialog')!.textContent).toContain('已移除 1 个未保存的选择')
    await dialogButton('save-template-exclusions').trigger('click')
    await flushPromises()
    expect(updateGeneralApprovalQueryPolicy).toHaveBeenCalledWith(
      ['PROC-A', 'PROC-C'], saved.revision, expect.any(AbortSignal),
    )
  })

  it('keeps unsaved picks removable if a partial refresh does not return them', async () => {
    vi.mocked(getGeneralApprovalQueryPolicy).mockResolvedValue(saved)
    vi.mocked(getGeneralApprovalQueryTemplates)
      .mockResolvedValueOnce({ items: templates, complete: true })
      .mockResolvedValueOnce({ items: [templates[0]!], complete: false })
    await open(mobile)
    await checkbox('PROC-A').setValue(false)
    await checkbox('PROC-B').setValue(true)
    await refreshDirectory()
    expect(dialogButton('save-template-exclusions').attributes('disabled')).toBeDefined()
    expect(checkbox('PROC-B').element.checked).toBe(true)
    expect(checkbox('PROC-C').element.disabled).toBe(true)
    await checkbox('PROC-B').setValue(false)
    expect(checkbox('PROC-B').element.disabled).toBe(true)
    expect(dialogButton('save-template-exclusions').attributes('disabled')).toBeUndefined()
  })

  it('recovers a successful save whose response was lost by comparing real readback codes', async () => {
    vi.mocked(updateGeneralApprovalQueryPolicy).mockRejectedValueOnce(new Error('合成连接中断'))
    vi.mocked(getGeneralApprovalQueryPolicy).mockResolvedValueOnce(empty).mockResolvedValueOnce(saved)
    const wrapper = await open(mobile)
    await checkbox('PROC-A').setValue(true)
    await dialogButton('save-template-exclusions').trigger('click')
    await flushPromises()
    expect(updateGeneralApprovalQueryPolicy).toHaveBeenCalledTimes(1)
    expect(getGeneralApprovalQueryPolicy).toHaveBeenCalledTimes(2)
    expect(wrapper.getComponent({ name: 'ElDialog' }).props('modelValue')).toBe(false)
    expect(wrapper.text()).toContain('已排除 1 个模板')
  })

  it('keeps local selection after a failed save and does not overwrite different readback', async () => {
    vi.mocked(updateGeneralApprovalQueryPolicy).mockRejectedValueOnce(new Error('合成连接中断'))
    vi.mocked(getGeneralApprovalQueryPolicy).mockResolvedValueOnce(empty).mockResolvedValueOnce({ ...saved, excludedTemplates: [templates[1]!] })
    const wrapper = await open(mobile)
    await checkbox('PROC-A').setValue(true)
    await dialogButton('save-template-exclusions').trigger('click')
    await flushPromises()
    expect(checkbox('PROC-A').element.checked).toBe(true)
    expect(wrapper.getComponent({ name: 'ElDialog' }).props('modelValue')).toBe(true)
  })

  it('shows conflict reload failures in the picker and keeps the recovery action focused', async () => {
    vi.mocked(updateGeneralApprovalQueryPolicy).mockRejectedValueOnce(
      new ReportedApiError('SETTINGS_REVISION_CONFLICT', '设置版本已更新', 'fixture-conflict'),
    )
    const wrapper = await open(mobile)
    await checkbox('PROC-A').setValue(true)
    const save = dialogButton('save-template-exclusions')
    save.element.focus()
    await save.trigger('click')
    await flushPromises()

    const retry = dialogButton('reload-template-policy-conflict')
    expect(document.activeElement).toBe(retry.element)
    let rejectReload!: (error: Error) => void
    vi.mocked(getGeneralApprovalQueryPolicy).mockReturnValueOnce(new Promise((_, reject) => { rejectReload = reject }))
    await retry.trigger('click')
    expect(retry.attributes('aria-busy')).toBe('true')
    expect(document.activeElement).toBe(retry.element)
    expect(retry.element.closest('.template-save-error')?.textContent).toContain('fixture-conflict')
    expect(checkbox('PROC-A').element.disabled).toBe(true)
    expect(checkbox('PROC-B').element.disabled).toBe(true)
    expect(dialogButton('restore-all-templates').attributes('disabled')).toBeDefined()
    rejectReload(new ReportedApiError('SETTINGS_TIMEOUT', '合成重新加载超时', 'fixture-reload'))
    await flushPromises()
    expect(retry.element.closest('.template-save-error')?.textContent).toContain('fixture-reload')
    expect(document.activeElement).toBe(retry.element)
    expect(checkbox('PROC-A').element.checked).toBe(true)
    expect(checkbox('PROC-A').element.disabled).toBe(false)
    expect(dialogButton('restore-all-templates').attributes('disabled')).toBeUndefined()
    expect(wrapper.find('[data-testid="approval-exclusions-card"] [role="alert"]').exists()).toBe(false)

    vi.mocked(getGeneralApprovalQueryPolicy).mockResolvedValueOnce(empty)
    await retry.trigger('click')
    await flushPromises()
    expect(document.activeElement).toBe(document.querySelector('input[aria-label="搜索审批模板"]'))
    expect(checkbox('PROC-A').element.checked).toBe(false)
    expect(checkbox('PROC-B').element.disabled).toBe(false)
    await checkbox('PROC-B').setValue(true)
    expect(dialogButton('save-template-exclusions').attributes('disabled')).toBeUndefined()
  })

  it('can reset invalid persisted settings even if no directory can be read', async () => {
    vi.mocked(getGeneralApprovalQueryPolicy).mockResolvedValue({ ...empty, valid: false })
    vi.mocked(getGeneralApprovalQueryTemplates).mockRejectedValue(new Error('合成目录读取失败'))
    vi.mocked(updateGeneralApprovalQueryPolicy).mockResolvedValue(empty)
    const wrapper = await open(mobile)
    await dialogButton('restore-all-templates').trigger('click')
    await dialogButton('save-template-exclusions').trigger('click')
    await flushPromises()
    expect(updateGeneralApprovalQueryPolicy).toHaveBeenCalledWith([], empty.revision, expect.any(AbortSignal))
    expect(wrapper.text()).toContain('当前未排除任何模板')
  })

  it('cancels directory reads on close and ignores late results from a previous window', async () => {
    let resolve!: (value: { items: typeof templates; complete: boolean }) => void
    vi.mocked(getGeneralApprovalQueryTemplates).mockReturnValueOnce(new Promise(done => { resolve = done }))
    const wrapper = await open(mobile)
    const signal = vi.mocked(getGeneralApprovalQueryTemplates).mock.calls[0]![0]!
    const cancel = [...document.querySelectorAll<HTMLButtonElement>('.approval-exclusions-dialog button')].find(button => button.textContent?.trim() === '取消')!
    await new DOMWrapper(cancel).trigger('click')
    expect(signal.aborted).toBe(true)
    await wrapper.get('[data-testid="choose-excluded-templates"]').trigger('click')
    await flushPromises()
    resolve({ items: [{ processCode: 'PROC-OLD', name: '合成过时模板' }], complete: true })
    await flushPromises()
    expect(document.querySelector('[data-template-code="PROC-OLD"]')).toBeNull()
    expect(checkbox('PROC-A').exists()).toBe(true)
  })
})
