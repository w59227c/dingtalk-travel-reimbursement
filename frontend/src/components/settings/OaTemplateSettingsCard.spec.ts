import ElementPlus, { ElInput, ElSelect } from 'element-plus'
import { ElMessageBox } from 'element-plus'
import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  confirmOaTemplateCatalog,
  getOaTemplateCatalog,
  inspectOaTemplateCatalog,
} from '@/api/oaTemplates'
import type {
  OaFormComponent,
  OaFormSchema,
  OaLogicalField,
  OaTemplateCatalog,
  OaTemplateCatalogInspection,
} from '@/types/oa'
import { deferred } from '@/tests/deferred'
import { usableMappings } from './oaTemplateMappings'
import { isValidProcessCode } from './oaTemplateSettings'
import OaTemplateSettingsCard from './OaTemplateSettingsCard.vue'
import SettingsAdminView from '@/views/SettingsAdminView.vue'
import { useAuthStore } from '@/stores/auth'

vi.mock('@/api/oaTemplates', () => ({
  confirmOaTemplateCatalog: vi.fn(),
  getOaTemplateCatalog: vi.fn(),
  inspectOaTemplateCatalog: vi.fn(),
}))

const reimbursementFields: OaLogicalField[] = [
  ['company', '所属公司', 'DDSelectField'],
  ['budgetCode', '预算代码', 'DDSelectField'],
  ['travelType', '出差类别', 'DDSelectField'],
  ['startDate', '开始日期', 'DDDateField'],
  ['endDate', '结束日期', 'DDDateField'],
  ['durationDays', '时长（天）', 'NumberField'],
  ['description', '明细说明', 'TextareaField'],
  ['reimbursementAmount', '报销金额', 'MoneyField'],
  ['relatedApprovals', '关联审批单', 'RelateField'],
  ['attachments', '附件', 'DDAttachment'],
].map(([key, label, type]) => ({
  key: key!,
  label: label!,
  supportedComponentTypes: [type!],
}))
const travelFields: OaLogicalField[] = [
  { key: 'startDate', label: '出差开始日期', supportedComponentTypes: ['DDDateField'] },
  { key: 'endDate', label: '出差结束日期', supportedComponentTypes: ['DDDateField'] },
]
const reimbursementMappings = Object.fromEntries(
  reimbursementFields.map((field) => [field.key, `${field.key}-id`]),
)
const travelMappings = { startDate: 'travel-startDate-id', endDate: 'travel-endDate-id' }
const businessOption = { value: 'BUSINESS', label: '商务出差', key: 'option_1' }
const internalOption = { value: 'INTERNAL', label: '公司内部出差', key: 'option_2' }

function component(
  componentId: string,
  componentType: string,
  label: string,
  logicalKey: string,
  options = [] as typeof businessOption[],
  required = true,
): OaFormComponent {
  return {
    componentId,
    componentType,
    label,
    bizAlias: null,
    required,
    disabled: false,
    hidden: false,
    ancestorDisabled: false,
    ancestorHidden: false,
    nested: false,
    inSubtable: false,
    unsupportedContainerAncestor: false,
    format: componentType === 'DDDateField' ? 'yyyy-MM-dd' : null,
    unit: null,
    options,
    parentComponentId: null,
    relatedTemplatePolicy: componentType === 'RelateField'
      ? { mode: 'RESTRICTED', processCodes: ['PROC-TRAVEL'] }
      : null,
    compatibleLogicalFields: [logicalKey],
  }
}

function reimbursementSchema(fingerprint = 'a'.repeat(64)): OaFormSchema {
  return {
    processCode: 'PROC-REIMBURSEMENT',
    formCode: 'FORM-REIMBURSEMENT',
    formUuid: 'form-uuid',
    modifiedAt: '2026-09-04T09:00:00+08:00',
    status: 'PUBLISHED',
    templateName: '差旅费报销申请',
    title: '差旅费报销申请',
    schemaFingerprint: fingerprint,
    components: [
      ...reimbursementFields.map((field) => component(
        `${field.key}-id`,
        field.supportedComponentTypes[0]!,
        field.label,
        field.key,
        field.key === 'travelType' ? [businessOption, internalOption] : [],
      )),
      component(
        'relatedApprovals-alternative-id',
        'RelateField',
        '关联审批单（备用）',
        'relatedApprovals',
        [],
        false,
      ),
    ],
  }
}

