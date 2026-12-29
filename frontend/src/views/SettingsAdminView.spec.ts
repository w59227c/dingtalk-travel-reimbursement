import ElementPlus from 'element-plus'
import { ElMessageBox } from 'element-plus'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { listAttendanceCalendars } from '@/api/attendanceCalendars'
import { ReportedApiError } from '@/api/errors'
import { getReimbursementStatistics } from '@/api/reimbursementStatistics'
import { deferred } from '@/tests/deferred'
import { shanghaiToday } from '@/utils/approvalQueryDates'
import { getExpenseCategories } from '@/api/expenses'
import { getGeneralApprovalQueryPolicy } from '@/api/generalApprovalQueryPolicy'
import { confirmGeneralOaTemplate, getGeneralOaTemplate, getOaTemplateCatalog, inspectGeneralOaTemplate } from '@/api/oaTemplates'
import {
  createReceiptKeyword,
  deleteReceiptKeyword,
  listReceiptKeywords,
  updateReceiptKeyword,
} from '@/api/receiptKeywords'
import {
  getAdminDepartmentDirectory, getAdminExpenseSettings, getReimbursementDelegationSettings,
  lookupAdminDirectoryLabels, normalizeSubsidyRate, searchAdminEmployees, syncAdminDepartmentDirectory,
  updateExpenseSettings, updateReimbursementDelegationSettings,
  type AdminExpenseSettings,
} from '@/api/settings'
import SettingsAdminView from './SettingsAdminView.vue'
import ReceiptDiagnosticsCard from '@/components/settings/ReceiptDiagnosticsCard.vue'
import ReceiptKeywordSettingsCard from '@/components/settings/ReceiptKeywordSettingsCard.vue'
import { useAuthStore } from '@/stores/auth'

vi.mock('@/api/reimbursementStatistics', () => ({ getReimbursementStatistics: vi.fn() }))

function adminPinia() {
  const pinia = createPinia()
  useAuthStore(pinia).session = { user: { userId: 'synthetic-admin', name: '合成管理员' }, departments: [], selectedDepartment: null, csrfToken: 'synthetic-csrf', isAdmin: true }
  return pinia
}

function savedExpenseSettings(value: AdminExpenseSettings, revision: string): AdminExpenseSettings {
  return {
    revision,
    appTitle: value.appTitle.trim(),
    adminUserIds: [...value.adminUserIds].sort(),
    adminDepartmentIds: [...(value.adminDepartmentIds ?? [])].sort(),
    environmentAdminUserIds: [...value.environmentAdminUserIds].sort(),
    subsidyRates: Object.fromEntries(Object.entries(value.subsidyRates).reverse()
      .map(([key, rate]) => [key, normalizeSubsidyRate(rate)])) as AdminExpenseSettings['subsidyRates'],
    calculationMode: value.calculationMode,
  }
}

function activeDirectoryDialog(): DOMWrapper<Element> {
  const dialog = new DOMWrapper(document.body).findAll('.el-dialog').find(item => item.isVisible())
  if (!dialog) throw new Error('Expected an open directory dialog outside the settings form')
  return dialog
}

async function chooseEmployee(field: Pick<DOMWrapper<Element>, 'findAll'>): Promise<void> {
  await field.findAll('button').find(button => button.text() === '选择员工')!.trigger('click')
  const dialog = activeDirectoryDialog()
  expect(dialog.element.closest('.el-form-item__content')).toBeNull()
  await dialog.get('input[aria-label="员工姓名或 userId"]').setValue('合成员工')
  await dialog.findAll('button').find(button => button.text() === '搜索')!.trigger('click')
  await flushPromises()
  const results = dialog.findAll('.employee-picker-options label')
  expect(results).toHaveLength(2)
  expect(results[0]!.text()).toContain('合成采购部')
  expect(results[0]!.text()).toContain('synthetic-same-name')
  expect(results[1]!.text()).toContain('合成人事部、合成项目部')
  expect(results[1]!.text()).toContain('synthetic-user')
  const firstResult = results[0]!.get('input[type="checkbox"]')
  const alreadySelected = (firstResult.element as HTMLInputElement).checked
  await firstResult.setValue(true)
  await results[1]!.get('input[type="checkbox"]').setValue(true)
  expect(dialog.get('[aria-label="已选员工"]').findAll('.el-tag')).toHaveLength(2)
  const actions = dialog.get('.settings-picker-actions')
  expect(actions.get('.settings-picker-count').text()).toBe('已选 2 项')
  expect(actions.findAll('button').map(button => button.text())).toEqual(['取消', '确定'])
  if (!alreadySelected) {
    await dialog.get('[aria-label="已选员工"]').get('.el-tag__close').trigger('click')
    expect(dialog.get('[aria-label="已选员工"]').findAll('.el-tag')).toHaveLength(1)
  }
  await dialog.findAll('button').find(button => button.text() === '确定')!.trigger('click')
}

vi.mock('@/api/attendanceCalendars', () => ({ listAttendanceCalendars: vi.fn(), parseAttendanceNotice: vi.fn(), applyAttendanceNotice: vi.fn(), deleteAttendanceCalendar: vi.fn() }))
vi.mock('@/api/expenses', () => ({ getExpenseCategories: vi.fn() }))
vi.mock('@/api/generalApprovalQueryPolicy', () => ({
  getGeneralApprovalQueryPolicy: vi.fn(), getGeneralApprovalQueryTemplates: vi.fn(),
  updateGeneralApprovalQueryPolicy: vi.fn(),
}))
vi.mock('@/api/oaTemplates', () => ({
  confirmGeneralOaTemplate: vi.fn(),
  confirmOaTemplateCatalog: vi.fn(),
  getGeneralOaTemplate: vi.fn(),
  getOaTemplateCatalog: vi.fn(),
  inspectGeneralOaTemplate: vi.fn(),
  inspectOaTemplateCatalog: vi.fn(),
}))
vi.mock('@/api/receiptKeywords', () => ({
  createReceiptKeyword: vi.fn(),
  deleteReceiptKeyword: vi.fn(),
  listReceiptKeywords: vi.fn(),
  updateReceiptKeyword: vi.fn(),
}))
vi.mock('@/api/settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/settings')>()
  return {
    ...actual,
    getAdminExpenseSettings: vi.fn(),
    getReimbursementDelegationSettings: vi.fn(),
    getAdminDepartmentDirectory: vi.fn(),
    syncAdminDepartmentDirectory: vi.fn(),
    lookupAdminDirectoryLabels: vi.fn(),
    searchAdminEmployees: vi.fn(),
    updateExpenseSettings: vi.fn(),
    updateReimbursementDelegationSettings: vi.fn(),
  }
})

const departmentsSnapshot = {
  items: [
    { id: '201', name: '合成人事部', parentId: '1' },
    { id: '302', name: '合成行政组', parentId: '201' },
  ],
  version: 'synthetic-departments-v1', syncing: false, error: null, requestId: null,
}

beforeEach(() => {
  vi.mocked(getGeneralApprovalQueryPolicy).mockReset().mockResolvedValue({
    excludedTemplates: [], revision: 'a'.repeat(64), valid: true,
  })
  vi.mocked(getReimbursementDelegationSettings).mockReset().mockResolvedValue({
    employeeUserIds: [], departmentIds: [], revision: 'synthetic-delegation-v1',
  })
  vi.mocked(updateReimbursementDelegationSettings).mockReset().mockImplementation(async (value) => ({
    ...value, revision: 'synthetic-delegation-v2',
  }))
  vi.mocked(getAdminDepartmentDirectory).mockReset().mockResolvedValue(departmentsSnapshot)
  vi.mocked(syncAdminDepartmentDirectory).mockReset().mockResolvedValue(departmentsSnapshot)
  vi.mocked(searchAdminEmployees).mockReset().mockResolvedValue([
    { id: 'synthetic-same-name', name: '合成员工', departmentNames: ['合成采购部'] },
    { id: 'synthetic-user', name: '合成员工', departmentNames: ['合成人事部', '合成项目部'] },
  ])
  vi.mocked(lookupAdminDirectoryLabels).mockReset().mockImplementation(async (_kind, ids) =>
    ids.map(id => ({ id, name: `已授权 ${id}` })))
})