function travelSchema(fingerprint = 'b'.repeat(64)): OaFormSchema {
  return {
    processCode: 'PROC-TRAVEL',
    formCode: 'FORM-TRAVEL',
    formUuid: 'travel-uuid',
    modifiedAt: '2026-09-04T09:00:00+08:00',
    status: 'PUBLISHED',
    templateName: '境内出差申请',
    title: '境内出差申请',
    schemaFingerprint: fingerprint,
    components: [
      ...travelFields.map((field) => component(
        `travel-${field.key}-id`,
        'DDDateField',
        field.label,
        field.key,
      )),
      component(
        'travel-startDate-alternative-id',
        'DDDateField',
        '出差开始日期（备用）',
        'startDate',
        [],
        false,
      ),
    ],
  }
}

function catalog(version = 3): OaTemplateCatalog {
  const reimbursement = reimbursementSchema()
  const travel = travelSchema()
  return {
    configVersion: version,
    processCode: reimbursement.processCode,
    templateName: reimbursement.templateName,
    schemaFingerprint: reimbursement.schemaFingerprint,
    confirmedSchemaFingerprint: reimbursement.schemaFingerprint,
    compatibilityStatus: 'COMPATIBLE',
    isSubmissionReady: true,
    requiresConfirmation: false,
    reimbursement: {
      processCode: reimbursement.processCode,
      schema: reimbursement,
      logicalFields: reimbursementFields,
      mappings: reimbursementMappings,
    },
    travelProfiles: [{
      profileKey: 'business',
      displayName: '商务出差',
      processCode: travel.processCode,
      schema: travel,
      logicalFields: travelFields,
      mappings: { ...travelMappings },
      travelTypeOption: businessOption,
      confirmedSchemaFingerprint: travel.schemaFingerprint,
      schemaFingerprint: travel.schemaFingerprint,
    }],
    allowedTravelProcessCodes: [travel.processCode],
    lastCheckedAt: '2026-09-04T01:00:00Z',
    confirmedAt: '2026-09-04T01:00:00Z',
    updatedAt: '2026-09-04T01:00:00Z',
  }
}

function inspection(
  compatibilityStatus: OaTemplateCatalogInspection['compatibilityStatus'] = 'COMPATIBLE',
  configuredConfigVersion = 3,
): OaTemplateCatalogInspection {
  const stored = catalog()
  return {
    configured: true,
    compatibilityStatus,
    requiresConfirmation: compatibilityStatus !== 'COMPATIBLE',
    isSubmissionReady: compatibilityStatus === 'COMPATIBLE',
    configuredConfigVersion,
    reimbursement: {
      ...stored.reimbursement,
      confirmedSchemaFingerprint: stored.confirmedSchemaFingerprint,
    },
    travelProfiles: stored.travelProfiles,
  }
}

function findButton(wrapper: Pick<ReturnType<typeof mount>, 'findAll'>, text: string) {
  return wrapper.findAll('button').find((button) => button.text().trim() === text)
}

function mountSettingsPage(mobile: boolean, attachTo?: HTMLElement) {
  const pinia = createPinia()
  useAuthStore(pinia).session = {
    user: { userId: 'synthetic-admin', name: '合成管理员' },
    departments: [], selectedDepartment: null, csrfToken: 'synthetic-csrf', isAdmin: true,
  }
  return mount(SettingsAdminView, {
    props: { mobile },
    attachTo,
    global: {
      plugins: [pinia, ElementPlus],
      stubs: {
        RouterLink: true, ReceiptKeywordSettingsCard: true,
        ExpenseSettingsCards: { template: '<slot name="before-subsidy" />' },
        AttendanceCalendarSettingsCard: true, SubmissionRecoveryCard: true,
        ApprovalDiagnosticsCard: true, ReceiptDiagnosticsCard: true,
      },
    },
  })
}

async function changeSelect(
  wrapper: Pick<ReturnType<typeof mount>, 'findAllComponents'>,
  selectIndex: number,
  value: string,
): Promise<void> {
  const select = wrapper.findAllComponents(ElSelect)[selectIndex]
  expect(select, `missing select at index ${selectIndex}`).toBeTruthy()
  select!.vm.$emit('update:modelValue', value)
  select!.vm.$emit('change', value)
  await flushPromises()
}