describe('SettingsAdminView receipt keywords', () => {
  it.each([false, true])('configures independent employee and department grants, mobile=%s', async (mobile) => {
    const pinia = adminPinia()
    const refresh = vi.spyOn(useAuthStore(pinia), 'refreshMe').mockResolvedValue(undefined)
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, global: { plugins: [pinia, ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      expect(wrapper.get('a[href="#reimbursement-delegation"]').text()).toBe('代报权限')
      const card = wrapper.get('#reimbursement-delegation')
      expect(card.get('h2').text()).toBe('代报权限')
      expect(card.findAll('.settings-card-label').map(label => label.text())).toEqual(['按员工授权', '按部门授权'])
      const departments = card.get('[aria-label="按部门授权"]')
      await departments.findAll('button').find(button => button.text() === '选择部门')!.trigger('click')
      await flushPromises()
      const dialog = activeDirectoryDialog()
      await dialog.get('input[type="checkbox"]').setValue(true)
      if (mobile) await dialog.get('button[aria-label="查看合成人事部的下级部门"]').trigger('click')
      else await dialog.findAll('.el-cascader-node').find(node => node.text().includes('合成人事部'))!.trigger('click')
      await flushPromises()
      const child = mobile ? dialog.get('input[type="checkbox"]')
        : dialog.get('.el-cascader-menu:nth-child(2) input[type="checkbox"]')
      expect((child.element as HTMLInputElement).checked).toBe(false)
      expect(dialog.find('button[aria-label="查看合成行政组的下级部门"]').exists()).toBe(false)
      expect(dialog.find('.el-cascader-menu:nth-child(2) .el-cascader-node__postfix').exists()).toBe(false)
      expect(getAdminDepartmentDirectory).toHaveBeenCalledOnce()
      expect(syncAdminDepartmentDirectory).not.toHaveBeenCalled()
      await child.setValue(true)
      await dialog.findAll('button').find(button => button.text() === '确定')!.trigger('click')
      const employees = card.get('[aria-label="按员工授权"]')
      await chooseEmployee(employees)
      expect(employees.get('.directory-employee-tag').text()).toMatch(/合成员工\s+synthetic-user/)
      await card.findAll('button').find(button => button.text() === '保存代报权限')!.trigger('click')
      await flushPromises()
      expect(updateReimbursementDelegationSettings).toHaveBeenCalledWith({
        employeeUserIds: ['synthetic-user'], departmentIds: ['201', '302'], revision: 'synthetic-delegation-v1',
      }, expect.any(AbortSignal))
      expect(card.get('[role="status"]').text()).toBe('代报权限已保存')
      expect(card.text()).toContain('合成行政组')
      expect(card.text()).toContain('合成员工')
      expect(refresh).toHaveBeenCalledOnce()
      await employees.get('.el-tag__close').trigger('click')
      expect(card.text()).not.toContain('代报权限已保存')
      expect(employees.find('.directory-employee-tag').exists()).toBe(false)
    } finally { wrapper.unmount(); refresh.mockRestore() }
  })

  it.each([false, true])('allows an explicit empty repair of invalid grants, mobile=%s', async mobile => {
    vi.mocked(getReimbursementDelegationSettings).mockResolvedValueOnce({
      employeeUserIds: [], departmentIds: [], revision: 'invalid-v1', valid: false,
    })
    const pinia = adminPinia()
    vi.spyOn(useAuthStore(pinia), 'refreshMe').mockResolvedValue(undefined)
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, global: { plugins: [pinia, ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      const card = wrapper.get('#reimbursement-delegation')
      expect(card.text()).toContain('代报权限配置损坏')
      expect(updateReimbursementDelegationSettings).not.toHaveBeenCalled()
      const save = card.findAll('button').find(button => button.text() === '保存代报权限')!
      await save.trigger('click')
      await flushPromises()
      expect(updateReimbursementDelegationSettings).toHaveBeenCalledWith({
        employeeUserIds: [], departmentIds: [], revision: 'invalid-v1',
      }, expect.any(AbortSignal))
      expect(card.text()).not.toContain('代报权限配置损坏')
      expect(save.attributes('disabled')).toBeDefined()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps delegation edits and blocks stale saves until reload succeeds, mobile=%s', async mobile => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    vi.mocked(updateReimbursementDelegationSettings).mockRejectedValueOnce({
      isAxiosError: true, response: { status: 409, data: {
        error: { code: 'SETTINGS_REVISION_CONFLICT', message: '代报授权已更新，请重新加载核对后再保存' },
      } },
    })
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      const card = wrapper.get('#reimbursement-delegation')
      const employees = card.get('[aria-label="按员工授权"]')
      const save = card.findAll('button').find(button => button.text() === '保存代报权限')!
      await chooseEmployee(employees)
      await save.trigger('click')
      await flushPromises()
      expect(card.text()).toContain('代报授权已更新')
      expect(save.attributes('disabled')).toBeDefined()
      vi.mocked(getReimbursementDelegationSettings).mockRejectedValueOnce(new Error('offline'))
      await card.get('[aria-label="重新加载代报权限"]').trigger('click')
      await flushPromises()
      expect(employees.text()).toContain('synthetic-user')
      expect(save.attributes('disabled')).toBeDefined()
      await card.get('[aria-label="重新加载代报权限"]').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(employees.text()).not.toContain('synthetic-user')
      await chooseEmployee(employees)
      expect(save.attributes('disabled')).toBeUndefined()
    } finally { wrapper.unmount(); confirm.mockRestore() }
  })

  it.each([false, true])('retains the selected employees when search fails and is retried, mobile=%s', async (mobile) => {
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      const field = wrapper.get('#reimbursement-delegation [aria-label="按员工授权"]')
      await field.findAll('button').find(button => button.text() === '选择员工')!.trigger('click')
      const dialog = activeDirectoryDialog()
      const search = dialog.findAll('button').find(button => button.text() === '搜索')!
      await dialog.get('input[aria-label="员工姓名或 userId"]').setValue('合成员工')
      await search.trigger('click')
      await flushPromises()
      const checkbox = dialog.get<HTMLInputElement>('.employee-picker-options input[type="checkbox"]')
      await checkbox.setValue(true)
      vi.mocked(searchAdminEmployees).mockRejectedValueOnce(new Error('合成搜索失败'))
      await search.trigger('click')
      await flushPromises()
      expect(dialog.text()).toContain('合成搜索失败')
      expect(dialog.text()).toContain('上次查询')
      expect(checkbox.element.checked).toBe(true)
      let finish!: (employees: Awaited<ReturnType<typeof searchAdminEmployees>>) => void
      vi.mocked(searchAdminEmployees).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      const retry = dialog.findAll('button').find(button => button.text() === '重试查询')!
      retry.element.focus()
      await retry.trigger('click')
      expect(document.activeElement).toBe(retry.element)
      expect(retry.attributes('aria-busy')).toBe('true')
      expect(dialog.text()).toContain('合成搜索失败')
      finish([{ id: 'synthetic-user', name: '合成员工' }])
      await flushPromises()
      expect(dialog.text()).not.toContain('合成搜索失败')
      expect(document.activeElement).toBe(dialog.get('input[aria-label="员工姓名或 userId"]').element)
      expect(checkbox.element.checked).toBe(true)
      expect(dialog.get('.settings-picker-count').text()).toBe('已选 1 项')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows copyable references for directory and delegation save errors, mobile=%s', async (mobile) => {
    function timeout(message: string, requestId: string) {
      return Object.assign(new Error(message), {
        isAxiosError: true, response: { status: 504, data: { requestId, error: { message } } },
      })
    }
    vi.mocked(getAdminDepartmentDirectory).mockResolvedValueOnce({
      ...departmentsSnapshot, error: '读取部门超时，请重试', requestId: 'synthetic-directory-timeout',
    })
    vi.mocked(updateReimbursementDelegationSettings).mockRejectedValueOnce(timeout('保存代报权限超时，请重试', 'synthetic-delegation-timeout'))
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      const card = wrapper.get('#reimbursement-delegation')
      const departments = card.get('[aria-label="按部门授权"]')
      await departments.findAll('button').find(button => button.text() === '选择部门')!.trigger('click')
      await flushPromises()
      const dialog = activeDirectoryDialog()
      const directoryError = dialog.get('[role="alert"]')
      expect(directoryError.get('.request-reference').text()).toContain('synthetic-directory-timeout')
      expect(directoryError.find('[aria-label="复制请求编号"]').exists()).toBe(true)
      expect(directoryError.text()).not.toContain('请重试')
      expect(dialog.text()).toContain('合成人事部')
      await dialog.findAll('button').find(button => button.text() === '同步部门')!.trigger('click')
      await flushPromises()
      expect(dialog.text()).toContain('合成人事部')
      await dialog.findAll('button').find(button => button.text() === '取消')!.trigger('click')

      await chooseEmployee(card.get('[aria-label="按员工授权"]'))
      await card.findAll('button').find(button => button.text() === '保存代报权限')!.trigger('click')
      await flushPromises()
      const saveError = card.get('[role="alert"]')
      expect(saveError.get('.request-reference').text()).toContain('synthetic-delegation-timeout')
      expect(saveError.find('[aria-label="复制请求编号"]').exists()).toBe(true)
      expect(card.get('.directory-employee-tag').text()).toContain('synthetic-user')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('initializes the shared directory and preserves selections during sync, mobile=%s', async (mobile) => {
    vi.mocked(getAdminDepartmentDirectory).mockResolvedValueOnce({
      ...departmentsSnapshot, items: null, version: null,
    })
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      expect(getAdminDepartmentDirectory).not.toHaveBeenCalled()
      const field = wrapper.get('#reimbursement-delegation [aria-label="按部门授权"]')
      await field.findAll('button').find(button => button.text() === '选择部门')!.trigger('click')
      await flushPromises()
      const dialog = activeDirectoryDialog()
      expect(syncAdminDepartmentDirectory).toHaveBeenCalledWith(true, expect.any(AbortSignal))
      await dialog.get('input[aria-label="搜索部门名称或路径"]').setValue('人事部 / 合成行政组')
      expect(dialog.findAll('.department-choices li')).toHaveLength(1)
      await dialog.get('input[type="checkbox"]').setValue(true)
      expect(dialog.find('.settings-picker-feedback').exists()).toBe(false)
      vi.mocked(syncAdminDepartmentDirectory).mockRejectedValueOnce(new Error('合成同步失败'))
      await dialog.findAll('button').find(button => button.text() === '同步部门')!.trigger('click')
      await flushPromises()
      const feedback = dialog.get('.settings-picker-feedback')
      expect(feedback.text()).toContain('合成同步失败')
      expect(dialog.get<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(true)
      const refreshed = {
        ...departmentsSnapshot, version: 'synthetic-departments-v2',
        items: departmentsSnapshot.items.map(item => item.id === '302' ? { ...item, name: '合成行政组新名' } : item),
      }
      vi.mocked(syncAdminDepartmentDirectory).mockResolvedValueOnce({ ...departmentsSnapshot, syncing: true })
      vi.mocked(getAdminDepartmentDirectory).mockResolvedValue(refreshed)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await dialog.findAll('button').find(button => button.text() === '同步部门')!.trigger('click')
      await flushPromises()
      expect(syncAdminDepartmentDirectory).toHaveBeenLastCalledWith(false, expect.any(AbortSignal))
      expect(dialog.get('button[aria-busy="true"]').text()).toBe('同步中')
      expect(feedback.text()).toContain('合成同步失败')
      expect(dialog.find('.department-picker-status').exists()).toBe(false)
      expect(dialog.get<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(true)
      await vi.advanceTimersByTimeAsync(1500)
      expect(dialog.find('.settings-picker-feedback').exists()).toBe(false)
      expect(dialog.get('[aria-label="已选部门"]').text()).toContain('合成行政组新名')
      await dialog.findAll('button').find(button => button.text() === '确定')!.trigger('click')
      expect(field.get('.el-tag').text()).toContain('合成行政组新名')
      vi.useRealTimers()

      const adminDepartments = wrapper.get('#admin-permissions [aria-label="按部门授权"]')
      await adminDepartments.findAll('button').find(button => button.text() === '选择部门')!.trigger('click')
      await flushPromises()
      const adminDialog = activeDirectoryDialog()
      await adminDialog.get('input[aria-label="搜索部门名称或路径"]').setValue('新名')
      expect(adminDialog.get('.department-choices li').text()).toContain('合成行政组新名')
      expect(adminDialog.get<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(false)
      expect(syncAdminDepartmentDirectory).toHaveBeenCalledTimes(3)
    } finally { vi.useRealTimers(); wrapper.unmount() }
  })

  it.each([false, true])('saves each settings card independently, mobile=%s', async (mobile) => {
    const settings: AdminExpenseSettings = {
      revision: 'synthetic-settings-v1', appTitle: '报销系统', adminUserIds: ['synthetic-same-name'],
      adminDepartmentIds: [], environmentAdminUserIds: ['bootstrap-admin'], calculationMode: 'half_day_12',
      subsidyRates: {
        business: '100.00', short_term_project: '100.00', long_term_project: '100.00', same_city_project: '100.00',
        short_term_internal: '100.00', long_term_internal: '100.00', short_term_overseas: '0.00', long_term_overseas: '0.00',
      },
    }
    vi.mocked(lookupAdminDirectoryLabels).mockImplementation(async (_kind, ids) =>
      ids.map(id => ({ id, name: id === 'synthetic-same-name' ? '合成员工' : `已授权 ${id}` })))
    vi.mocked(getAdminExpenseSettings).mockResolvedValue(settings)
    vi.mocked(updateExpenseSettings).mockImplementation(async value => savedExpenseSettings(
      value, `synthetic-settings-v${vi.mocked(updateExpenseSettings).mock.calls.length + 1}`,
    ))
    const pinia = adminPinia()
    const auth = useAuthStore(pinia)
    const refresh = vi.spyOn(auth, 'refreshMe').mockImplementation(async () => {
      auth.session = { ...auth.session! }
    })
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, global: { plugins: [pinia, ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      const cards = [
        ['app-display', '应用显示'],
        ['admin-permissions', '管理员权限'],
        ['subsidy-rates', '补助标准'],
      ] as const
      for (const [id, label] of cards) {
        const link = wrapper.get(`a[href="#${id}"]`)
        expect(link.text()).toBe(label)
        await link.trigger('click')
        expect(link.attributes('aria-current')).toBe('location')
        expect(wrapper.get(`#${id} h2`).text()).toBe(label)
      }
      const title = wrapper.get<HTMLInputElement>('#app-display input')
      const rate = wrapper.get<HTMLInputElement>('#subsidy-rates [aria-label="境内商务出差每日补助标准"]')
      await title.setValue('')
      await rate.setValue('10000.01')
      const adminCard = wrapper.get('#admin-permissions')
      const employees = adminCard.get('[aria-label="按员工授权"]')
      expect(employees.get('.directory-employee-tag').text()).toMatch(/合成员工\s+synthetic-same-name/)
      expect(wrapper.get('[aria-label="配置文件管理员"]').find('button').exists()).toBe(false)
      const field = adminCard.get('[aria-label="按部门授权"]')
      await field.findAll('button').find(button => button.text() === '选择部门')!.trigger('click')
      await flushPromises()
      const dialog = activeDirectoryDialog()
      await dialog.get('input[type="checkbox"]').setValue(true)
      await dialog.findAll('button').find(button => button.text() === '确定')!.trigger('click')
      await chooseEmployee(employees)
      const tags = employees.findAll('.directory-employee-tag')
      expect(tags.map(tag => tag.get('.directory-employee-id').text())).toEqual([
        'synthetic-same-name', 'synthetic-user',
      ])
      await adminCard.findAll('button').find(button => button.text() === '保存管理员权限')!.trigger('click')
      await flushPromises()
      const expectedAdmins = {
        adminUserIds: ['synthetic-same-name', 'synthetic-user'], adminDepartmentIds: ['201'],
      }
      expect(updateExpenseSettings).toHaveBeenNthCalledWith(1, expect.objectContaining({
        adminUserIds: ['synthetic-same-name', 'synthetic-user'], adminDepartmentIds: ['201'], revision: settings.revision,
        appTitle: settings.appTitle, subsidyRates: settings.subsidyRates,
      }))
      expect(title.element.value).toBe('')
      expect(rate.element.value).toBe('10000.01')

      await title.setValue(' 合成报销系统 ')
      let finishTitle!: () => void
      vi.mocked(updateExpenseSettings).mockImplementationOnce(value => new Promise(resolve => {
        finishTitle = () => resolve(savedExpenseSettings(value, 'synthetic-settings-v3'))
      }))
      await wrapper.get('#app-display').get('button').trigger('click')
      // An auth refresh after the title save must preserve tentative directory selections.
      await field.findAll('button').find(button => button.text() === '选择部门')!.trigger('click')
      await flushPromises()
      const pendingDirectory = activeDirectoryDialog()
      await pendingDirectory.get('input[type="checkbox"]').setValue(false)
      finishTitle()
      await flushPromises()
      expect(pendingDirectory.isVisible()).toBe(true)
      expect(pendingDirectory.get<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(false)
      await pendingDirectory.findAll('button').find(button => button.text() === '确定')!.trigger('click')
      expect(updateExpenseSettings).toHaveBeenNthCalledWith(2, expect.objectContaining({
        ...expectedAdmins, revision: 'synthetic-settings-v2', appTitle: '合成报销系统', subsidyRates: settings.subsidyRates,
      }))
      expect(rate.element.value).toBe('10000.01')
      const saveRates = wrapper.get('#subsidy-rates').get('button')
      await saveRates.trigger('click')
      expect(updateExpenseSettings).toHaveBeenCalledTimes(2)
      expect(rate.attributes('maxlength')).toBeUndefined()
      await rate.setValue('10000.009')
      await saveRates.trigger('click')
      expect(rate.element.value).toBe('10000.009')
      expect(rate.attributes('aria-invalid')).toBe('true')
      expect(updateExpenseSettings).toHaveBeenCalledTimes(2)
      await rate.setValue('  125.50 ')
      await saveRates.trigger('click')
      await flushPromises()
      expect(updateExpenseSettings).toHaveBeenNthCalledWith(3, expect.objectContaining({
        ...expectedAdmins, revision: 'synthetic-settings-v3', appTitle: '合成报销系统',
        subsidyRates: { ...settings.subsidyRates, business: '125.50' },
      }))
      await adminCard.findAll('button').find(button => button.text() === '保存管理员权限')!.trigger('click')
      await flushPromises()
      expect(updateExpenseSettings).toHaveBeenNthCalledWith(4, expect.objectContaining({
        ...expectedAdmins, adminDepartmentIds: [], revision: 'synthetic-settings-v4',
        subsidyRates: { ...settings.subsidyRates, business: '125.50' },
      }))
      expect(field.text()).toContain('未配置')
      expect(getAdminExpenseSettings).toHaveBeenCalledOnce()
      expect(refresh).toHaveBeenCalledTimes(4)
    } finally { wrapper.unmount(); refresh.mockRestore() }
  })

  it.each([false, true])('locks the keyword editor and preserves queued edits during save, mobile=%s', async (mobile) => {
    vi.mocked(listReceiptKeywords).mockResolvedValue([])
    vi.mocked(updateReceiptKeyword).mockResolvedValue({ id: 1, revision: 'new', keyword: '合成较新关键词', categoryId: 'office', categoryName: '办公费' })
    let finish!: (value: never) => void
    vi.mocked(createReceiptKeyword).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const wrapper = mount(SettingsAdminView, { props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } } })
    try {
      await flushPromises()
      const card = wrapper.getComponent(ReceiptKeywordSettingsCard)
      const add = card.get('[aria-label="办公费分类关键词"]').findAll('button').find(b => b.text().trim() === '添加')!
      await add.trigger('click')
      await card.get('.el-dialog input').setValue('合成原关键词')
      await card.findAll('button').find(b => b.text().trim() === '保存')!.trigger('click')
      await flushPromises()
      expect(card.get<HTMLInputElement>('.el-dialog input').element.disabled).toBe(true)
      expect(card.findAll('button').find(b => b.text().trim() === '取消')!.element.disabled).toBe(true)
      expect(add.element.disabled).toBe(true)
      const dialog = card.getComponent({ name: 'ElDialog' })
      expect(dialog.props('closeOnClickModal')).toBe(false)
      expect(dialog.props('closeOnPressEscape')).toBe(false)
      // A model event queued just before disabling must survive the response.
      card.getComponent({ name: 'ElInput' }).vm.$emit('update:modelValue', '合成较新关键词')
      await flushPromises()
      finish({ id: 1, revision: 'first', keyword: '合成原关键词', categoryId: 'office', categoryName: '办公费' } as never)
      await flushPromises()
      expect(card.get('.el-dialog').isVisible()).toBe(true)
      expect(card.get<HTMLInputElement>('.el-dialog input').element.value).toBe('合成较新关键词')
      expect(card.get<HTMLInputElement>('.el-dialog input').element.disabled).toBe(false)
      expect(createReceiptKeyword).toHaveBeenCalledOnce()
      await card.findAll('button').find(b => b.text().trim() === '保存')!.trigger('click')
      await flushPromises()
      expect(createReceiptKeyword).toHaveBeenCalledOnce()
      expect(updateReceiptKeyword).toHaveBeenLastCalledWith(1, 'first', { keyword: '合成较新关键词', categoryId: 'office' })
      expect(card.get('.el-dialog').isVisible()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps keyword input after save failure and allows retry, mobile=%s', async (mobile) => {
    vi.mocked(createReceiptKeyword).mockRejectedValueOnce({ isAxiosError: true, response: { data: {
      error: { code: 'SYNTHETIC_TIMEOUT', message: '保存分类关键词超时' }, requestId: 'synthetic-keyword-timeout',
    } } })
    const wrapper = mount(SettingsAdminView, { props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } } })
    try {
      await flushPromises()
      const card = wrapper.getComponent(ReceiptKeywordSettingsCard)
      await card.get('[aria-label="办公费分类关键词"]').findAll('button').find(b => b.text().trim() === '添加')!.trigger('click')
      await card.get('.el-dialog input').setValue('合成待重试关键词')
      await card.findAll('button').find(b => b.text().trim() === '保存')!.trigger('click')
      await flushPromises()
      expect(card.get('.el-dialog').isVisible()).toBe(true)
      expect(card.get('.el-dialog .actionable-alert .request-reference').text()).toContain('synthetic-keyword-timeout')
      expect(card.get<HTMLInputElement>('.el-dialog input').element.value).toBe('合成待重试关键词')
      expect(card.get<HTMLInputElement>('.el-dialog input').element.disabled).toBe(false)
      await card.findAll('button').find(b => b.text().trim() === '保存')!.trigger('click')
      await flushPromises()
      expect(createReceiptKeyword).toHaveBeenCalledTimes(2)
      expect(card.get('.el-dialog').isVisible()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('confirms a saved keyword with a lost response without creating it again, mobile=%s', async (mobile) => {
    const saved = { id: 12, revision: 'read', keyword: '合成回读关键词', categoryId: 'office', categoryName: '办公费' }
    vi.mocked(listReceiptKeywords).mockReset().mockResolvedValueOnce([]).mockResolvedValue([saved])
    vi.mocked(createReceiptKeyword).mockRejectedValueOnce(new Error('合成响应丢失'))
    const wrapper = mount(SettingsAdminView, { props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } } })
    try {
      await flushPromises()
      const card = wrapper.getComponent(ReceiptKeywordSettingsCard)
      await card.get('[aria-label="办公费分类关键词"]').findAll('button').find(b => b.text().trim() === '添加')!.trigger('click')
      await card.get('.el-dialog input').setValue(saved.keyword)
      await card.findAll('button').find(b => b.text().trim() === '保存')!.trigger('click')
      await flushPromises()
      expect(createReceiptKeyword).toHaveBeenCalledOnce()
      expect(card.get('.el-dialog').isVisible()).toBe(false)
      expect(card.text()).toContain(saved.keyword)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('queries a month on demand and clears outdated reimbursement counts, mobile=%s', async (mobile) => {
    const query = vi.mocked(getReimbursementStatistics).mockReset()
    query.mockResolvedValueOnce({
      month: '2026-12', travel: { people: 2, count: 3 }, general: { people: 1, count: 2 }, total: { people: 2, count: 5 },
    }).mockRejectedValueOnce(new Error('统计读取失败'))
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      const card = wrapper.get('#reimbursement-statistics')
      expect(query).not.toHaveBeenCalled()
      const month = card.getComponent({ name: 'ElDatePicker' })
      expect(month.props('modelValue')).toBe(shanghaiToday().slice(0, 7))
      month.vm.$emit('update:modelValue', '2026-12')
      await card.get('form').trigger('submit')
      await flushPromises()
      expect(query).toHaveBeenCalledWith('2026-12', expect.any(AbortSignal))
      expect(card.findAll('td').map(cell => cell.text())).toEqual(['2', '3', '1', '2', '2', '5'])
      month.vm.$emit('update:modelValue', '2026-11')
      await flushPromises()
      expect(card.find('table').exists()).toBe(false)
      await card.get('form').trigger('submit')
      await flushPromises()
      expect(card.find('table').exists()).toBe(false)
      expect(card.text()).toContain('重新加载')
      const empty = { people: 0, count: 0 }
      query.mockResolvedValueOnce({ month: '2026-11', travel: empty, general: empty, total: empty })
      await card.get('.admin-load-error button').trigger('click')
      await flushPromises()
      expect(card.get('table').attributes('aria-label')).toBe('2026-11 报销统计')
      expect(card.findAll('td').map(cell => cell.text())).toEqual(['0', '0', '0', '0', '0', '0'])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps the last monthly counts and retry focus during a refresh, mobile=%s', async mobile => {
    const query = vi.mocked(getReimbursementStatistics).mockReset()
    const counts = { people: 1, count: 2 }
    const result = { month: shanghaiToday().slice(0, 7), travel: counts, general: { people: 0, count: 0 }, total: counts }
    const refresh = deferred<typeof result>()
    const retry = deferred<typeof result>()
    query.mockResolvedValueOnce(result).mockReturnValueOnce(refresh.promise).mockReturnValueOnce(retry.promise)
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, attachTo: document.body,
      global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      const card = wrapper.get('#reimbursement-statistics')
      await card.get('form').trigger('submit')
      await flushPromises()
      const table = card.get('table').element
      await card.get('form').trigger('submit')
      expect(card.get('table').element).toBe(table)
      expect(card.text()).toContain('上次查询')
      refresh.reject(new Error('统计读取失败'))
      await flushPromises()
      const button = card.get<HTMLButtonElement>('.admin-load-error button')
      button.element.focus()
      await button.trigger('click')
      expect(document.activeElement).toBe(button.element)
      expect(button.attributes('aria-busy')).toBe('true')
      expect(card.text()).toContain('统计读取失败')
      expect(card.get('table').element).toBe(table)
      retry.resolve({ ...result, total: { people: 1, count: 3 }, travel: { people: 1, count: 3 } })
      await flushPromises()
      expect(card.text()).not.toContain('上次查询')
      expect(card.find('.admin-load-error').exists()).toBe(false)
      expect(card.get('tfoot').text()).toContain('3')
      expect(document.activeElement).toBe(card.get('form button[type="submit"]').element)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('uses the same order in the directory and the settings content, mobile=%s', async (mobile) => {
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    await flushPromises()
    const directory = wrapper.get('nav[aria-label="设置目录"]')
    const expected = [
      'app-display', 'admin-permissions', 'reimbursement-delegation', 'oa-template-catalog',
      'general-approval-query-policy', 'subsidy-rates', 'attendance-calendar', 'receipt-keywords',
      'reimbursement-statistics', 'approval-diagnostics', 'receipt-diagnostics', 'submission-recovery', 'request-diagnostics',
    ]
    expect(directory.findAll('a').map(link => link.attributes('href'))).toEqual(expected.map(id => `#${id}`))
    expect(wrapper.findAll('.settings-content > [id]').map(card => card.attributes('id'))).toEqual(expected)
    expect(wrapper.get('#receipt-keywords .el-card__header h2').text()).toBe('票据分类关键词')
    const catalog = wrapper.get('#oa-template-catalog')
    expect(catalog.get('.el-card__header h2').text()).toBe('钉钉 OA 模板目录')
    expect(catalog.find('.el-card__body .el-tabs').exists()).toBe(true)
    const templateLink = directory.get('a[href="#oa-template-catalog"]')
    await templateLink.trigger('click')
    expect(templateLink.attributes('aria-current')).toBe('location')
    wrapper.unmount()
  })

  it.each([false, true])('checks and confirms the general OA template in the shared directory, mobile=%s', async (mobile) => {
    vi.mocked(getOaTemplateCatalog).mockResolvedValue({
      configured: false, configVersion: null, compatibilityStatus: 'UNCONFIGURED',
      isSubmissionReady: false, requiresConfirmation: true, catalog: null,
    })
    const configured = { processCode: 'PROC-EXPENSE', templateName: '合成费用报销', configVersion: 1,
      status: 'COMPATIBLE' as const, schemaFingerprint: 'a'.repeat(64), confirmedSchemaFingerprint: 'a'.repeat(64) }
    vi.mocked(getGeneralOaTemplate).mockReset().mockResolvedValue(configured)
    vi.mocked(inspectGeneralOaTemplate).mockReset()
      .mockRejectedValueOnce(new ReportedApiError('OA_TEMPLATE_PROCESS_CODE_INVALID', '未找到审批模板', 'fixture-unknown-template'))
      .mockRejectedValueOnce(new ReportedApiError('DINGTALK_REQUEST_TIMEOUT', '读取钉钉模板超时', 'fixture-template-timeout'))
      .mockResolvedValue({
        processCode: configured.processCode, templateName: configured.templateName,
        schemaFingerprint: 'a'.repeat(64), fields: [{ label: '报销主体', type: 'DDSelectField' }],
      })
    vi.mocked(confirmGeneralOaTemplate).mockReset().mockResolvedValue({ ...configured, configVersion: 2 })
    const confirmation = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      const catalog = wrapper.get('#oa-template-catalog')
      expect(catalog.get('#travel-oa-template').text()).toContain('读取并检查模板')
      expect(getGeneralOaTemplate).not.toHaveBeenCalled()
      await catalog.get('#tab-general').trigger('click')
      await flushPromises()
      const general = catalog.get('#general-oa-template')
      expect(general.text()).toContain('配置版本 1')
      const input = general.get<HTMLInputElement>('input[aria-label="普通费用 processCode"]')
      expect(input.element.value).toBe('PROC-EXPENSE')
      const button = (label: string) => general.findAll('button').find(entry => entry.text().trim() === label)!
      expect(button('保存模板').attributes('disabled')).toBeDefined()
      await input.setValue('无效')
      await button('读取并检查模板').trigger('click')
      const feedback = general.get('.oa-template-process-code__feedback > span:not([aria-hidden])')
      expect(feedback.text()).toBe('编号仅限英文字母、数字、- 和 _')
      expect(inspectGeneralOaTemplate).not.toHaveBeenCalled()
      await input.setValue('PROC-UNKNOWN')
      await button('读取并检查模板').trigger('click')
      await flushPromises()
      expect(feedback.text()).toBe('模板未找到，请核对编号及发布状态')
      expect(input.attributes('aria-describedby')).toBe(feedback.element.parentElement?.id)
      expect(general.find('.actionable-alert').exists()).toBe(false)
      await input.setValue('PROC-EXPENSE')
      await button('读取并检查模板').trigger('click')
      await flushPromises()
      expect(feedback.text()).toBe('')
      expect(general.get('.actionable-alert .request-reference').text()).toContain('fixture-template-timeout')
      await button('读取并检查模板').trigger('click')
      await flushPromises()
      expect(general.text()).toContain('已核对字段：报销主体')
      expect(general.find('.oa-template-schema-summary details').exists()).toBe(false)
      expect(general.findAll('.oa-template-schema-summary code').map(code => code.text())).toEqual([configured.schemaFingerprint])
      expect(general.text()).not.toContain('待确认保存')
      expect(confirmGeneralOaTemplate).not.toHaveBeenCalled()
      await button('保存模板').trigger('click')
      await flushPromises()
      expect(confirmation).toHaveBeenCalledOnce()
      expect(confirmGeneralOaTemplate).toHaveBeenCalledWith({
        processCode: 'PROC-EXPENSE', schemaFingerprint: 'a'.repeat(64), expectedConfigVersion: 1,
      })
      expect(general.text()).toContain('配置版本 2')
    } finally { wrapper.unmount(); confirmation.mockRestore() }
  })

  it.each([false, true])('separates pending general template inspection from saved status, mobile=%s', async mobile => {
    const saved = { processCode: 'PROC-OLD', templateName: '原模板', configVersion: 3,
      status: 'COMPATIBLE' as const, schemaFingerprint: 'a'.repeat(64), confirmedSchemaFingerprint: 'c'.repeat(64) }
    const next = { ...saved, processCode: 'PROC-NEW', templateName: '新模板', configVersion: 4,
      schemaFingerprint: 'b'.repeat(64), confirmedSchemaFingerprint: 'b'.repeat(64) }
    vi.mocked(getGeneralOaTemplate).mockResolvedValueOnce(saved)
    vi.mocked(inspectGeneralOaTemplate)
      .mockResolvedValueOnce({ ...saved, fields: [] })
      .mockResolvedValueOnce({ ...next, fields: [] })
    vi.mocked(confirmGeneralOaTemplate).mockResolvedValueOnce(next)
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      await wrapper.get('#tab-general').trigger('click')
      await flushPromises()
      const card = wrapper.get('#general-oa-template')
      const click = async (label: string) => {
        await card.findAll('button').find(b => b.text().trim() === label)!.trigger('click')
        await flushPromises()
      }
      const fingerprints = () => card.findAll('code').map(code => code.text())
      await click('读取并检查模板')
      expect(card.get('.oa-template-status .el-tag').text()).toBe('兼容')
      expect(fingerprints()).toEqual([saved.schemaFingerprint, saved.confirmedSchemaFingerprint])
      await card.get('input[aria-label="普通费用 processCode"]').setValue(next.processCode)
      await click('读取并检查模板')
      expect(card.get('.oa-template-status .el-tag').text()).toBe('待确认保存')
      expect(card.text()).toContain('已保存版本 3')
      expect(card.text()).toContain(next.templateName)
      expect(card.text()).toContain(saved.templateName)
      expect(fingerprints()).toEqual([next.schemaFingerprint, saved.confirmedSchemaFingerprint])
      expect(card.find('details').exists()).toBe(false)
      await click('保存模板')
      expect(confirmGeneralOaTemplate).toHaveBeenCalledWith({
        processCode: next.processCode, schemaFingerprint: next.schemaFingerprint, expectedConfigVersion: 3,
      })
      expect(card.get('.oa-template-status .el-tag').text()).toBe('兼容')
      expect(card.text()).toContain('配置版本 4')
      expect(card.text()).not.toContain(saved.templateName)
      expect(card.find('.oa-template-schema-summary details').exists()).toBe(false)
      expect(fingerprints()).toEqual([next.schemaFingerprint])
      vi.mocked(confirmGeneralOaTemplate).mockRejectedValueOnce(
        new ReportedApiError('OA_GENERAL_TEMPLATE_CHANGED', '模板配置已更新', 'fixture-changed'))
      await click('保存模板')
      expect(card.get('.oa-template-status .el-tag').text()).toBe('待重新加载')
      expect(fingerprints()).toEqual([next.schemaFingerprint, next.confirmedSchemaFingerprint])
      await card.get('input[aria-label="普通费用 processCode"]').setValue(next.processCode + ' ')
      expect(card.get('.oa-template-status .el-tag').text()).toBe('待重新加载')
      expect(card.text()).not.toContain('已保存模板')
      vi.mocked(getGeneralOaTemplate).mockResolvedValueOnce(next)
      await click('重新加载目录')
      expect(card.get('.oa-template-status .el-tag').text()).toBe('兼容')
      expect(fingerprints()).toEqual([])
    } finally { wrapper.unmount(); confirm.mockRestore() }
  })

  it.each([false, true])('does not mount any settings tool for an employee, mobile=%s', async (mobile) => {
    const pinia = adminPinia(); useAuthStore(pinia).session!.isAdmin = false
    const wrapper = mount(SettingsAdminView, { props: { mobile }, global: { plugins: [pinia, ElementPlus], stubs: { RouterLink: true } } })
    await flushPromises()
    expect(wrapper.find('.settings-content').exists()).toBe(false)
    expect(getAdminExpenseSettings).not.toHaveBeenCalled()
    expect(listReceiptKeywords).not.toHaveBeenCalled()
    expect(listAttendanceCalendars).not.toHaveBeenCalled()
    expect(getReimbursementDelegationSettings).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => ['title', 'calendar'].map(editor => ({ mobile, editor }))))(
    'protects $editor edited during an asynchronous return guard, mobile=$mobile', async ({ mobile, editor }) => {
      const settings = mobile ? '/m/settings' : '/admin/settings'
      const home = mobile ? '/m' : '/'
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: settings, component: SettingsAdminView, props: { mobile } },
          { path: home, component: { template: '<div>报销单</div>' } },
        ],
      })
      await router.push(settings)
      let finish!: () => void
      const refresh = new Promise<void>(resolve => { finish = resolve })
      router.beforeEach(() => refresh)
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as never)
      const wrapper = mount({ template: '<router-view />' }, { global: { plugins: [adminPinia(), ElementPlus, router] } })
      try {
        await flushPromises()
        const navigating = router.push(home)
        await flushPromises()
        if (editor === 'calendar') {
          await wrapper.findAll('button').find(button => button.text() === '粘贴内容录入')!.trigger('click')
          await flushPromises()
        }
        const field = wrapper.get<HTMLInputElement | HTMLTextAreaElement>(
          editor === 'calendar' ? '.calendar-notice-dialog textarea' : '#app-display input',
        )
        const value = editor === 'calendar' ? '合成年度通知内容' : '返回时仍在编辑的标题'
        await field.setValue(value)
        finish()
        await navigating
        expect(router.currentRoute.value.path).toBe(settings)
        expect(field.element.value).toBe(value)
        await router.push(home)
        expect(router.currentRoute.value.path).toBe(home)
        expect(confirm).toHaveBeenCalledTimes(2)
      } finally {
        finish()
        wrapper.unmount()
        confirm.mockRestore()
      }
    },
  )

  it.each([false, true])('keeps the return link after the current administrator loses access, mobile=%s', async (mobile) => {
    const pinia = adminPinia()
    const auth = useAuthStore(pinia)
    const refresh = vi.spyOn(auth, 'refreshMe').mockImplementation(async () => {
      auth.session = { ...auth.session!, isAdmin: false }
    })
    vi.mocked(updateExpenseSettings).mockImplementationOnce(async (value) => savedExpenseSettings(value, 'b'.repeat(64)))
    const wrapper = mount(SettingsAdminView, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus], stubs: { RouterLink: {
        props: ['to'],
        template: '<a :href="to"><slot /></a>',
      } } },
    })
    try {
      await flushPromises()
      await wrapper.get('#app-display input').setValue('合成显示标题')
      await wrapper.get('#app-display button').trigger('click')
      await flushPromises()
      expect(wrapper.find('.settings-content').exists()).toBe(false)
      expect(wrapper.text()).toContain('当前账号没有系统设置权限')
      const back = wrapper.get('.settings-back-link')
      expect(back.text()).toContain('返回报销单')
      expect(back.attributes('href')).toBe(mobile ? '/m' : '/')
    } finally {
      wrapper.unmount()
      refresh.mockRestore()
    }
  })
  it.each([false, true])('locks settings during save and preserves any queued newer input, mobile=%s', async (mobile) => {
    let finish!: (value: AdminExpenseSettings) => void
    vi.mocked(updateExpenseSettings).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const wrapper = mount(SettingsAdminView, { props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } } })
    try {
      await flushPromises()
      const rate = wrapper.get<HTMLInputElement>('input[aria-label="境内商务出差每日补助标准"]')
      await rate.setValue('110.00')
      await wrapper.findAll('button').find(x => x.text() === '保存补助标准')!.trigger('click')
      const sent = JSON.parse(JSON.stringify(vi.mocked(updateExpenseSettings).mock.calls[0]![0])) as AdminExpenseSettings
      expect(rate.element.disabled).toBe(true)
      const title = wrapper.get<HTMLInputElement>('#app-display input')
      expect(title.element.disabled).toBe(false)
      expect(wrapper.get<HTMLButtonElement>('#app-display button').element.disabled).toBe(true)
      await title.setValue('保存中继续编辑的标题')
      // A model event already queued before disabling must also be preserved.
      wrapper.findAllComponents({ name: 'ElInput' }).find(input =>
        input.find('input').attributes('aria-label') === '境内商务出差每日补助标准',
      )!.vm.$emit('update:modelValue', '120.00')
      await flushPromises()
      finish({ ...sent, revision: 'b'.repeat(64) })
      await flushPromises()
      expect(rate.element.value).toBe('120.00')
      expect(title.element.value).toBe('保存中继续编辑的标题')
      expect(wrapper.text()).toContain('还有修改未保存')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows settings only after the first successful read, mobile=%s', async (mobile) => {
    const reads = vi.mocked(getAdminExpenseSettings)
    let failRead!: (reason: Error) => void
    reads.mockReturnValueOnce(new Promise((_, reject) => { failRead = reject }))
    const wrapper = mount(SettingsAdminView, { props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } } })
    try {
      const card = wrapper.get('#app-display')
      expect(card.get('[role="status"]').text()).toBe('正在读取设置…')
      expect(card.find('form').exists()).toBe(false)
      failRead(new Error('合成设置读取失败'))
      await flushPromises()
      const notice = card.get('[data-testid="settings-load-error"]')
      expect(notice.text()).toContain('合成设置读取失败')
      expect(card.find('form').exists()).toBe(false)
      expect(card.text()).not.toContain('保存应用显示')
      const permissions = wrapper.get('#admin-permissions')
      const subsidy = wrapper.get('#subsidy-rates')
      expect(permissions.text()).not.toContain('未配置')
      expect(subsidy.find('input').exists()).toBe(false)
      await subsidy.findAll('button').find(button => button.text() === '重新加载设置')!.trigger('click')
      await flushPromises()
      expect(card.find('[data-testid="settings-load-error"]').exists()).toBe(false)
      expect(card.get<HTMLInputElement>('input').element.disabled).toBe(false)
      expect(permissions.find('form').exists()).toBe(true)
      expect(subsidy.get<HTMLInputElement>('#rate-business').element.disabled).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps the settings save action and previous error during retry, mobile=%s', async (mobile) => {
    const updates = vi.mocked(updateExpenseSettings)
    updates.mockRejectedValueOnce(new ReportedApiError('SETTINGS_TIMEOUT', '合成保存失败', 'fixture-save-1'))
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, attachTo: document.body,
      global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      const card = wrapper.get('#app-display')
      const input = card.get<HTMLInputElement>('input')
      const save = card.get<HTMLButtonElement>('button')
      await input.setValue('合成修改后的标题')
      save.element.focus()
      await save.trigger('click')
      await flushPromises()
      const error = card.get('[data-testid="settings-save-error"]')
      expect(error.text()).toContain('fixture-save-1')
      expect(save.element.compareDocumentPosition(error.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      let rejectRetry!: (error: Error) => void
      updates.mockReturnValueOnce(new Promise((_, reject) => { rejectRetry = reject }))
      await save.trigger('click')
      expect(save.attributes('aria-busy')).toBe('true')
      expect(document.activeElement).toBe(save.element)
      expect(error.text()).toContain('fixture-save-1')
      await save.trigger('click')
      expect(updates).toHaveBeenCalledTimes(2)
      rejectRetry(new ReportedApiError('SETTINGS_TIMEOUT', '合成再次失败', 'fixture-save-2'))
      await flushPromises()
      expect(error.text()).toContain('fixture-save-2')
      expect(document.activeElement).toBe(save.element)
      expect(input.element.value).toBe('合成修改后的标题')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps a stale settings form until the administrator confirms reloading, mobile=%s', async (mobile) => {
    const wrapper = mount(SettingsAdminView, { props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } } })
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
    try {
      await flushPromises()
      const rate = wrapper.get<HTMLInputElement>('input[aria-label="境内商务出差每日补助标准"]')
      await rate.setValue('115.00')
      vi.mocked(updateExpenseSettings).mockRejectedValueOnce({ isAxiosError: true, response: { status: 409,
        data: { error: { code: 'SETTINGS_REVISION_CONFLICT', message: '其他页面已更新设置' } } } })
      const appTitle = wrapper.get<HTMLInputElement>('#app-display input')
      await appTitle.setValue('尚未提交的标题')
      await wrapper.findAll('button').find(x => x.text() === '保存补助标准')!.trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-testid="settings-save-error"]').text()).toContain('应用显示、管理员权限和补助标准暂不能保存')
      const reload = wrapper.findAll('button').find(x => x.text() === '重新加载设置')!
      await reload.trigger('click'); await flushPromises()
      expect(rate.element.value).toBe('115.00')
      expect(appTitle.element.value).toBe('尚未提交的标题')
      expect(getAdminExpenseSettings).toHaveBeenCalledTimes(1)
      confirm.mockResolvedValueOnce('confirm' as never)
      const current = await vi.mocked(getAdminExpenseSettings).mock.results[0]!.value
      vi.mocked(getAdminExpenseSettings).mockRejectedValueOnce(new Error('合成加载失败'))
      await reload.trigger('click'); await flushPromises()
      expect(wrapper.findAll('[data-testid="settings-save-error"]')).toHaveLength(1)
      expect(wrapper.get('#settings-version-conflict [role="alert"]').text()).toContain('合成加载失败')
      const reloadFailure = wrapper.get('.settings-conflict-reload-error')
      expect(reload.element.compareDocumentPosition(reloadFailure.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(wrapper.find('#subsidy-rates [role="alert"]').exists()).toBe(false)
      expect(wrapper.get<HTMLButtonElement>('#app-display button.el-button--primary:not(.is-link)').element.disabled).toBe(true)
      const retry = wrapper.get('#settings-version-conflict').findAll('button').find(x => x.text() === '重新加载设置')!
      await retry.trigger('click'); await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(3)
      expect(getAdminExpenseSettings).toHaveBeenCalledTimes(2)
      expect(rate.element.value).toBe('115.00')
      expect(appTitle.element.value).toBe('尚未提交的标题')
      confirm.mockResolvedValueOnce('confirm' as never)
      vi.mocked(getAdminExpenseSettings).mockResolvedValueOnce({ ...current, revision: 'b'.repeat(64),
        subsidyRates: { ...current.subsidyRates, business: '130.00' } })
      await retry.trigger('click'); await flushPromises()
      expect(rate.element.value).toBe('130.00')
      expect(wrapper.find('[data-testid="settings-save-error"]').exists()).toBe(false)
    } finally { confirm.mockRestore(); wrapper.unmount() }
  })

  it.each([
    [false, true], [true, true], [false, false], [true, false],
  ])('checks saved settings after a lost response, mobile=%s matches=%s', async (mobile, matches) => {
    const wrapper = mount(SettingsAdminView, {
      props: { mobile },
      global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      const rate = wrapper.get<HTMLInputElement>('input[aria-label="境内商务出差每日补助标准"]')
      await rate.setValue('115')
      vi.mocked(updateExpenseSettings).mockImplementationOnce(async (sent) => {
        const readback = savedExpenseSettings(sent, 'b'.repeat(64))
        if (!matches) readback.subsidyRates.business = '125.00'
        vi.mocked(getAdminExpenseSettings).mockResolvedValueOnce(readback)
        throw new Error('Synthetic settings response lost')
      })
      await wrapper.findAll('button').find((button) => button.text() === '保存补助标准')!.trigger('click')
      await flushPromises()
      expect(rate.element.value).toBe('115.00')
      expect(wrapper.find('[data-testid="settings-save-error"]').exists()).toBe(!matches)
      expect(wrapper.text()).not.toContain('还有修改未保存')
      expect(getAdminExpenseSettings).toHaveBeenCalledTimes(2)
    } finally {
      wrapper.unmount()
    }
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(listAttendanceCalendars).mockResolvedValue([])
    window.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.mocked(getAdminExpenseSettings).mockResolvedValue({
      revision: 'a'.repeat(64),
      appTitle: '智能差旅费报销申请',
      adminUserIds: [],
      environmentAdminUserIds: ['admin-1'],
      subsidyRates: {
        business: '100.00',
        short_term_project: '100.00',
        long_term_project: '150.00',
        same_city_project: '50.00',
        short_term_internal: '100.00',
        long_term_internal: '100.00',
        short_term_overseas: '0.00',
        long_term_overseas: '0.00',
      },
      calculationMode: 'half_day_12',
    })
    vi.mocked(getOaTemplateCatalog).mockResolvedValue({
      configured: false,
      configVersion: null,
      compatibilityStatus: 'UNCONFIGURED',
      isSubmissionReady: false,
      requiresConfirmation: true,
      catalog: null,
    })
    vi.mocked(getExpenseCategories).mockResolvedValue([
      { id: 'local_transport', name: '市内交通费', order: 0, manualSelectable: true },
      { id: 'office', name: '办公费', order: 1, manualSelectable: true },
      { id: 'other', name: '其他', order: 2, manualSelectable: true },
      { id: 'subsidy', name: '出差补助', order: 3, manualSelectable: false },
    ])
    const builtin = {
      id: 10, revision: 'r10',
      keyword: '酒店',
      categoryId: 'office' as const,
      categoryName: '办公费',
    }
    vi.mocked(listReceiptKeywords)
      .mockResolvedValueOnce([builtin])
      .mockResolvedValueOnce([
        builtin,
        {
          id: 1, revision: 'r1',
          keyword: '文具',
          categoryId: 'office',
          categoryName: '办公费',
        },
      ])
    vi.mocked(createReceiptKeyword).mockResolvedValue({
      id: 1, revision: 'r1',
      keyword: '文具',
      categoryId: 'office',
      categoryName: '办公费',
    })
  })

  it.each([false, true])('returns to the matching reimbursement entry, mobile=%s', (mobile) => {
    const wrapper = mount(SettingsAdminView, {
      props: { mobile },
      global: {
        plugins: [adminPinia(), ElementPlus],
        stubs: {
          RouterLink: {
            props: ['to'],
            template: '<a :data-to="to"><slot /></a>',
          },
        },
      },
    })

    const header = wrapper.get('header.settings-page-header')
    expect(header.get('h1').text()).toBe('系统设置')
    expect(header.findAll('a')).toHaveLength(0)
    const reimbursementLink = wrapper.get('.settings-navigation-panel .settings-back-link')
    expect(reimbursementLink.text()).toContain('返回报销单')
    expect(reimbursementLink.attributes('data-to')).toBe(mobile ? '/m' : '/')
    wrapper.unmount()
  })

  it.each([false, true])('includes approval diagnostics in both settings modes, mobile=%s', (mobile) => {
    const wrapper = mount(SettingsAdminView, {
      props: { mobile },
      global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    expect(wrapper.get('#approval-diagnostics').text()).toContain('出差审批诊断')
    expect(wrapper.get('a[href="#approval-diagnostics"]').text()).toBe('出差审批诊断')
    wrapper.unmount()
  })

  it.each([false, true])('edits and saves all eight independent subsidy rates, mobile=%s', async (mobile) => {
    vi.mocked(updateExpenseSettings).mockImplementation(async (input) => input)
    const wrapper = mount(SettingsAdminView, {
      props: { mobile },
      global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    await flushPromises()
    const labels = [
      '境内商务出差', '境内市外项目出差（长期）', '境内市外项目出差（短期）',
      '境内市内项目出差（长/短期）', '公司内部出差（长期）', '公司内部出差（短期）',
      '境外商务出差（长期）', '境外商务出差（短期）',
    ]
    for (const label of labels) {
      expect(wrapper.find(`[aria-label="${label}每日补助标准"]`).exists()).toBe(true)
    }
    await wrapper.get('[aria-label="境内商务出差每日补助标准"]').setValue('0')
    await wrapper.get('[aria-label="公司内部出差（长期）每日补助标准"]').setValue('125.5')
    await wrapper.get('[aria-label="境外商务出差（长期）每日补助标准"]').setValue('80')
    await wrapper.findAll('button').find((button) => button.text() === '保存补助标准')!.trigger('click')
    await flushPromises()
    expect(updateExpenseSettings).toHaveBeenCalledWith(expect.objectContaining({
      subsidyRates: {
        business: '0.00', short_term_project: '100.00', long_term_project: '150.00',
        same_city_project: '50.00', short_term_internal: '100.00', long_term_internal: '125.50',
        short_term_overseas: '0.00', long_term_overseas: '80.00',
      },
    }))
    wrapper.unmount()
  })

  it('lets an administrator add a fallback classification keyword', async () => {
    const wrapper = mount(SettingsAdminView, {
      global: {
        plugins: [adminPinia(), ElementPlus],
        stubs: { RouterLink: { template: '<a><slot /></a>' } },
      },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('票据分类关键词')
    expect(wrapper.get('#receipt-keywords').text()).toContain('专用规则分类')
    expect(wrapper.get('#receipt-keywords').text()).not.toContain('暂无关键词')
    expect(wrapper.text()).toContain('关键词未命中或命中多个类别时归入此类')
    expect(wrapper.text()).toContain('钉钉 OA 模板目录')
    expect(wrapper.get('#subsidy-rates').element.compareDocumentPosition(wrapper.get('#receipt-keywords').element)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const officeGroup = wrapper.find('[aria-label="办公费分类关键词"]')
    const add = officeGroup.findAll('button').find(
      (button) => button.text().trim() === '添加',
    )
    expect(add).toBeTruthy()
    await add!.trigger('click')
    await flushPromises()

    expect(wrapper.find('.el-dialog__title').text()).toBe('为办公费添加关键词')
    expect(wrapper.find('.el-dialog .el-select').exists()).toBe(false)
    await wrapper.find('.el-dialog input').setValue('文具')
    const save = wrapper.findAll('.el-dialog button').find(
      (button) => button.text().trim() === '保存',
    )
    await save!.trigger('click')
    await flushPromises()

    expect(createReceiptKeyword).toHaveBeenCalledWith({
      keyword: '文具',
      categoryId: 'office',
    })
    expect(wrapper.text()).toContain('办公费')
    wrapper.unmount()
  })

  it.each([false, true])('blocks only new keywords at the shared limit until a deletion, mobile=%s', async mobile => {
    const mappings = Array.from({ length: 500 }, (_, index) => ({
      id: index + 1, revision: `r${index + 1}`, keyword: `合成关键词${index + 1}`,
      categoryId: 'office' as const, categoryName: '办公费',
    }))
    const edited = { ...mappings[0]!, keyword: '修改的关键词', revision: 'edited' }
    vi.mocked(listReceiptKeywords).mockReset().mockResolvedValueOnce(mappings)
      .mockResolvedValueOnce([edited, ...mappings.slice(1)]).mockResolvedValue(mappings.slice(1))
    vi.mocked(updateReceiptKeyword).mockResolvedValueOnce(edited)
    vi.mocked(deleteReceiptKeyword).mockResolvedValueOnce()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const card = mount(ReceiptKeywordSettingsCard, { props: { mobile }, global: { plugins: [ElementPlus] } })
    try {
      await flushPromises()
      const add = card.get<HTMLButtonElement>('[aria-label="为市内交通费网约车添加关键词"]')
      expect(add.element.disabled).toBe(true)
      expect(card.get<HTMLButtonElement>('[aria-label="为办公费添加关键词"]').element.disabled).toBe(true)
      expect(card.get(`[id="${add.attributes('aria-describedby')}"]`).text()).toContain('500 条')
      await card.get('[aria-label="修改关键词 合成关键词1"]').trigger('click')
      await card.get('.el-dialog input').setValue(edited.keyword)
      await card.findAll('.el-dialog button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      expect(updateReceiptKeyword).toHaveBeenCalledWith(1, 'r1', { keyword: edited.keyword, categoryId: 'office' })
      expect(add.element.disabled).toBe(true)
      await card.get('[aria-label="删除关键词 修改的关键词"]').trigger('click')
      await flushPromises()
      expect(deleteReceiptKeyword).toHaveBeenCalledWith(1, 'edited')
      expect(add.element.disabled).toBe(false)
      expect(add.attributes('aria-describedby')).toBeUndefined()
      await add.trigger('click')
      expect(card.get('.el-dialog input').element).toBeDefined()
      expect(createReceiptKeyword).not.toHaveBeenCalled()
    } finally {
      card.unmount()
      confirm.mockRestore()
    }
  })

  it.each([false, true])('retains a stale keyword edit without reusing a replacement revision, mobile=%s', async mobile => {
    const original = { id: 1, revision: 'r1', keyword: '原有关键词', categoryId: 'office', categoryName: '办公费' }
    const current = { ...original, revision: 'r2', keyword: '新的关键词' }
    vi.mocked(listReceiptKeywords).mockReset().mockResolvedValueOnce([original]).mockResolvedValue([current])
    const conflict = (requestId: string) => ({ isAxiosError: true, response: { status: 409,
      data: { requestId, error: { code: 'RECEIPT_KEYWORD_CHANGED', message: '分类关键词已变化' } } } })
    vi.mocked(updateReceiptKeyword).mockReset().mockRejectedValueOnce(conflict('synthetic-stale-edit'))
    vi.mocked(deleteReceiptKeyword).mockReset().mockRejectedValueOnce(conflict('synthetic-stale-delete'))
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as Awaited<ReturnType<typeof ElMessageBox.confirm>>)
    const wrapper = mount(SettingsAdminView, {
      props: { mobile }, global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    try {
      await flushPromises()
      const card = wrapper.getComponent(ReceiptKeywordSettingsCard)
      await card.get('[aria-label="修改关键词 原有关键词"]').trigger('click')
      await card.get('.el-dialog input').setValue('本页待保存')
      const action = (name: string) => card.findAll('.el-dialog button').find(button => button.text().trim() === name)!
      await action('保存').trigger('click')
      await flushPromises()
      expect(updateReceiptKeyword).toHaveBeenCalledWith(1, 'r1', { keyword: '本页待保存', categoryId: 'office' })
      expect(card.get<HTMLInputElement>('.el-dialog input').element.value).toBe('本页待保存')
      expect(card.get('.el-dialog').text()).toContain('重新选择')
      expect(card.get('.el-dialog').text()).toContain('synthetic-stale-edit')
      expect(card.findAll('.el-dialog [aria-label="复制请求编号"]')).toHaveLength(1)
      expect(action('保存').attributes('disabled')).toBeDefined()
      await action('取消').trigger('click')
      await flushPromises()
      await card.get('[aria-label="删除关键词 新的关键词"]').trigger('click')
      await flushPromises()
      expect(deleteReceiptKeyword).toHaveBeenCalledWith(1, 'r2')
      expect(card.text()).toContain('未删除')
      expect(card.get('.settings-card-feedback').text()).toContain('synthetic-stale-delete')
      expect(card.findAll('.settings-card-feedback [aria-label="复制请求编号"]')).toHaveLength(1)
      expect(listReceiptKeywords).toHaveBeenCalledTimes(3)
    } finally { confirm.mockRestore(); wrapper.unmount() }
  })

  it.each([false, true])('groups, adds, moves and deletes transport keywords, mobile=%s', async (mobile) => {
    const mappings = [
      { id: 21, revision: 'r21', keyword: '客运服务费', categoryId: 'local_transport' as const, categoryName: '市内交通费', transportType: 'other' as const },
      { id: 22, revision: 'r22', keyword: '滴滴畅行', categoryId: 'local_transport' as const, categoryName: '市内交通费', transportType: 'ride_hailing' as const },
      { id: 23, revision: 'r23', keyword: '出租车', categoryId: 'local_transport' as const, categoryName: '市内交通费', transportType: 'taxi' as const },
    ]
    vi.mocked(listReceiptKeywords).mockReset().mockResolvedValue(mappings)
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as Awaited<ReturnType<typeof ElMessageBox.confirm>>)
    const wrapper = mount(SettingsAdminView, {
      props: { mobile },
      global: { plugins: [adminPinia(), ElementPlus], stubs: { RouterLink: true } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('出差审批诊断')
    expect(wrapper.text()).not.toContain('运行记录')
    expect(wrapper.getComponent(ReceiptDiagnosticsCard).props()).toMatchObject({ mobile })
    expect(wrapper.get('[aria-label="市内交通费通用关键词"]').text()).toContain('客运服务费')
    expect(wrapper.get('[aria-label="市内交通费出租车关键词"]').text()).toContain('出租车')
    expect(wrapper.get('#receipt-keywords').text().match(/命中多个类别/g)).toHaveLength(1)
    const rideGroup = wrapper.get('[aria-label="市内交通费网约车关键词"]')
    expect(wrapper.get('#receipt-keywords').text()).not.toContain('需关联行程单')
    expect(rideGroup.text()).toContain('滴滴畅行')
    await rideGroup.findAll('button').find((button) => button.text().trim() === '添加')!.trigger('click')
    expect(wrapper.get('.el-dialog').text()).toContain('网约车需关联行程单')
    await wrapper.get('.el-dialog input').setValue('示例出行')
    await wrapper.findAll('.el-dialog button').find((button) => button.text().trim() === '保存')!.trigger('click')
    await flushPromises()
    expect(createReceiptKeyword).toHaveBeenCalledWith({ keyword: '示例出行', categoryId: 'local_transport', transportType: 'ride_hailing' })
    await wrapper.get('button[aria-label="修改关键词 滴滴畅行"]').trigger('click')
    expect(wrapper.get('.el-dialog').text()).toContain('网约车需关联行程单')
    const typeSelect = wrapper.findAllComponents({ name: 'ElSelect' }).find((select) => select.props('ariaLabel') === '关键词交通类型')!
    typeSelect.vm.$emit('update:modelValue', 'taxi')
    await wrapper.findAll('.el-dialog button').find((button) => button.text().trim() === '保存')!.trigger('click')
    await flushPromises()
    expect(updateReceiptKeyword).toHaveBeenCalledWith(22, 'r22', { keyword: '滴滴畅行', categoryId: 'local_transport', transportType: 'taxi' })
    await wrapper.get('button[aria-label="删除关键词 滴滴畅行"]').trigger('click')
    await flushPromises()
    expect(deleteReceiptKeyword).toHaveBeenCalledWith(22, 'r22')
    confirm.mockRestore()
    wrapper.unmount()
  })

  it('shows an inline explanation when a one-character keyword is rejected', async () => {
    const wrapper = mount(SettingsAdminView, {
      global: {
        plugins: [adminPinia(), ElementPlus],
        stubs: { RouterLink: { template: '<a><slot /></a>' } },
      },
    })
    await flushPromises()

    const officeGroup = wrapper.find('[aria-label="办公费分类关键词"]')
    const add = officeGroup.findAll('button').find(
      (button) => button.text().trim() === '添加',
    )
    await add!.trigger('click')
    await wrapper.find('.el-dialog input').setValue('1')
    const save = wrapper.findAll('.el-dialog button').find(
      (button) => button.text().trim() === '保存',
    )
    await save!.trigger('click')
    await flushPromises()

    expect(wrapper.find('.el-dialog [role="alert"]').text())
      .toContain('单个数字容易误匹配日期、金额和票据号码')
    expect(createReceiptKeyword).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('shows a stable Chinese confirmation without opening the edit dialog', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
    const wrapper = mount(SettingsAdminView, {
      global: {
        plugins: [adminPinia(), ElementPlus],
        stubs: { RouterLink: { template: '<a><slot /></a>' } },
      },
    })
    await flushPromises()

    await wrapper.find('button[aria-label^="删除关键词"]').trigger('click')
    await flushPromises()

    expect(confirm).toHaveBeenCalledWith(
      '确定删除关键词“酒店”吗？',
      '删除分类关键词',
      {
        type: 'warning',
        confirmButtonText: '删除',
        cancelButtonText: '取消',
        showClose: false,
        closeOnClickModal: false,
      },
    )
    expect(wrapper.find('.el-dialog__title').exists()).toBe(false)
    confirm.mockRestore()
    wrapper.unmount()
  })
})