describe('OA template configuration', () => {
  it('accepts process codes up to 128 characters and rejects blanks and invalid characters', () => {
    const code = 'Proc_1-'.padEnd(128, 'a')
    expect(isValidProcessCode(code)).toBe(true)
    for (const invalid of ['', 'PROC A', 'PROC/1', code + 'a']) expect(isValidProcessCode(invalid)).toBe(false)
  })

  it('preserves explicit optional omissions and avoids guessing company or budget from a single unrelated label', () => {
    const schema = reimbursementSchema()
    for (const component of schema.components) {
      if (['company', 'budgetCode'].some(key => component.compatibleLogicalFields.includes(key))) {
        component.label = '其他选项'
      }
    }
    const fields = reimbursementFields.map(field => field.key === 'description' ? { ...field, required: false } : field)
    const mappings = usableMappings(schema, fields, { description: '' }, { description: reimbursementMappings.description! })
    expect(mappings).toMatchObject({ company: '', budgetCode: '', description: '', startDate: reimbursementMappings.startDate })
  })
})

describe('OaTemplateSettingsCard', () => {
  afterEach(() => vi.restoreAllMocks())

  beforeEach(() => {
    vi.resetAllMocks()
    window.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.mocked(getOaTemplateCatalog).mockResolvedValue({
      configured: true,
      configVersion: 3,
      compatibilityStatus: 'COMPATIBLE',
      isSubmissionReady: true,
      requiresConfirmation: false,
      catalog: catalog(),
    })
    vi.mocked(inspectOaTemplateCatalog).mockResolvedValue(inspection())
    vi.mocked(confirmOaTemplateCatalog).mockResolvedValue(catalog(4))
  })

  it.each([false, true])('focuses the invalid template field after inspection is requested (mobile=%s)', async mobile => {
    const page = mountSettingsPage(mobile, document.body)
    try {
      await flushPromises()
      const reimbursement = page.get<HTMLInputElement>('input[aria-label="报销 processCode"]')
      const travel = page.get<HTMLInputElement>('input[aria-label="出差模板 1 profileKey"]')
      const inspect = findButton(page, '读取并检查模板')!
      const inspectButton = inspect.element as HTMLButtonElement
      for (const field of [reimbursement, travel]) {
        const value = field.element.value
        const formItem = field.element.closest<HTMLElement>('.el-form-item')!
        const scroll = vi.fn()
        formItem.scrollIntoView = scroll
        await field.setValue('')
        inspectButton.focus()
        await inspect.trigger('click')
        await flushPromises()

        expect(inspectOaTemplateCatalog).not.toHaveBeenCalled()
        const explanation = formItem.querySelector('.el-form-item__error')
        expect(explanation?.textContent).toContain('只能包含')
        expect(field.attributes('aria-invalid')).toBe('true')
        expect(field.attributes('aria-describedby')).toBe(explanation?.id)
        expect(document.activeElement).toBe(field.element)
        expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: 'center', behavior: 'instant' })
        await field.setValue(value)
        expect(field.attributes('aria-describedby')).toBeUndefined()
      }
    } finally {
      page.unmount()
    }
  })

  it.each([false, true])('shows the ready reimbursement template in a disclosure (mobile=%s)', async (mobile) => {
    const page = mountSettingsPage(mobile)
    await flushPromises()

    const disclosure = page.get<HTMLDetailsElement>('.oa-reimbursement-disclosure')
    expect(disclosure.element.open).toBe(false)
    const summary = disclosure.get('summary')
    expect(summary.text()).toContain('差旅费报销申请')
    expect(summary.text()).toContain('检查通过')
    expect(page.find('.oa-template-read-result .el-alert--success').exists()).toBe(false)
    await summary.trigger('click')
    expect(disclosure.element.open).toBe(true)
    expect(disclosure.get('.oa-reimbursement-disclosure__content').text()).toContain('processCode')
    expect(page.find('.oa-template-schema-summary details').exists()).toBe(false)
    expect(page.findAll('.oa-template-schema-summary code').map(code => code.text()))
      .toEqual([reimbursementSchema().schemaFingerprint, travelSchema().schemaFingerprint])
    page.unmount()
  })

  it.each([false, true])('switches travel category mapping modes without changing the fixed selection, mobile=%s', async mobile => {
    const page = mountSettingsPage(mobile)
    try {
      await flushPromises()
      expect(page.text()).not.toContain('可为整个模板设置固定类别')
      const modes = page.get('.travel-type-mode').findAll<HTMLInputElement>('input[type="radio"]')
      const fixed = () => page.find('[aria-label$="对应的报销出差类别"]')
      expect(modes[0]!.element.checked).toBe(true)
      expect(fixed().exists()).toBe(true)
      await modes[1]!.setValue()
      expect(fixed().exists()).toBe(false)
      await modes[0]!.setValue()
      expect(fixed().exists()).toBe(true)
    } finally { page.unmount() }
  })

  it('explains compatible full-fingerprint changes without requesting remapping', async () => {
    const saved = catalog()
    saved.schemaFingerprint = 'c'.repeat(64)
    saved.reimbursement.schema.schemaFingerprint = saved.schemaFingerprint
    saved.travelProfiles[0]!.schemaFingerprint = 'd'.repeat(64)
    saved.travelProfiles[0]!.schema.schemaFingerprint = 'd'.repeat(64)
    vi.mocked(getOaTemplateCatalog).mockResolvedValue({
      configured: true,
      configVersion: 3,
      compatibilityStatus: 'COMPATIBLE',
      isSubmissionReady: true,
      requiresConfirmation: false,
      catalog: saved,
    })

    const wrapper = mount(OaTemplateSettingsCard, {
      global: { plugins: [ElementPlus] },
    })
    await flushPromises()

    expect(wrapper.find('.oa-template-schema-summary details').exists()).toBe(false)
    expect(wrapper.text()).toContain('当前指纹')
    expect(wrapper.text()).toContain('已确认指纹')
    expect(wrapper.text()).toContain('仅发布时间或选项发生兼容更新')
    expect(wrapper.text()).toContain('兼容更新已自动同步')
    wrapper.unmount()
  })

  it('inspects all template headers and saves one version-checked catalog', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const pendingInspection = deferred<OaTemplateCatalogInspection>()
    const pendingSave = deferred<OaTemplateCatalog>()
    vi.mocked(inspectOaTemplateCatalog).mockReturnValueOnce(pendingInspection.promise)
    vi.mocked(confirmOaTemplateCatalog).mockReturnValueOnce(pendingSave.promise)
    const wrapper = mount(OaTemplateSettingsCard, {
      global: { plugins: [ElementPlus] },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('目录版本 3')
    expect(wrapper.text()).toContain('差旅费报销申请')
    expect(wrapper.text()).toContain('商务出差')
    await findButton(wrapper, '读取并检查模板')!.trigger('click')
    await flushPromises()

    const result = wrapper.get('[aria-label="模板读取结果"]')
    expect(result.attributes('aria-busy')).toBe('true')
    expect(result.find('.el-loading-mask').exists()).toBe(true)
    const summaries = wrapper.findAll('.oa-template-schema-summary')
    expect(summaries).toHaveLength(2)
    for (const summary of summaries) {
      expect(summary.attributes('aria-busy')).toBe('true')
      expect(summary.find('.el-loading-mask').exists()).toBe(true)
    }
    expect(wrapper.find(':scope > .el-loading-mask').exists()).toBe(false)

    expect(inspectOaTemplateCatalog).toHaveBeenCalledWith({
      reimbursementProcessCode: 'PROC-REIMBURSEMENT',
      travelProfiles: [{
        profileKey: 'business',
        displayName: '商务出差',
        processCode: 'PROC-TRAVEL',
      }],
    })
    pendingInspection.resolve(inspection())
    await flushPromises()
    const save = findButton(wrapper, '保存差旅模板目录')!
    await save.trigger('click')
    await flushPromises()

    expect(save.classes()).toContain('is-loading')
    expect(result.attributes('aria-busy')).toBe('false')
    for (const summary of summaries) expect(summary.attributes('aria-busy')).toBe('false')
    expect(wrapper.find(':scope > .el-loading-mask').exists()).toBe(false)

    expect(confirm).toHaveBeenCalledOnce()
    expect(confirmOaTemplateCatalog).toHaveBeenCalledOnce()
    expect(confirmOaTemplateCatalog).toHaveBeenCalledWith({
      expectedConfigVersion: 3,
      reimbursement: {
        processCode: 'PROC-REIMBURSEMENT',
        schemaFingerprint: 'a'.repeat(64),
        mappings: reimbursementMappings,
      },
      travelProfiles: [{
        profileKey: 'business',
        displayName: '商务出差',
        processCode: 'PROC-TRAVEL',
        schemaFingerprint: 'b'.repeat(64),
        mappings: travelMappings,
        travelTypeOption: businessOption,
      }],
    })
    pendingSave.resolve(catalog(4))
    await flushPromises()
    expect(wrapper.text()).toContain('目录版本 4')
    confirm.mockRestore()
    wrapper.unmount()
  })

  it.each(
    [false, true].flatMap(mobile => [false, true].map(fixed => ({ mobile, fixed }))),
  )('keeps the chosen category mode through inspection and save, fixed=$fixed mobile=$mobile', async ({ mobile, fixed }) => {
    const saved = catalog()
    const profile = saved.travelProfiles[0]!
    profile.logicalFields = [...profile.logicalFields, { key: 'travelType', label: '出差类别', supportedComponentTypes: ['DDSelectField'] }]
    profile.schema.components.push(component('source-type', 'DDSelectField', '出差类别', 'travelType', [businessOption, internalOption]))
    profile.mappings.travelType = 'source-type'
    profile.travelTypeMappings = { BUSINESS: businessOption, INTERNAL: internalOption }
    vi.mocked(getOaTemplateCatalog).mockResolvedValue({ configured: true, configVersion: 3, compatibilityStatus: 'COMPATIBLE', isSubmissionReady: true, requiresConfirmation: false, catalog: saved })
    vi.mocked(inspectOaTemplateCatalog).mockResolvedValue({ ...inspection(), travelProfiles: [profile] })
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const page = mountSettingsPage(mobile)
    const wrapper = page.getComponent(OaTemplateSettingsCard)
    await flushPromises()
    expect(wrapper.text()).toContain('商务出差 → 报销类别')
    if (fixed) await wrapper.get('.travel-type-mode input[type="radio"]').setValue()
    await findButton(wrapper, '读取并检查模板')!.trigger('click')
    await flushPromises()
    expect(wrapper.get<HTMLInputElement>('.travel-type-mode input[type="radio"]').element.checked).toBe(fixed)
    await findButton(wrapper, '保存差旅模板目录')!.trigger('click')
    await flushPromises()
    const sent = vi.mocked(confirmOaTemplateCatalog).mock.calls[0]![0].travelProfiles[0]!
    expect(sent.travelTypeOption).toEqual(businessOption)
    expect(sent.mappings.travelType).toBe(fixed ? undefined : 'source-type')
    expect(sent.travelTypeMappings).toEqual(fixed ? undefined : profile.travelTypeMappings)
    confirm.mockRestore()
    page.unmount()
  })

  it('uses refreshed category mappings when a changed template invalidates stored option identities', async () => {
    const saved = catalog()
    const savedProfile = saved.travelProfiles[0]!
    savedProfile.logicalFields = [
      ...savedProfile.logicalFields,
      { key: 'travelType', label: '出差类别', supportedComponentTypes: ['DDSelectField'] },
    ]
    savedProfile.schema.components.push(component(
      'source-type',
      'DDSelectField',
      '出差类别',
      'travelType',
      [businessOption],
    ))
    savedProfile.mappings.travelType = 'source-type'
    savedProfile.travelTypeMappings = { BUSINESS: businessOption }

    const refreshedTarget = { ...businessOption, key: 'option_1_refreshed' }
    const refreshed = inspection('DRIFTED')
    refreshed.reimbursement.schema = reimbursementSchema('c'.repeat(64))
    refreshed.reimbursement.schema.components = refreshed.reimbursement.schema.components.map(
      (item) => item.componentId === 'travelType-id'
        ? { ...item, options: [refreshedTarget, internalOption] }
        : item,
    )
    const refreshedProfile = {
      ...savedProfile,
      schema: travelSchema('d'.repeat(64)),
      confirmedSchemaFingerprint: savedProfile.schemaFingerprint,
      travelTypeMappings: { BUSINESS: refreshedTarget },
    }
    refreshedProfile.schema.components.push(component(
      'source-type',
      'DDSelectField',
      '出差类别',
      'travelType',
      [businessOption],
    ))
    refreshed.travelProfiles = [refreshedProfile]

    vi.mocked(getOaTemplateCatalog).mockResolvedValue({
      configured: true,
      configVersion: 3,
      compatibilityStatus: 'COMPATIBLE',
      isSubmissionReady: true,
      requiresConfirmation: false,
      catalog: saved,
    })
    vi.mocked(inspectOaTemplateCatalog).mockResolvedValue(refreshed)
    const wrapper = mount(OaTemplateSettingsCard, { global: { plugins: [ElementPlus] } })
    await flushPromises()

    await findButton(wrapper, '读取并检查模板')!.trigger('click')
    await flushPromises()

    expect((findButton(wrapper, '保存差旅模板目录')!.element as HTMLButtonElement).disabled)
      .toBe(false)
    wrapper.unmount()
  })

  it('surfaces schema drift and requires a fresh confirmation', async () => {
    vi.mocked(inspectOaTemplateCatalog).mockResolvedValue(inspection('DRIFTED'))
    const wrapper = mount(OaTemplateSettingsCard, {
      global: { plugins: [ElementPlus] },
    })
    await flushPromises()

    await findButton(wrapper, '读取并检查模板')!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('结构已变化')
    expect(wrapper.text()).toContain('请检查映射和选项后重新确认')
    wrapper.unmount()
  })

  it('surfaces a changed template catalog with the aggregate status name', async () => {
    vi.mocked(inspectOaTemplateCatalog).mockResolvedValue(inspection('CATALOG_CHANGED'))
    const wrapper = mount(OaTemplateSettingsCard, {
      global: { plugins: [ElementPlus] },
    })
    await flushPromises()

    await findButton(wrapper, '读取并检查模板')!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('模板目录已变化')
    expect(wrapper.text()).toContain('请重新检查全部字段并确认')
    wrapper.unmount()
  })

  it.each([
    {
      name: '关联审批字段',
      selectIndex: 8,
      value: 'relatedApprovals-alternative-id',
    },
    {
      name: '出差日期字段',
      selectIndex: 10,
      value: 'travel-startDate-alternative-id',
    },
    {
      name: '出差类别精确选项',
      selectIndex: 12,
      value: JSON.stringify([
        internalOption.value,
        internalOption.label,
        internalOption.key,
      ]),
    },
  ])('requires a fresh inspection after changing $name', async ({ selectIndex, value }) => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const wrapper = mount(OaTemplateSettingsCard, {
      global: { plugins: [ElementPlus] },
    })
    await flushPromises()
    await findButton(wrapper, '读取并检查模板')!.trigger('click')
    await flushPromises()

    await changeSelect(wrapper, selectIndex, value)

    expect((findButton(wrapper, '保存差旅模板目录')!.element as HTMLButtonElement).disabled)
      .toBe(true)
    expect(confirmOaTemplateCatalog).not.toHaveBeenCalled()

    await findButton(wrapper, '读取并检查模板')!.trigger('click')
    await flushPromises()
    expect((findButton(wrapper, '保存差旅模板目录')!.element as HTMLButtonElement).disabled)
      .toBe(false)

    await findButton(wrapper, '保存差旅模板目录')!.trigger('click')
    await flushPromises()
    expect(confirmOaTemplateCatalog).toHaveBeenCalledOnce()
    const payload = vi.mocked(confirmOaTemplateCatalog).mock.calls[0]![0]
    if (selectIndex === 8) {
      expect(payload.reimbursement.mappings.relatedApprovals).toBe(value)
    } else if (selectIndex === 10) {
      expect(payload.travelProfiles[0]!.mappings.startDate).toBe(value)
    } else {
      expect(payload.travelProfiles[0]!.travelTypeOption).toEqual(internalOption)
    }
    confirm.mockRestore()
    wrapper.unmount()
  })

  it('repairs an unreadable configured catalog with the top-level CAS version', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    vi.mocked(getOaTemplateCatalog).mockResolvedValue({
      configured: true,
      configVersion: 7,
      compatibilityStatus: 'DRIFTED',
      isSubmissionReady: false,
      requiresConfirmation: true,
      catalog: null,
    })
    vi.mocked(inspectOaTemplateCatalog).mockResolvedValue(inspection('DRIFTED', 7))
    vi.mocked(confirmOaTemplateCatalog).mockResolvedValue(catalog(8))
    const wrapper = mount(OaTemplateSettingsCard, {
      global: { plugins: [ElementPlus] },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('目录版本 7')
    expect(wrapper.text()).toContain('已保存的目录当前无法读取')
    await wrapper.find('input[aria-label="报销 processCode"]')
      .setValue('PROC-REIMBURSEMENT')
    await wrapper.find('input[aria-label="出差模板 1 profileKey"]')
      .setValue('business')
    await wrapper.find('input[aria-label="出差模板 1 显示名称"]')
      .setValue('商务出差')
    await wrapper.find('input[aria-label="出差模板 1 processCode"]')
      .setValue('PROC-TRAVEL')
    await findButton(wrapper, '读取并检查模板')!.trigger('click')
    await flushPromises()
    await findButton(wrapper, '保存差旅模板目录')!.trigger('click')
    await flushPromises()

    expect(confirmOaTemplateCatalog).toHaveBeenCalledWith(
      expect.objectContaining({ expectedConfigVersion: 7 }),
    )
    expect(wrapper.text()).toContain('目录版本 8')
    confirm.mockRestore()
    wrapper.unmount()
  })

  it.each([false, true])('maps the employee and department fields used in delegated OA, mobile=%s', async (mobile) => {
    const inspected = inspection()
    const identityFields: OaLogicalField[] = [
      { key: 'reimbursementEmployee', label: '报销人', supportedComponentTypes: ['TextField'], required: false },
      { key: 'reimbursementDepartment', label: '报销部门', supportedComponentTypes: ['TextField'], required: false },
    ]
    inspected.reimbursement.logicalFields = [...reimbursementFields, ...identityFields]
    inspected.reimbursement.schema.components.push(
      component('employee-id', 'TextField', '报销人', 'reimbursementEmployee', [], false),
      component('department-id', 'TextField', '归属部门', 'reimbursementDepartment', [], false),
    )
    vi.mocked(inspectOaTemplateCatalog).mockResolvedValue(inspected)
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const page = mountSettingsPage(mobile)
    try {
      await flushPromises()
      await findButton(page, '读取并检查模板')!.trigger('click')
      await flushPromises()
      const selects = page.findAllComponents(ElSelect)
      const [employee, department] = selects.slice(reimbursementFields.length)
      expect(employee?.props('modelValue')).toBe('employee-id')
      expect(department?.props('modelValue')).toBe('')
      expect(findButton(page, '保存差旅模板目录')?.attributes('disabled')).toBeUndefined()
      await changeSelect(page, reimbursementFields.length + 1, 'department-id')
      await findButton(page, '读取并检查模板')!.trigger('click')
      await flushPromises()
      await findButton(page, '保存差旅模板目录')!.trigger('click')
      await flushPromises()
      expect(confirmOaTemplateCatalog).toHaveBeenCalledWith(expect.objectContaining({
        reimbursement: expect.objectContaining({
          mappings: {
            ...reimbursementMappings,
            reimbursementEmployee: 'employee-id',
            reimbursementDepartment: 'department-id',
          },
        }),
      }))
    } finally {
      page.unmount()
    }
  })

  it.each(
    [false, true].flatMap(mobile => ['inspect', 'save'].map(stage => ({ mobile, stage }))),
  )('preserves conflicting mappings on $stage until an explicit successful reload, mobile=$mobile', async ({ mobile, stage }) => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    if (stage === 'inspect') vi.mocked(inspectOaTemplateCatalog).mockResolvedValueOnce(inspection('COMPATIBLE', 4))
    vi.mocked(confirmOaTemplateCatalog).mockRejectedValue({
      isAxiosError: true,
      response: {
        status: 409,
        data: {
          error: {
            code: 'OA_TEMPLATE_CONFIGURATION_CHANGED',
            message: '审批模板目录刚刚被其他管理员更新，请重试',
          },
        },
      },
    })
    vi.mocked(getOaTemplateCatalog)
      .mockResolvedValueOnce({
        configured: true,
        configVersion: 3,
        compatibilityStatus: 'COMPATIBLE',
        isSubmissionReady: true,
        requiresConfirmation: false,
        catalog: catalog(),
      })
      .mockRejectedValueOnce(new Error('synthetic reload failure'))
      .mockResolvedValueOnce({
        configured: true,
        configVersion: 4,
        compatibilityStatus: 'COMPATIBLE',
        isSubmissionReady: true,
        requiresConfirmation: false,
        catalog: catalog(4),
      })
    const page = mountSettingsPage(mobile)
    const wrapper = page.getComponent(OaTemplateSettingsCard)
    await flushPromises()
    await changeSelect(wrapper, reimbursementFields.length, 'travel-startDate-alternative-id')
    await findButton(wrapper, '读取并检查模板')!.trigger('click')
    await flushPromises()
    await findButton(wrapper, '保存差旅模板目录')!.trigger('click')
    await flushPromises()

    expect(confirmOaTemplateCatalog).toHaveBeenCalledTimes(stage === 'inspect' ? 0 : 1)
    expect(getOaTemplateCatalog).toHaveBeenCalledOnce()
    expect(wrapper.findAllComponents(ElSelect)[reimbursementFields.length]!.props('modelValue'))
      .toBe('travel-startDate-alternative-id')
    expect(wrapper.text()).toContain('本页修改已保留')
    expect(findButton(wrapper, '保存差旅模板目录')!.element.disabled).toBe(true)

    confirm.mockRejectedValueOnce('cancel')
    await findButton(wrapper, '重新加载目录')!.trigger('click')
    await flushPromises()
    expect(getOaTemplateCatalog).toHaveBeenCalledOnce()

    await findButton(wrapper, '重新加载目录')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('本页修改已保留')
    expect(wrapper.findAllComponents(ElSelect)[reimbursementFields.length]!.props('modelValue'))
      .toBe('travel-startDate-alternative-id')

    await findButton(wrapper, '重新加载目录')!.trigger('click')
    await flushPromises()
    expect(getOaTemplateCatalog).toHaveBeenCalledTimes(3)
    expect(wrapper.text()).toContain('目录版本 4')
    expect(wrapper.findAllComponents(ElSelect)[reimbursementFields.length]!.props('modelValue'))
      .toBe('travel-startDate-id')
    expect(wrapper.text()).not.toContain('本页修改已保留')
    vi.mocked(inspectOaTemplateCatalog).mockResolvedValue(inspection('COMPATIBLE', 4))
    await findButton(wrapper, '读取并检查模板')!.trigger('click')
    await flushPromises()
    expect(findButton(wrapper, '保存差旅模板目录')!.element.disabled).toBe(false)
    confirm.mockRestore()
    page.unmount()
  })

  it.each([false, true])('allows saving again after a cancelled confirmation or schema recheck, mobile=%s', async (mobile) => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel').mockResolvedValue({} as never)
    const page = mountSettingsPage(mobile)
    const card = page.getComponent(OaTemplateSettingsCard)
    try {
      await flushPromises()
      await findButton(card, '读取并检查模板')!.trigger('click')
      await flushPromises()
      await findButton(card, '保存差旅模板目录')!.trigger('click')
      await flushPromises()
      expect(confirmOaTemplateCatalog).not.toHaveBeenCalled()
      expect(card.get<HTMLInputElement>('input[aria-label="报销 processCode"]').element.disabled).toBe(false)
      expect(findButton(card, '保存差旅模板目录')!.element.disabled).toBe(false)

      vi.mocked(confirmOaTemplateCatalog).mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 409, data: { error: { code: 'OA_TEMPLATE_SCHEMA_CHANGED' } } },
      })
      await findButton(card, '保存差旅模板目录')!.trigger('click')
      await flushPromises()
      expect(inspectOaTemplateCatalog).toHaveBeenCalledTimes(2)
      expect(card.get<HTMLInputElement>('input[aria-label="报销 processCode"]').element.disabled).toBe(false)
      expect(findButton(card, '保存差旅模板目录')!.element.disabled).toBe(false)
      await findButton(card, '保存差旅模板目录')!.trigger('click')
      await flushPromises()
      expect(confirmOaTemplateCatalog).toHaveBeenCalledTimes(2)
      expect(card.text()).toContain('目录版本 4')
    } finally {
      confirm.mockRestore()
      page.unmount()
    }
  })

  it.each([false, true])('disables editing during inspection and save but preserves a queued input event, mobile=%s', async (mobile) => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    let finishInspection!: (value: OaTemplateCatalogInspection) => void
    let finishSave!: (value: OaTemplateCatalog) => void
    vi.mocked(inspectOaTemplateCatalog).mockReturnValueOnce(new Promise(resolve => { finishInspection = resolve }))
    vi.mocked(confirmOaTemplateCatalog).mockReturnValueOnce(new Promise(resolve => { finishSave = resolve }))
    const page = mountSettingsPage(mobile)
    const card = page.getComponent(OaTemplateSettingsCard)
    try {
      await flushPromises()
      await findButton(card, '读取并检查模板')!.trigger('click')
      await flushPromises()
      expect(card.get<HTMLInputElement>('input[aria-label="报销 processCode"]').element.disabled).toBe(true)
      finishInspection(inspection())
      await flushPromises()
      expect(card.get<HTMLInputElement>('input[aria-label="报销 processCode"]').element.disabled).toBe(false)
      await findButton(card, '保存差旅模板目录')!.trigger('click')
      await flushPromises()
      expect(card.findAll('input').every(input => input.element.disabled)).toBe(true)
      // An input event queued before the controls were disabled must survive.
      card.findAllComponents(ElInput)[0]!.vm.$emit('update:modelValue', 'PROC-NEW-UNSAVED')
      card.findAllComponents(ElInput)[0]!.vm.$emit('input', 'PROC-NEW-UNSAVED')
      await flushPromises()
      finishSave(catalog(4))
      await flushPromises()
      expect(card.get<HTMLInputElement>('input[aria-label="报销 processCode"]').element.value).toBe('PROC-NEW-UNSAVED')
      expect(card.get<HTMLInputElement>('input[aria-label="报销 processCode"]').element.disabled).toBe(false)
      expect(card.text()).toContain('目录版本 4')
      expect(card.text()).toContain('本页还有后续修改')
      expect(findButton(card, '保存差旅模板目录')!.element.disabled).toBe(true)
      expect(confirmOaTemplateCatalog).toHaveBeenCalledOnce()
    } finally {
      confirm.mockRestore()
      page.unmount()
    }
  })
})
