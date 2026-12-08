import { shortNotice } from '@/utils/shortNotice'
import ElementPlus, { ElMessageBox } from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, ref } from 'vue'

import {
  deleteReimbursementDraftFile,
  clearReimbursementDraftFiles,
  getReimbursementDraft,
  getReimbursementFileContent,
  getReimbursementPdfPreviewPage,
  listReimbursementDraftFiles,
  recognizeReimbursementDraftFile,
  updateReimbursementDraft,
  updateReimbursementDraftFile,
  uploadReimbursementDraftFile,
} from '@/api/reimbursements'
import { logout as logoutRequest } from '@/api/auth'
import { ReportedApiError } from '@/api/errors'
import ActionableAlert from '@/components/ActionableAlert.vue'
import { useExpenseStore } from '@/stores/expense'
import { useAuthStore } from '@/stores/auth'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { OcrReceiptCandidate, ItineraryOcrResult } from '@/types/receipts'
import { receiptOcrResult } from '@/types/reimbursements'
import type {
  ReimbursementDraft,
  ReimbursementDraftFile,
} from '@/types/reimbursements'
import ExpenseItemsCard from './ExpenseItemsCard.vue'

const editorItineraryLabel = '对应行程单（必填）'

vi.mock('@/api/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/auth')>()
  return { ...actual, logout: vi.fn() }
})

vi.mock('@/api/reimbursements', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/reimbursements')>()
  return {
    ...actual,
    deleteReimbursementDraftFile: vi.fn(),
    clearReimbursementDraftFiles: vi.fn(),
    getReimbursementDraft: vi.fn(),
    getReimbursementFileContent: vi.fn(),
    getReimbursementPdfPreviewPage: vi.fn(),
    listReimbursementDraftFiles: vi.fn(),
    recognizeReimbursementDraftFile: vi.fn(),
    updateReimbursementDraft: vi.fn(),
    updateReimbursementDraftFile: vi.fn(),
    uploadReimbursementDraftFile: vi.fn(),
  }
})

function draft(revision = 1, id = 'draft-1'): ReimbursementDraft {
  return {
    id,
    status: 'DRAFT',
    revision,
    department: { id: '100', name: '测试部门' },
    templateConfigVersion: 3,
    relatedApprovalCount: 0,
    expiresAt: '2026-10-04T00:00:00Z',
    createdAt: '2026-09-04T00:00:00Z',
    updatedAt: '2026-09-04T00:01:00Z',
    lockedAt: null,
    template: {
      processCode: 'PROC-REIMBURSEMENT',
      configVersion: 3,
      schemaFingerprint: 'a'.repeat(64),
    },
    input: {
      ocrDispositionVersion: 1,
      companyValue: '北京',
      budgetCodeValue: 'DEMO-001',
      project: { mode: 'manual', text: '测试项目' },
      trip: null,
      items: [],
      dismissedOcrFileIds: [],
    },
    totals: {
      expenseTotal: '0.00',
      subsidyTotal: '0.00',
      totalAmount: '0.00',
      receiptCount: 0,
      uppercaseAmount: '零元整',
      subsidy: null,
    },
    relatedApprovals: [],
    relatedApprovalSummary: null,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function serverFile(
  id: string,
  name: string,
  role: ReimbursementDraftFile['role'],
  overrides: Partial<ReimbursementDraftFile> = {},
): ReimbursementDraftFile {
  return {
    id,
    name,
    role,
    attachmentKind: 'other',
    sortOrder: Number(id.replace(/\D/g, '')) || 0,
    status: 'ACTIVE',
    mediaType: name.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
    sizeBytes: 7,
    ocrStatus: 'NOT_REQUESTED',
    ocrResult: null,
    ...overrides,
  }
}

function recognizedFile(
  id: string,
  name: string,
  amount = '454.00',
): ReimbursementDraftFile & { ocrResult: OcrReceiptCandidate } {
  return { ...serverFile(id, name, 'EXPENSE_SOURCE'),
    ocrStatus: 'COMPLETE',
    ocrResult: {
      fileId: id,
      type: 'train',
      categoryId: 'rail_fare',
      categoryName: '火车票',
      date: '2026-09-01',
      description: `${name} 的行程`,
      amount,
      receiptCount: 1,
      source: 'ocr',
      confidence: '0.93',
      warnings: [],
      status: 'recognized',
      error: null,
    },
  }
}

function selectFiles(wrapper: ReturnType<typeof mount>, testId: string, files: File[]) {
  const input = wrapper.get<HTMLInputElement>(`[data-testid="${testId}"]`)
  Object.defineProperty(input.element, 'files', { configurable: true, value: files })
  return input.trigger('change')
}

function materialEditor(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '编辑')!
}

async function unlinkMaterial(wrapper: ReturnType<typeof mount>, button: ReturnType<ReturnType<typeof mount>['get']>) {
  await button.trigger('click')
  await flushPromises()
  await materialEditor(wrapper).findAll('button').find(action => action.text() === '解除本笔关联')!.trigger('click')
  await flushPromises()
}

function proofPicker(wrapper: ReturnType<typeof mount>, label = '付款凭证') {
  return wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === `关联${label}`)!
}

async function openProofPicker(wrapper: ReturnType<typeof mount>, label = '付款凭证', index = 0) {
  await wrapper.findAll('button').filter(button => button.text() === `关联${label}`)[index]!.trigger('click')
  return proofPicker(wrapper, label)
}

async function confirmProofSelection(wrapper: ReturnType<typeof mount>, ids: string[], label = '付款凭证') {
  await flushPromises()
  const picker = proofPicker(wrapper, label)
  picker.findComponent({ name: 'ElCheckboxGroup' }).vm.$emit('update:modelValue', ids)
  await flushPromises()
  await picker.findAll('button').find(button => button.text() === '确认关联')!.trigger('click')
  await flushPromises()
}

function recognizedItinerary(id = 'proof-1'): ReimbursementDraftFile {
  const ocrResult: ItineraryOcrResult = {
    fileId: id, version: 2, kind: 'itinerary', status: 'recognized', source: 'pdf_text',
    pageCount: 1, processedPageCount: 1, complete: true, warnings: [], error: null,
    summary: { currency: 'CNY', amount: '60.00', startDate: '2026-09-01', endDate: '2026-09-01', invoiceNumbers: ['INV-001'], orderNumbers: [] },
    trips: [{ page: 1, row: 1, date: '2026-09-01', amount: '60.00', origin: '合肥机场', destination: '滨湖酒店', invoiceNumbers: [], orderNumbers: [] }],
  }
  return serverFile(id, '行程.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary', ocrStatus: 'COMPLETE', ocrResult })
}

function taxiInvoice(): ReimbursementDraftFile & { ocrResult: OcrReceiptCandidate } {
  const file = recognizedFile('invoice-1', '打车发票.pdf', '60.00')
  Object.assign(file.ocrResult, { categoryId: 'local_transport', type: 'ride_hailing', transportType: 'ride_hailing', invoiceNumbers: ['INV-001'], requiresItinerary: true })
  return file
}

describe('ExpenseItemsCard durable files', () => {
  let pinia: ReturnType<typeof createPinia>

  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
    vi.clearAllMocks()
    vi.mocked(logoutRequest).mockResolvedValue()
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async draftId => {
      const drafts = useReimbursementDraftStore()
      return { draftId, revision: drafts.currentDraft?.revision ?? 0, items: [...drafts.files] }
    })
    window.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const interactionOrders = [
    ['amount', 'category', 'payment'], ['amount', 'payment', 'category'],
    ['category', 'amount', 'payment'], ['category', 'payment', 'amount'],
    ['payment', 'amount', 'category'], ['payment', 'category', 'amount'],
  ] as const

  it.each(([false, true] as const).flatMap(mobile =>
    (['travel', 'general'] as const).flatMap(kind => interactionOrders.map(order => ({
      mobile, kind, order, sequence: order.join(' → '),
    }))),
  ))('preserves row identity and shared proofs through $sequence, cancel, and delete ($kind, mobile=$mobile)', async ({ mobile, kind, order }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = kind
    drafts.currentDraft = { ...draft(), kind }
    drafts.reimbursementOptions = {
      templateConfigVersion: 3, reimbursementProcessCode: 'PROC-SYNTHETIC',
      companyOptions: [], budgetCodeOptions: [], travelProfiles: [],
      subjectOptions: [
        { value: 'synthetic-office', label: '办公费', key: null, categoryId: 'office' },
        { value: 'synthetic-hotel', label: '住宿费', key: null, categoryId: 'lodging' },
      ],
    }
    expense.categories = [
      { id: 'office', name: '办公费', order: 1, manualSelectable: true },
      { id: 'lodging', name: '住宿费', order: 2, manualSelectable: true },
    ]
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const payment = serverFile('sequence-payment', '合成付款.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    const hotel = serverFile('sequence-hotel', '合成住宿.png', 'ATTACHMENT_ONLY', { attachmentKind: 'hotel_bill' })
    drafts.files = [payment, hotel]
    expense.items = [
      { id: 'sequence-main', category: 'office', source: 'manual',
        ...(kind === 'general' ? { subjectValue: 'synthetic-office' } : {}),
        date: '2026-09-01', displayDate: '9月1日', description: '合成主费用', amount: '600.00', receiptCount: 1 },
      { id: 'sequence-control', category: 'office', source: 'manual',
        ...(kind === 'general' ? { subjectValue: 'synthetic-office' } : {}),
        date: '2026-09-02', displayDate: '9月2日', description: '合成对照费用', amount: '800.00', receiptCount: 1,
        paymentProofFileIds: [payment.id] },
    ]
    const control = JSON.parse(JSON.stringify(expense.buildDraftExpenseItems()[1]!))
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const main = () => wrapper.findAll(mobile ? '.expense-mobile-card' : '.el-table__row')
        .find(row => row.text().includes('合成主费用'))!
      for (const action of order) {
        if (action === 'category') {
          main().findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', kind === 'general' ? 'synthetic-hotel' : 'lodging')
        } else if (action === 'payment') {
          await openProofPicker(wrapper)
          await confirmProofSelection(wrapper, [payment.id])
        } else {
          await main().get('[data-testid="edit-expense-item"]').trigger('click')
          const editor = wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '编辑费用明细')!
          expect(main().findComponent({ name: 'ElSelect' }).props('disabled')).toBe(true)
          const amount = editor.findAllComponents({ name: 'ElFormItem' }).find(item => item.props('label') === '金额（元）')!
          amount.findComponent({ name: 'ElInput' }).vm.$emit('update:modelValue', '500.01')
          await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
        }
        await flushPromises()
        expect(expense.items[0]!.id).toBe('sequence-main')
        expect(expense.buildDraftExpenseItems()[1]).toEqual(control)
        expect(drafts.files.map(file => file.id)).toEqual([payment.id, hotel.id])
      }
      expect(expense.items[0]).toMatchObject({ category: 'lodging', amount: '500.01', paymentProofFileIds: [payment.id] })
      await openProofPicker(wrapper, '住宿明细')
      await confirmProofSelection(wrapper, [hotel.id], '住宿明细')
      const accepted = JSON.parse(JSON.stringify(expense.buildDraftExpenseItems()[0]!))
      await openProofPicker(wrapper)
      const picker = proofPicker(wrapper)
      picker.findComponent({ name: 'ElCheckboxGroup' }).vm.$emit('update:modelValue', [])
      await picker.findAll('button').find(button => button.text() === '取消')!.trigger('click')
      await flushPromises()
      expect(expense.buildDraftExpenseItems()[0]).toEqual(accepted)
      for (const category of ['office', 'lodging']) {
        main().findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', kind === 'general'
          ? category === 'office' ? 'synthetic-office' : 'synthetic-hotel' : category)
        await flushPromises()
      }
      expect(expense.items[0]).toMatchObject({ amount: '500.01', paymentProofFileIds: [payment.id], hotelBillFileIds: [hotel.id] })
      await main().findAll('button').find(button => button.text() === '删除')!.trigger('click')
      await flushPromises()
      expect(expense.buildDraftExpenseItems()).toEqual([control])
      expect(drafts.files.map(file => file.id)).toEqual([payment.id, hotel.id])
      expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([
    { mobile: false, selector: '.el-table__row' },
    { mobile: true, selector: '.expense-mobile-card' },
  ])('keeps same-day expenses in saved order after changing category (mobile=$mobile)', async ({ mobile, selector }) => {
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 2, manualSelectable: true },
      { id: 'local_transport', name: '市内交通费', order: 3, manualSelectable: true },
      { id: 'lodging', name: '住宿费', order: 4, manualSelectable: true },
    ]
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const saved = draft()
    const savedItems = [
      ['2026-09-03', 'rail_fare', '次日火车'],
      ['2026-09-02', 'lodging', '当天住宿'],
      ['2026-09-02', 'rail_fare', '同类先保存'],
      ['2026-09-01', 'local_transport', '最早交通'],
      ['2026-09-02', 'rail_fare', '同类后保存'],
      [null, 'rail_fare', '待确认日期'],
    ] as const
    saved.input.items = savedItems.map(([date, category, description]) => ({
      date, displayDate: date ?? '', category, description, amount: '10.00', receiptCount: 1,
    }))
    useReimbursementDraftStore().currentDraft = saved
    expense.hydrateFromDraft(saved, [])
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()

    const descriptions = () => wrapper.findAll(selector).map(row =>
      row.get('.expense-item-card__description').text())
    const displayOrder = ['最早交通', '当天住宿', '同类先保存', '同类后保存', '次日火车', '待确认日期']
    expect(descriptions()).toEqual(displayOrder)

    const editedRow = wrapper.findAll(selector).find(row => row.text().includes('当天住宿'))!
    await editedRow.get('[data-testid="edit-expense-item"]').trigger('click')
    const editor = wrapper.findAllComponents({ name: 'ElDialog' })
      .find(dialog => dialog.props('title') === '编辑费用明细')!
    const category = editor.findAllComponents({ name: 'ElFormItem' })
      .find(field => field.props('label') === '费用类别')!
    category.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'rail_fare')
    await flushPromises()
    await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
    await flushPromises()

    expect(descriptions()).toEqual(displayOrder)
    const toSave = expense.buildDraftExpenseItems()
    expect(toSave.map(item => item.description)).toEqual(savedItems.map(([, , name]) => name))
    expect(toSave[1]).toMatchObject({ date: '2026-09-02', category: 'rail_fare' })
    wrapper.unmount()
  })

  it.each(([false, true] as const).flatMap(mobile =>
    (['travel', 'general'] as const).map(kind => ({ mobile, kind })),
  ))('selects and changes a category inline on unfinished rows without opening the editor ($kind, mobile=$mobile)', async ({ mobile, kind }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = kind
    drafts.currentDraft = { ...draft(), kind }
    drafts.reimbursementOptions = {
      templateConfigVersion: 3, reimbursementProcessCode: 'PROC-EXPENSE',
      companyOptions: [], budgetCodeOptions: [], travelProfiles: [],
      subjectOptions: [
        { value: 'synthetic-office', label: '办公费', key: null, categoryId: 'office' },
        { value: 'synthetic-hotel', label: '住宿费', key: null, categoryId: 'lodging' },
      ],
    }
    expense.categories = [
      { id: 'office', name: '办公费', order: 1, manualSelectable: true },
      { id: 'lodging', name: '住宿费', order: 2, manualSelectable: true },
      { id: 'system-only', name: '系统生成', order: 3, manualSelectable: false },
    ]
    const refresh = vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const source = recognizedFile('invoice-1', '合成票据.png')
    const payment = serverFile('payment-1', '合成付款.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    const hotel = serverFile('hotel-1', '合成住宿.png', 'ATTACHMENT_ONLY', { attachmentKind: 'hotel_bill' })
    drafts.files = [source, payment, hotel]
    expense.upsertDraftOcrItem(source)
    Object.assign(expense.items[0]!, {
      date: undefined, displayDate: '', amount: '', description: '尚未补全日期金额的费用',
      paymentProofFileIds: [payment.id], hotelBillFileIds: [hotel.id],
      originalCurrency: 'USD', originalAmount: '1234567890.1234',
      originalDetailsEdited: true, cnyAmountConfirmed: false,
    })
    const original = { ...expense.items[0]! }
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const row = () => wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
      const select = () => row().findComponent({ name: 'ElSelect' })
      expect(select().props('multiple')).toBe(false)
      expect(select().props('modelValue')).toBe(kind === 'general' ? '' : 'rail_fare')
      expect(row().get('[role="combobox"]').attributes('aria-label'))
        .toBe(`${kind === 'general' ? '费用科目' : '费用类别'}：尚未补全日期金额的费用`)
      expect(row().find('.recognition-status-tag').exists()).toBe(false)
      expect(row().get(mobile ? '.mobile-expense-title' : '.expense-category-cell').text().includes('待处理')).toBe(mobile)
      expect(select().findAllComponents({ name: 'ElOption' }).map(option => option.props('value')))
        .toEqual(kind === 'general' ? ['synthetic-office', 'synthetic-hotel'] : ['office', 'lodging'])
      select().vm.$emit('update:modelValue', kind === 'general' ? 'synthetic-office' : 'office')
      await flushPromises()
      expect(expense.items[0]).toMatchObject({ category: 'office',
        ...(kind === 'general' ? { subjectValue: 'synthetic-office' } : {}) })
      expect(row().text()).toContain('办公费')
      select().vm.$emit('update:modelValue', kind === 'general' ? 'synthetic-hotel' : 'lodging')
      await flushPromises()
      expect(expense.items[0]).toMatchObject({
        id: original.id, sourceFileId: original.sourceFileId, source: original.source,
        category: 'lodging', date: undefined, displayDate: '', amount: '', description: original.description,
        paymentProofFileIds: [payment.id], hotelBillFileIds: [hotel.id],
        originalCurrency: 'USD', originalAmount: '1234567890.1234', originalDetailsEdited: true,
      })
      expect(wrapper.findAllComponents({ name: 'ElDialog' }).some(dialog => dialog.props('modelValue'))).toBe(false)
      expect(refresh).toHaveBeenCalledTimes(2)
      expect(expense.hasEmployeeEditsForOcrFile(source)).toBe(true)
      const savedItems = expense.buildDraftExpenseItems()
      expense.hydrateFromDraft({ ...drafts.currentDraft!, input: { ...drafts.currentDraft!.input, items: savedItems } }, drafts.files)
      await flushPromises()
      expect(expense.buildDraftExpenseItems()).toEqual(savedItems)
      expect(select().props('modelValue')).toBe(kind === 'general' ? 'synthetic-hotel' : 'lodging')
      expect(drafts.files).toHaveLength(3)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile =>
    (['travel', 'general'] as const).map(kind => ({ mobile, kind })),
  ))('keeps another expense linked to a shared itinerary after an inline category change ($kind, mobile=$mobile)', async ({ mobile, kind }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = kind
    drafts.currentDraft = { ...draft(), kind }
    drafts.reimbursementOptions = {
      templateConfigVersion: 3, reimbursementProcessCode: 'PROC-EXPENSE',
      companyOptions: [], budgetCodeOptions: [], travelProfiles: [],
      subjectOptions: [
        { value: 'synthetic-traffic', label: '交通费', key: null, categoryId: 'local_transport' },
        { value: 'synthetic-office', label: '办公费', key: null, categoryId: 'office' },
      ],
    }
    expense.categories = [
      { id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true },
      { id: 'office', name: '办公费', order: 2, manualSelectable: true },
    ]
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const itinerary = recognizedItinerary()
    const payment = serverFile('payment-1', '合成付款.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    drafts.files = [itinerary, payment]
    expense.items = ['第一笔合成行程', '第二笔合成行程'].map((description, index) => ({
      id: `synthetic-row-${index}`, category: 'local_transport', source: 'manual',
      ...(kind === 'general' ? { subjectValue: 'synthetic-traffic' } : {}),
      date: '2026-09-01', displayDate: '9月1日', description, amount: '60.00', receiptCount: 1,
      transportType: 'ride_hailing', requiresItinerary: true, itineraryFileIds: [itinerary.id],
      itineraryAutoMatchDisabled: true, paymentProofFileIds: [payment.id],
    }))
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const rows = () => wrapper.findAll(mobile ? '.expense-mobile-card' : '.el-table__row')
      expect(rows()[0]!.findComponent({ name: 'ElSelect' }).props('filterable')).toBe(kind === 'general')
      rows()[0]!.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', kind === 'general' ? 'synthetic-office' : 'office')
      await flushPromises()
      expect(expense.items[0]).toMatchObject({ category: 'office', itineraryFileIds: [], itineraryAutoMatchDisabled: true,
        paymentProofFileIds: [payment.id], transportType: 'other', requiresItinerary: false })
      expect(expense.items[1]).toMatchObject({ category: 'local_transport', itineraryFileIds: [itinerary.id],
        itineraryAutoMatchDisabled: true, paymentProofFileIds: [payment.id], transportType: 'ride_hailing' })
      expect(rows()[1]!.text()).toContain(itinerary.name)
      expect(wrapper.find('[data-testid="material-workbench"]').exists()).toBe(false)
      expect(drafts.files.map(file => file.id)).toEqual([itinerary.id, payment.id])
      expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
      const savedItems = expense.buildDraftExpenseItems()
      expense.hydrateFromDraft({ ...drafts.currentDraft!, input: { ...drafts.currentDraft!.input, items: savedItems } }, drafts.files)
      await flushPromises()
      expect(expense.buildDraftExpenseItems()).toEqual(savedItems)
      expect(rows()[1]!.text()).toContain(itinerary.name)
      rows()[1]!.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', kind === 'general' ? 'synthetic-office' : 'office')
      await flushPromises()
      const pending = wrapper.get('[data-testid="material-workbench"]')
      expect(pending.text()).toContain('待关联材料')
      expect(wrapper.get(`[data-material-file-id="${itinerary.id}"]`).text()).toContain(itinerary.name)
      expect(drafts.files.map(file => file.id)).toEqual([itinerary.id, payment.id])
      expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile =>
    (['travel', 'general'] as const).map(kind => ({ mobile, kind })),
  ))('requires hotel and payment proofs immediately after changing a high-speed rail expense to lodging ($kind, mobile=$mobile)', async ({ mobile, kind }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = kind
    drafts.currentDraft = { ...draft(), kind }
    drafts.reimbursementOptions = {
      templateConfigVersion: 3, reimbursementProcessCode: 'PROC-EXPENSE',
      companyOptions: [], budgetCodeOptions: [], travelProfiles: [],
      subjectOptions: [
        { value: 'synthetic-traffic', label: '交通费', key: null, categoryId: 'local_transport' },
        { value: 'synthetic-hotel', label: '住宿费', key: null, categoryId: 'lodging' },
      ],
    }
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
      { id: 'lodging', name: '住宿费', order: 2, manualSelectable: true },
    ]
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const source = recognizedFile('invoice-1', '合成高铁.png', '600.00')
    Object.assign(source.ocrResult, { railType: 'high_speed', transportType: 'rail' })
    const hotel = serverFile('hotel-1', '合成住宿.png', 'ATTACHMENT_ONLY', { attachmentKind: 'hotel_bill' })
    const payment = serverFile('payment-1', '合成付款.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    drafts.files = [source, hotel, payment]
    expense.upsertDraftOcrItem(source)
    if (kind === 'general') expense.changeItemCategory(expense.items[0]!.id, 'synthetic-traffic')
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const row = () => wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
      expect(row().find('[data-testid="payment-proof-needed"]').exists()).toBe(false)
      row().findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', kind === 'general' ? 'synthetic-hotel' : 'lodging')
      await flushPromises()
      expect(row().get('[data-testid="hotel-bill-needed"]').text()).toContain('待补住宿明细')
      expect(row().get('[data-testid="payment-proof-needed"]').text()).toContain('待补付款凭证')
      expect(expense.items[0]).toMatchObject({ category: 'lodging', railType: 'unknown', amount: '600.00', sourceFileId: source.id })
      await openProofPicker(wrapper, '住宿明细')
      await confirmProofSelection(wrapper, [hotel.id], '住宿明细')
      await openProofPicker(wrapper)
      await confirmProofSelection(wrapper, [payment.id])
      expect(row().find('[data-testid="hotel-bill-needed"]').exists()).toBe(false)
      expect(row().find('[data-testid="payment-proof-needed"]').exists()).toBe(false)
      expect(row().text()).toContain(hotel.name)
      expect(row().text()).toContain(payment.name)
      expect(expense.items[0]).toMatchObject({ hotelBillFileIds: [hotel.id], paymentProofFileIds: [payment.id] })
      expect(drafts.files).toHaveLength(3)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile =>
    ['readonly', 'expired', 'busy', 'loading', 'unavailable', 'editor'].map(state => ({ mobile, state })),
  ))('blocks inline category changes while $state, mobile=$mobile', async ({ mobile, state }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.categories = [
      { id: 'other', name: '其他', order: 1, manualSelectable: true },
      { id: 'lodging', name: '住宿费', order: 2, manualSelectable: true },
    ]
    expense.items = [{ id: 'synthetic-row', source: 'manual', category: 'other', date: undefined,
      displayDate: '', description: '合成待补费用', amount: '', receiptCount: 1 }]
    const readonly = ref(false)
    const wrapper = mount({ setup: () => () => h(ExpenseItemsCard, { mobile, readonly: readonly.value }) },
      { global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const select = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row').findComponent({ name: 'ElSelect' })
      if (state === 'readonly') readonly.value = true
      if (state === 'expired') drafts.currentDraft.status = 'EXPIRED'
      if (state === 'busy') drafts.processingFiles = true
      if (state === 'loading') expense.categoriesLoading = true
      if (state === 'unavailable') expense.categoryLoadError = '类别加载失败'
      if (state === 'editor') await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
      await flushPromises()
      if (state === 'readonly') expect(wrapper.find('.expense-category-select').exists()).toBe(false)
      else {
        expect(select.props('disabled')).toBe(true)
        select.vm.$emit('update:modelValue', 'lodging')
        await flushPromises()
      }
      expect(expense.items[0]!.category).toBe('other')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('uploads a manual aggregate photo without OCR and restores count and attachment (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const photo = serverFile('photo-1', '出租车合拍.jpg', 'ATTACHMENT_ONLY')
    vi.mocked(uploadReimbursementDraftFile)
      .mockRejectedValueOnce(Object.assign(new Error('合成上传超时'), {
        isAxiosError: true, response: { status: 504, data: {
          requestId: 'synthetic-receipt-upload',
          error: { message: '票据文件检查超时，请重试' },
        } },
      }))
      .mockResolvedValue({ draftId: 'draft-1', revision: 2, file: photo })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await wrapper.findAll('button').find((button) => button.text() === '手动添加')!.trigger('click')
    const uploadButton = wrapper.get('[data-testid="manual-receipt-upload"]')
    expect(uploadButton.text()).toBe('上传票据')
    const receiptField = uploadButton.element.closest('.el-form-item')
    expect(receiptField?.textContent).toContain('请分别上传票据原件，金额需手填。')
    expect(receiptField?.textContent).not.toContain('已上传的文件会保留在材料区')
    await uploadButton.trigger('click')
    await selectFiles(wrapper, 'manual-receipt-input', [new File(['failed'], '合成失败票据.jpg', { type: 'image/jpeg' })])
    await flushPromises()
    const failed = wrapper.get('[data-testid="editor-receipt-upload-failure"]')
    expect(failed.text()).toContain('票据文件检查超时')
    expect(failed.get('.request-reference').text()).toContain('synthetic-receipt-upload')
    expect(failed.find('[aria-label="复制请求编号"]').exists()).toBe(true)
    const remove = failed.findAll('button').find(button => button.text() === '移除')!
    expect(remove.classes()).toEqual(expect.arrayContaining(['el-button--danger', 'is-plain']))
    await remove.trigger('click')
    expect(wrapper.find('[data-testid="editor-receipt-upload-failure"]').exists()).toBe(false)
    await uploadButton.trigger('click')
    await selectFiles(wrapper, 'manual-receipt-input', [new File(['photo'], photo.name, { type: 'image/jpeg' })])
    await flushPromises()
    expect(receiptField?.textContent).not.toContain('已上传的文件会保留在材料区')
    expect(uploadReimbursementDraftFile).toHaveBeenCalledWith('draft-1', 1, expect.any(File), expect.objectContaining({ role: 'ATTACHMENT_ONLY', attachmentKind: 'other' }))
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    const field = (label: string) => wrapper.findAllComponents({ name: 'ElFormItem' }).find((entry) => entry.props('label') === label)!
    field('发生日期').findComponent({ name: 'ElDatePicker' }).vm.$emit('update:modelValue', '2026-09-01')
    field('说明').findComponent({ name: 'ElInput' }).vm.$emit('update:modelValue', '出租车小票合计')
    field('金额（元）').findComponent({ name: 'ElInput' }).vm.$emit('update:modelValue', '1240.00')
    field('票据张数').findComponent({ name: 'ElInputNumber' }).vm.$emit('update:modelValue', 12)
    field('市内交通类型').findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'taxi')
    await flushPromises()
    expect(wrapper.findAllComponents({ name: 'ElFormItem' }).some((entry) => entry.props('label') === '付款凭证')).toBe(false)
    expect(wrapper.findAllComponents({ name: 'ElFormItem' }).some((entry) => entry.props('label') === editorItineraryLabel)).toBe(false)
    field('票据张数').findComponent({ name: 'ElInputNumber' }).vm.$emit('update:modelValue', 1)
    await flushPromises()
    expect(wrapper.findAllComponents({ name: 'ElFormItem' }).some((entry) => entry.props('label') === '付款凭证')).toBe(true)
    field('票据张数').findComponent({ name: 'ElInputNumber' }).vm.$emit('update:modelValue', 12)
    await wrapper.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    await flushPromises()
    expect(expense.items[0]).toMatchObject({ source: 'manual', amount: '1240.00', receiptCount: 12, receiptAttachmentFileIds: [photo.id] })
    expect(wrapper.find('[data-testid="payment-proof-needed"]').exists()).toBe(false)
    expect(expense.items[0]!.sourceFileId).toBeUndefined()
    expect(wrapper.findAll('[data-testid="manual-receipt-attached"]').length).toBeGreaterThan(0)
    const savedInput = { ...draft().input, items: expense.buildDraftExpenseItems() }
    wrapper.unmount()
    expense.hydrateFromDraft({ ...draft(2), input: savedInput }, [photo])
    expect(expense.items[0]).toMatchObject({ source: 'manual', receiptCount: 12, receiptAttachmentFileIds: [photo.id] })
  })

  it.each([false, true])('preserves old taxi itinerary materials without offering association controls (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = [recognizedItinerary()]
    expense.upsertManualItem({ category: 'local_transport', date: '2026-09-01', displayDate: '2026-09-01', description: '出租车', amount: '60.00', receiptCount: 1, transportType: 'taxi', itineraryFileIds: ['proof-1'] })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(wrapper.text()).toContain('行程单')
    expect(wrapper.text()).not.toContain('关联行程单')
    expect(wrapper.text()).not.toContain('关联行程单')
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    expect(wrapper.findAllComponents({ name: 'ElFormItem' }).some((entry) => entry.props('label') === editorItineraryLabel)).toBe(false)
    await wrapper.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    expect(expense.buildDraftExpenseItems()[0]?.itineraryFileIds).toEqual(['proof-1'])
    wrapper.unmount()
  })

  it.each([false, true])('keeps a cancelled manual upload as material and never attaches it to a new editor (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const pending = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
    vi.mocked(uploadReimbursementDraftFile).mockReturnValue(pending.promise)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await wrapper.findAll('button').find((button) => button.text() === '手动添加')!.trigger('click')
    await wrapper.get('[data-testid="manual-receipt-upload"]').trigger('click')
    await selectFiles(wrapper, 'manual-receipt-input', [new File(['photo'], '合拍.jpg', { type: 'image/jpeg' })])
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text() === '取消')!.trigger('click')
    pending.resolve({ draftId: 'draft-1', revision: 2, file: serverFile('photo-1', '合拍.jpg', 'ATTACHMENT_ONLY') })
    await flushPromises()
    expect(expense.items).toEqual([])
    expect(drafts.files).toHaveLength(1)
    await wrapper.findAll('button').find((button) => button.text() === '手动添加')!.trigger('click')
    const select = wrapper.findAllComponents({ name: 'ElFormItem' }).find((entry) => entry.props('label') === '票据照片/文件')!.findComponent({ name: 'ExpenseFileSelect' })
    expect(select.props('modelValue')).toEqual([])
    wrapper.unmount()
  })

  it.each([false, true])('retries only the failed manual photo and retains successful selections (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    let failed = false
    const upload = vi.spyOn(drafts, 'uploadFile').mockImplementation(async (file) => {
      if (file.name === '第二张.jpg' && !failed) { failed = true; throw new Error('测试上传失败') }
      const saved = serverFile(file.name, file.name, 'ATTACHMENT_ONLY')
      drafts.files.push(saved)
      return { draftId: 'draft-1', revision: 2, file: saved }
    })
    const wrapper = mount(ExpenseItemsCard, { attachTo: document.body, props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await wrapper.findAll('button').find((button) => button.text() === '手动添加')!.trigger('click')
    await wrapper.get('[data-testid="manual-receipt-upload"]').trigger('click')
    await selectFiles(wrapper, 'manual-receipt-input', ['第一张.jpg', '第二张.jpg'].map((name) => new File(['photo'], name)))
    await flushPromises()
    const uploadButton = wrapper.get('[data-testid="manual-receipt-upload"]')
    expect(uploadButton.attributes('disabled')).toBeDefined()
    expect(wrapper.get(`#${uploadButton.attributes('aria-describedby')}`).text()).toBe('处理完失败文件后可继续上传。')
    const retry = wrapper.findAll('button').filter((button) => button.text() === '重试上传').at(-1)!
    retry.element.focus()
    await retry.trigger('click')
    await flushPromises()
    expect(uploadButton.attributes('disabled')).toBeUndefined()
    expect(uploadButton.attributes('aria-describedby')).toBeUndefined()
    expect(document.activeElement).toBe(uploadButton.element)
    expect(upload).toHaveBeenCalledTimes(3)
    expect(upload.mock.calls.map((args) => args[0].name)).toEqual(['第一张.jpg', '第二张.jpg', '第二张.jpg'])
    const select = wrapper.findAllComponents({ name: 'ElFormItem' }).find((entry) => entry.props('label') === '票据照片/文件')!.findComponent({ name: 'ExpenseFileSelect' })
    expect(select.props('modelValue')).toEqual(['第一张.jpg', '第二张.jpg'])
    await select.get('.expense-file-select__trigger').trigger('click')
    await flushPromises()
    const panel = wrapper.get('.expense-item-editor .expense-file-select__panel')
    expect(panel.findAll('.expense-file-select__size').map(size => size.text())).toEqual(['7 B', '7 B'])
    expect(panel.findAll('.expense-file-select__details')).toHaveLength(0)
    expect(expense.items).toEqual([])
    wrapper.unmount()
  })

  it.each([false, true])('groups rejected manual receipts and keeps timeouts retryable (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    expense.setReceiptUploadLimits({ ...expense.receiptUploadLimits, maxFileBytes: 7 })
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const upload = vi.spyOn(drafts, 'uploadFile').mockImplementation(async (file) => {
      if (file.name === '损坏.pdf') throw new ReportedApiError('INVALID_PDF', 'PDF 文件损坏或格式无效', 'synthetic-invalid')
      if (file.name === '请求超限.png') throw new ReportedApiError('REQUEST_TOO_LARGE', '上传请求体超过限制', 'synthetic-too-large')
      if (file.name === '超时.png') throw new ReportedApiError('IMAGE_VALIDATION_TIMEOUT', '票据文件检查超时，请重试', 'synthetic-timeout')
      const saved = serverFile('photo-1', file.name, 'ATTACHMENT_ONLY')
      drafts.files.push(saved)
      return { draftId: 'draft-1', revision: 2, file: saved }
    })
    const wrapper = mount(ExpenseItemsCard, { attachTo: document.body, props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await wrapper.findAll('button').find(button => button.text() === '手动添加')!.trigger('click')
    await wrapper.get('[data-testid="manual-receipt-upload"]').trigger('click')
    await selectFiles(wrapper, 'manual-receipt-input', [
      new File(['8 bytes!'], '超限.png'),
      new File(['pdf'], '损坏.pdf'),
      new File(['png'], '请求超限.png'),
      new File(['png'], '成功.png'),
      new File(['png'], '超时.png'),
    ])
    await flushPromises()

    expect(upload.mock.calls.map(([file]) => file.name)).toEqual(['损坏.pdf', '请求超限.png', '成功.png', '超时.png'])
    const notice = wrapper.get('.editor-upload-rejection')
    const details = notice.get<HTMLDetailsElement>('details')
    expect(details.element.open).toBe(false)
    const summary = details.get<HTMLElement>('summary')
    expect(summary.text()).toContain('3 份票据未上传')
    expect(summary.text()).toContain('详情')
    summary.element.click()
    expect(details.element.open).toBe(true)
    expect(notice.findAll('li').map(row => row.text())).toEqual([
      '超限.png · 超过 7 B，请选择较小的文件',
      '损坏.pdf · PDF 损坏或格式无效，请更换文件',
      '请求超限.png · 上传大小超出限制，请选择较小的文件',
    ])
    const failure = wrapper.get('[data-testid="editor-receipt-upload-failure"]')
    expect(failure.text()).toContain('超时.png')
    expect(failure.text()).toContain('synthetic-timeout')
    expect(wrapper.get('[data-testid="manual-receipt-upload"]').attributes('disabled')).toBeDefined()
    await notice.get('[aria-label="关闭上传提示"]').trigger('click')
    const remove = failure.get<HTMLButtonElement>('.el-button--danger')
    remove.element.focus()
    await remove.trigger('click')
    const uploadButton = wrapper.get('[data-testid="manual-receipt-upload"]')
    expect(uploadButton.attributes('disabled')).toBeUndefined()
    expect(document.activeElement).toBe(uploadButton.element)
    expect(wrapper.get('[data-testid="batch-progress"] [data-stage="upload"] strong').text()).toBe('1 份')
    expect(drafts.files.map(file => file.name)).toEqual(['成功.png'])
    expect(wrapper.findComponent({ name: 'ExpenseFileSelect' }).props('modelValue')).toEqual(['photo-1'])
    wrapper.unmount()
  })

  it.each([false, true])('shows manual receipt metadata after locked file cleanup (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    const photo = serverFile('photo-1', '出租车合拍.jpg', 'ATTACHMENT_ONLY', { status: 'PURGED' })
    const input = { ...draft().input, items: [{ category: 'local_transport', date: '2026-09-01', displayDate: '2026-09-01', description: '小票汇总', amount: '240.00', receiptCount: 12, receiptAttachmentFileIds: [photo.id] }] }
    drafts.currentDraft = { ...draft(), status: 'LOCKED', input }
    drafts.files = [photo]
    expense.hydrateFromDraft(drafts.currentDraft, [photo])
    const wrapper = mount(ExpenseItemsCard, { props: { mobile, readonly: true }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(wrapper.findAll('[data-testid="manual-receipt-attached"]').length).toBeGreaterThan(0)
    expect(wrapper.text()).toContain('出租车合拍.jpg')
    expect(expense.items[0]?.receiptCount).toBe(12)
    wrapper.unmount()
  })

  it('shows unreadable itinerary rows as needing recognition instead of zero trips', async () => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const file = recognizedItinerary()
    Object.assign(file.ocrResult!, { trips: [], complete: false, warnings: ['ITINERARY_ROWS_INCOMPLETE'] })
    drafts.files = [file]
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(wrapper.text()).toContain('行程明细未识别')
    expect(wrapper.text()).not.toContain('0 次行程')
    wrapper.unmount()
  })

  it('keeps submitted invoice and itinerary metadata visible after file bodies are purged', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    const source = taxiInvoice()
    const itinerary = recognizedItinerary()
    source.status = 'PURGED'
    itinerary.status = 'PURGED'
    drafts.currentDraft = {
      ...draft(),
      status: 'LOCKED',
      lockedAt: '2026-09-08T08:00:00Z',
      input: {
        ...draft().input,
        items: [{
          sourceFileId: source.id,
          category: 'local_transport',
          date: '2026-09-01',
          displayDate: '2026-09-01',
          description: '合肥机场至滨湖酒店',
          amount: '60.00',
          receiptCount: 1,
          requiresItinerary: true,
          transportType: 'ride_hailing',
          itineraryFileIds: [itinerary.id],
        }],
      },
    }
    drafts.files = [source, itinerary]
    expense.hydrateFromDraft(drafts.currentDraft, drafts.files)

    const wrapper = mount(ExpenseItemsCard, {
      props: { readonly: true },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const row = wrapper.find('.el-table__row')
    expect(row.text()).toContain('打车发票.pdf')
    expect(row.text()).toContain('行程.pdf')
    expect(row.text()).not.toContain('待补行程单')
    expect(row.text()).not.toContain('已随 OA 提交')
    wrapper.unmount()
  })

  it('warns about zero amounts on desktop and mobile and clears the hint after correction', async () => {
    const expense = useExpenseStore()
    expense.items = [{ id: 'zero', source: 'manual', category: 'local_transport',
      date: '2026-09-01', displayDate: '2026-09-01', description: '出租车车费',
      amount: '0.00', receiptCount: 1 }]
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    for (const amount of ['0.00', '0', '0.0']) {
      expense.items[0]!.amount = amount
      await flushPromises()
      expect(wrapper.find('.el-table__row').text()).toContain('金额为 0，请核实原票据')
      expect(wrapper.find('.expense-mobile-card').text()).toContain('金额为 0，请核实原票据')
    }
    for (const amount of ['0.01', '25.00', '']) {
      expense.items[0]!.amount = amount
      await flushPromises()
      expect(wrapper.findAll('[data-testid="zero-amount-warning"]')).toHaveLength(0)
    }
    wrapper.unmount()
  })

  it('uses the readable card layout and one-column editor when mobile is explicit', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    expense.items = [{ id: 'mobile-item', source: 'manual', category: 'local_transport',
      date: '2026-09-01', displayDate: '2026-09-01', description: '机场到酒店',
      amount: '88.00', receiptCount: 1 }]
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile: true },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    expect(wrapper.get('.expense-table').classes()).toContain('expense-table--hidden')
    expect(wrapper.get('.expense-mobile-list').classes()).toContain('expense-mobile-list--active')
    expect(wrapper.get('.expense-mobile-card').text()).toContain('市内交通费')
    expect(wrapper.get('.upload-guidance--mobile').text()).toContain('每份材料单独成文件，可一次选择多份。')
    await wrapper.get('.expense-mobile-card .mobile-actions button').trigger('click')
    expect(wrapper.get('.expense-editor-form').classes()).toContain('expense-editor-form--mobile')
    const editorDialog = wrapper.findAllComponents({ name: 'ElDialog' })
      .find((dialog) => dialog.props('modelValue'))
    expect(editorDialog?.props('fullscreen')).toBe(true)
    expect(wrapper.get('.el-dialog').classes()).toContain('expense-editor-dialog--mobile')
    wrapper.unmount()
  })

  it('keeps the desktop table layout when mobile mode is not explicit', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    expense.items = [{ id: 'desktop-item', source: 'manual', category: 'local_transport',
      date: '2026-09-01', displayDate: '2026-09-01', description: '机场到酒店',
      amount: '88.00', receiptCount: 1 }]
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()

    expect(wrapper.get('.expense-table').classes()).not.toContain('expense-table--hidden')
    expect(wrapper.get('.expense-mobile-list').classes()).not.toContain('expense-mobile-list--active')
    await wrapper.get('.el-table__row button').trigger('click')
    const editorDialog = wrapper.findAllComponents({ name: 'ElDialog' })
      .find((dialog) => dialog.props('modelValue'))
    expect(editorDialog?.props('fullscreen')).toBe(false)
    wrapper.unmount()
  })

  it('de-emphasizes opaque upload names and highlights incomplete OCR on mobile', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'other', name: '其他', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = recognizedFile(
      'file-opaque',
      'a4625f82-3d16-47c2-9eaa-8c86ed935a15930.png',
      '267.00',
    )
    source.ocrResult = {
      ...source.ocrResult!,
      categoryId: 'other',
      categoryName: '其他',
      description: '其他',
      warnings: ['MISSING_DESCRIPTION', 'LOW_OCR_CONFIDENCE'],
    }
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile: true },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const card = wrapper.get('.expense-mobile-card')
    expect(card.text()).toContain('请留意')
    expect(card.text()).toContain('识别置信度较低，请对照原件核对')
    expect(card.text()).toContain('原始票据.png')
    expect(card.text()).not.toContain('a4625f82-3d16-47c2-9eaa-8c86ed935a15930')
    wrapper.unmount()
  })

  it.each([false, true])('shows specific material issues without repeating the section status, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'office', name: '办公费', order: 1, manualSelectable: true }]
    expense.upsertManualItem({ category: 'office', date: '2026-09-01', displayDate: '2026-09-01',
      amount: '32.00', description: '打印验收资料', receiptCount: 1 })
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    drafts.files = [
      serverFile('file-optional', '合成日程.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'other' }),
      serverFile('file-pending', '合成待确认.pdf', 'ATTACHMENT_ONLY', {
        materialClassification: { status: 'needs_confirmation', kind: 'unknown', reason: '请核对材料用途', pageCount: 1 },
      }),
      serverFile('file-failure', '合成识别失败.pdf', 'EXPENSE_SOURCE', { ocrStatus: 'FAILED' }),
      serverFile('file-proof', '合成付款凭证.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' }),
      serverFile('file-waybill', '合成运单明细.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'waybill' }),
    ]
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    const headings = wrapper.findAll('.expense-section-heading')
    expect(headings.map(heading => [heading.get('strong').text(), heading.get('span').text(),
      heading.classes().includes('expense-section-heading--warning')])).toEqual([
      ['待处理材料', '2 份', true],
      ['待关联材料', '2 份', true],
      ['其他报销材料', '1 份', false],
      ['已计入费用明细', '1 笔', false],
    ])
    const lists = wrapper.findAll('.receipt-list')
    expect(lists.map(list => list.findAll('.receipt-row').map(row => row.attributes('data-material-file-id'))))
      .toEqual([['file-pending', 'file-failure'], ['file-proof', 'file-waybill'], ['file-optional']])
    expect(lists[2]!.get('.receipt-list__description').text()).toBe('随本次报销提交')
    expect(lists[2]!.text()).not.toContain('已上传')
    expect(lists[0]!.get('.receipt-guidance').text()).toBe('请核对材料用途')
    expect(lists[0]!.get('.receipt-submit-impact--error').text()).toBe('识别失败，未计入费用。')
    expect(lists[1]!.get('.receipt-submit-impact').text()).toBe('运单明细须关联到已附对应发票的快递费用')
    expect(lists[1]!.get('[data-material-file-id="file-proof"] .receipt-tags').text()).toBe('付款凭证待关联')
    expect(wrapper.findAll('.receipt-submit-impact')).toHaveLength(2)
    expect(lists.map(list => list.text()).join(' ')).not.toMatch(/提交前必须处理|\d+(?:\.\d+)?\s+(?:B|KiB|MiB)\b/)
    wrapper.unmount()
  })

  it('uses the same stacked card hierarchy for unlinked materials on mobile', async () => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = [
      serverFile('unknown-1', '名称非常长的待确认报销材料文件.pdf', 'ATTACHMENT_ONLY', {
        ocrStatus: 'FAILED',
        materialClassification: {
          status: 'needs_confirmation', kind: 'unknown', reason: '材料识别未完成，请重试或确认用途', pageCount: 1,
        },
      }),
      serverFile('hotel-1', '账单明细1110-1114.pdf', 'ATTACHMENT_ONLY', {
        attachmentKind: 'hotel_bill', ocrStatus: 'COMPLETE',
      }),
    ]
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile: true },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const workbench = wrapper.get('[data-testid="material-workbench"]')
    expect(workbench.text()).toContain('待处理材料')
    expect(workbench.get('span').text()).toBe('1 份')
    expect(wrapper.text()).not.toContain('提交前必须处理')
    expect(wrapper.get('.receipt-list').classes()).toContain('receipt-list--mobile')
    const cards = wrapper.findAll('.receipt-row--mobile')
    expect(cards).toHaveLength(2)
    const pending = cards[0]!
    const preview = pending.get('.receipt-file-preview-link')
    expect(preview.text()).toBe('名称非常长的待确认报销材料文件.pdf')
    expect(preview.attributes('title')).toBe('名称非常长的待确认报销材料文件.pdf')
    expect(pending.findAllComponents({ name: 'ElTag' })).toHaveLength(1)
    expect(pending.get('.receipt-tags').text()).toBe('识别失败')
    expect(pending.get('.receipt-guidance').text()).toBe('材料识别未完成，请重试或确认用途')
    expect(pending.get('.receipt-actions').text()).toContain('确认用途')
    expect(pending.get('.receipt-actions').text()).toContain('重新识别')
    expect(pending.get('.receipt-actions').text()).toContain('删除')
    expect(pending.findAll('button').every((button) => !button.classes().includes('is-link'))).toBe(true)

    const hotel = cards[1]!
    expect(hotel.get('.receipt-tags').text()).toContain('住宿明细')
    expect(hotel.get('.receipt-tags').text()).toContain('待关联')
    expect(hotel.find('.receipt-submit-impact').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => [
    { kind: 'itinerary' as const, field: 'itineraryFileIds' as const, category: 'local_transport', transportType: 'ride_hailing' as const },
    { kind: 'hotel_bill' as const, field: 'hotelBillFileIds' as const, category: 'lodging', transportType: 'hotel' as const },
    { kind: 'payment_proof' as const, field: 'paymentProofFileIds' as const, category: 'other', transportType: 'other' as const },
  ].map(row => ({ ...row, mobile }))))('associates pending $kind with a selected expense and restores the relationship (mobile=$mobile)', async ({ mobile, kind, field, category, transportType }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: category, name: '合成费用', order: 1, manualSelectable: true }]
    expense.upsertManualItem({ category, transportType, date: '2026-09-01', displayDate: '2026-09-01',
      description: '合成费用说明', amount: '60.00', receiptCount: 1 })
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    drafts.files = [serverFile('proof-unlinked', '合成证明.pdf', 'ATTACHMENT_ONLY', {
      attachmentKind: kind,
      ocrStatus: 'COMPLETE',
      ...(kind === 'payment_proof' && {
        paymentDetails: { date: '2026-09-01', amount: '60.00', description: '合成付款', categoryId: null },
      }),
    })]
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(wrapper.get('[data-material-group="association"]').text()).toContain('待关联材料')
    if (kind === 'payment_proof') {
      expect(wrapper.get('.receipt-row--association p.receipt-meta').text()).toBe('2026-09-01 · 合成付款 · ¥60.00')
    }
    expect(wrapper.find('[data-material-group="other"]').exists()).toBe(false)
    if (mobile) {
      await wrapper.get('[data-material-file-id="proof-unlinked"] button[aria-haspopup="dialog"]').trigger('click')
      const picker = wrapper.getComponent({ name: 'ExpenseAssociationDialog' })
      picker.vm.$emit('select', 'missing-expense')
      expect(expense.items[0]![field]).toBeUndefined()
      await picker.get('.expense-association-option').trigger('click')
    } else {
      const menu = wrapper.getComponent({ name: 'ElDropdown' })
      expect(menu.props('maxHeight')).toBe(300)
      menu.vm.$emit('command', 'missing-expense')
      expect(expense.items[0]![field]).toBeUndefined()
      menu.vm.$emit('command', expense.items[0]!.id)
    }
    await flushPromises()
    expect(expense.items[0]![field]).toEqual(['proof-unlinked'])
    const saved = { ...draft(8), input: { ...draft().input, items: expense.buildDraftExpenseItems() } }
    expense.hydrateFromDraft(saved, drafts.files)
    await flushPromises()
    expect(wrapper.find('[data-material-group="association"]').exists()).toBe(false)
    expect(expense.items[0]![field]).toEqual(['proof-unlinked'])
    expense.items[0]![field] = []
    await flushPromises()
    expect(wrapper.get('[data-material-group="association"]').text()).toContain('待关联材料')
    drafts.files[0]!.attachmentKind = 'other'
    await flushPromises()
    expect(wrapper.find('[data-material-group="association"]').exists()).toBe(false)
    expect(wrapper.get('[data-material-group="other"]').text()).toContain('其他报销材料')
    wrapper.unmount()
  })

  it.each([false, true])('offers pending waybills only to courier expenses with invoices (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    drafts.files = [
      serverFile('waybill', '合成运单.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'waybill', ocrStatus: 'FAILED' }),
      serverFile('invoice', '合成快递发票.pdf', 'ATTACHMENT_ONLY'),
    ]
    expense.categories = [
      { id: 'employee_welfare', name: '福利费', order: 1, manualSelectable: true },
      { id: 'office', name: '办公费', order: 2, manualSelectable: true },
    ]
    const original = { category: 'employee_welfare', welfareType: 'express' as const, date: '2026-09-01',
      displayDate: '2026-09-01', amount: '60.00', receiptCount: 1 }
    expense.upsertManualItem({ ...original, description: '缺少发票' })
    expense.upsertManualItem({ ...original, category: 'office', welfareType: undefined, description: '其他费用' })
    expense.upsertManualItem({ ...original, description: '已附发票', receiptAttachmentFileIds: ['invoice'] })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(wrapper.get('[data-material-group="association"]').text()).toContain('待关联材料')
    const waybill = wrapper.get('[data-material-file-id="waybill"]')
    expect(waybill.text()).toContain('运单明细须关联到已附对应发票的快递费用')
    if (mobile) {
      await waybill.get('button[aria-haspopup="dialog"]').trigger('click')
      const picker = wrapper.getComponent({ name: 'ExpenseAssociationDialog' })
      for (const item of expense.items.slice(0, 2)) picker.vm.$emit('select', item.id)
      expect(expense.items.every(item => !item.waybillFileIds?.length)).toBe(true)
      expect(picker.findAll('.expense-association-option')).toHaveLength(1)
      expect(picker.get('.expense-association-option').text()).toContain('已附发票')
      await picker.get('.expense-association-option').trigger('click')
    } else {
      const menu = waybill.getComponent({ name: 'ElDropdown' })
      for (const item of expense.items.slice(0, 2)) menu.vm.$emit('command', item.id)
      expect(expense.items.every(item => !item.waybillFileIds?.length)).toBe(true)
      menu.vm.$emit('command', expense.items[2]!.id)
    }
    await flushPromises()
    expect(expense.items[2]!.waybillFileIds).toEqual(['waybill'])
    expect(wrapper.find('[data-material-group="association"]').exists()).toBe(false)
    expense.items[2]!.receiptAttachmentFileIds = []
    await flushPromises()
    expect(wrapper.text()).toContain('请在本笔快递费用添加对应发票')
    wrapper.unmount()
  })

  it('distinguishes advisory reminders from mandatory corrections on mobile', async () => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = recognizedFile('attention', '合成票据.pdf', '60.00')
    source.ocrResult.warnings = ['LOW_OCR_CONFIDENCE']
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile: true }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    const card = wrapper.get('.expense-mobile-card')
    expect(card.text()).toContain('请留意')
    expect(card.text()).not.toContain('待处理')
    expense.items[0]!.amount = ''
    await flushPromises()
    expect(card.text()).toContain('待处理')
    expense.items[0]!.amount = '60.00'
    expense.items[0]!.transportType = 'ride_hailing'
    await flushPromises()
    expect(card.text()).toContain('待处理')
    expense.items[0]!.transportType = 'other'
    await flushPromises()
    expect(card.text()).toContain('请留意')
    wrapper.unmount()
  })

  it('visually separates pending materials from reimbursable expense items on mobile', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'hotel', name: '住宿费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = recognizedFile('source-1', '住宿发票.pdf', '480.00')
    source.ocrResult = { ...source.ocrResult!, categoryId: 'hotel', categoryName: '住宿费' }
    drafts.files = [
      serverFile('unlinked-1', '待确认材料.pdf', 'ATTACHMENT_ONLY', {
        ocrStatus: 'FAILED',
        materialClassification: {
          status: 'needs_confirmation', kind: 'unknown', reason: '请确认用途', pageCount: 1,
        },
      }),
      source,
    ]
    expense.upsertDraftOcrItem(source)
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile: true },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const pending = wrapper.get('[data-testid="material-workbench"]')
    const items = wrapper.get('[data-testid="expense-items-group"]')
    expect(pending.text()).toContain('待处理材料')
    expect(items.text()).toContain('已计入费用明细')
    expect(items.text()).toContain('1 笔')
    expect(pending.element.compareDocumentPosition(items.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    wrapper.unmount()
  })

  it('labels the reimbursable table as a separate group on desktop when materials are pending', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'hotel', name: '住宿费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = recognizedFile('source-1', '住宿发票.pdf', '480.00')
    source.ocrResult = { ...source.ocrResult!, categoryId: 'hotel', categoryName: '住宿费' }
    drafts.files = [
      serverFile('unlinked-1', '待确认材料.pdf', 'ATTACHMENT_ONLY', {
        ocrStatus: 'COMPLETE',
        materialClassification: {
          status: 'needs_confirmation', kind: 'unknown', reason: '请确认用途', pageCount: 1,
        },
      }),
      source,
    ]
    expense.upsertDraftOcrItem(source)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()

    const pending = wrapper.get('[data-testid="material-workbench"]')
    const items = wrapper.get('[data-testid="expense-items-group"]')
    expect(items.text()).toContain('已计入费用明细')
    expect(items.classes()).toContain('expense-section-heading')
    expect(pending.element.compareDocumentPosition(items.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(wrapper.get('.receipt-guidance').text()).toBe('请确认用途')
    expect(wrapper.find('.receipt-submit-impact--error').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('offers one mixed-material upload entry and keeps unknown material out of totals, drop=%s', async (drop) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const pending = serverFile('unknown-1', '材料.pdf', 'ATTACHMENT_ONLY', {
      materialClassification: { status: 'pending', kind: 'unknown', reason: null, pageCount: 1 },
    })
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file: pending })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 3, file: {
      ...pending, materialClassification: { status: 'needs_confirmation', kind: 'unknown', reason: '用途不确定，请选择', pageCount: 1 },
    } })
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    const header = wrapper.find('.receipt-header-actions')
    expect(header.text()).toContain('上传报销材料')
    expect(header.text()).not.toContain('添加行程单')
    expect(header.text()).not.toContain('关联付款凭证')
    const file = new File(['pdf'], '材料.pdf', { type: 'application/pdf' })
    if (drop) {
      const card = wrapper.get('.reimbursement-card')
      const transfer = { types: ['Files'], files: [file] }
      await card.trigger('dragenter', { dataTransfer: transfer })
      expect(card.classes()).toContain('receipt-drop-active')
      await card.trigger('drop', { dataTransfer: transfer })
      expect(card.classes()).not.toContain('receipt-drop-active')
    } else {
      await selectFiles(wrapper, 'durable-expense-input', [file])
    }
    await flushPromises()
    expect(expense.items).toHaveLength(0)
    expect(wrapper.text()).toContain('确认用途')
    expect(wrapper.text()).toContain('用途不确定，请选择')
    expect(uploadReimbursementDraftFile).toHaveBeenCalledWith('draft-1', 1, expect.any(File), expect.objectContaining({ autoClassify: true, role: 'ATTACHMENT_ONLY' }))
    wrapper.unmount()
  })

  it('uses one mobile reimbursement-material entry backed by the generic system picker', async () => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile: true },
      global: { plugins: [pinia, ElementPlus] },
    })
    await wrapper.get('.reimbursement-card').trigger('drop', {
      dataTransfer: { types: ['Files'], files: [new File(['image'], '合成图片.png', { type: 'image/png' })] },
    })
    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain('可将文件拖到此卡片')

    const fileInput = wrapper.get('[data-testid="durable-expense-input"]')
    const fileClick = vi.spyOn(fileInput.element as HTMLInputElement, 'click')

    expect(fileInput.attributes('accept')).toBeUndefined()
    expect(wrapper.get('[data-testid="durable-itinerary-input"]').attributes('accept')).toBeUndefined()
    expect(wrapper.get('[data-testid="durable-hotel-bill-input"]').attributes('accept')).toBeUndefined()
    expect(wrapper.get('[data-testid="durable-payment-proof-input"]').attributes('accept')).toBeUndefined()
    expect(wrapper.find('[data-testid="durable-image-input"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="mobile-image-upload-button"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="mobile-file-upload-button"]').text()).toBe('上传报销材料')
    await wrapper.get('[data-testid="mobile-file-upload-button"]').trigger('click')

    expect(fileClick).toHaveBeenCalledOnce()
    expect(wrapper.find('.receipt-header-actions').text()).toContain('清空文件')
    expect(wrapper.find('.receipt-header-actions').text()).not.toContain('更多')
    wrapper.unmount()
  })

  it.each([false, true])('shows interrupted hotel recognition and its request number, mobile=%s', async mobile => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = [serverFile('hotel-stale', '住宿明细.pdf', 'ATTACHMENT_ONLY', {
      attachmentKind: 'hotel_bill',
      ocrStatus: 'RUNNING',
      ocrStale: true,
      ocrInterruptedRequestId: 'fixture-hotel-ocr-interrupted',
    })]
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('识别已中断')
    expect(wrapper.get('.request-reference').text()).toContain('fixture-hotel-ocr-interrupted')
    expect(wrapper.findAll('button').some((button) => button.text().trim() === '重新识别')).toBe(true)
    wrapper.unmount()
  })

  it.each([
    { presentation: 'desktop', mobile: false, selector: '.expense-table' },
    { presentation: 'mobile', mobile: true, selector: '.expense-mobile-list' },
  ])('hides redundant OCR retry after successful recognition on $presentation', async ({ mobile, selector }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = recognizedFile('file-complete', '识别完成.pdf')
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const itemList = wrapper.get(selector)
    expect(itemList.get('[data-testid="edit-expense-item"]').text()).toBe('编辑')
    expect(itemList.findAll('button').some((button) =>
      button.text().trim() === '重试识别',
    )).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('corrects a misclassified source invoice explicitly and preserves it on cancel (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = recognizedFile('file-1', '误归类材料.pdf')
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    const row = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
    const purpose = row.get('[aria-label="来源票据"] .material-actions button')
    expect(purpose.text()).toBe('编辑')
    await purpose.trigger('click')
    await flushPromises()
    const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find((entry) => entry.props('title') === '编辑')!
    dialog.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'payment_proof')
    await flushPromises()
    expect(dialog.text()).toContain('原文件')
    await dialog.findAll('button').find((button) => button.text() === '取消')!.trigger('click')
    expect(updateReimbursementDraftFile).not.toHaveBeenCalled()
    expect(expense.items).toHaveLength(1)
    expect(drafts.files).toEqual([source])
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    await purpose.trigger('click')
    await flushPromises()
    dialog.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'payment_proof')
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2,
      file: { ...source, role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof', ocrResult: null } })
    await flushPromises()
    await dialog.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    await flushPromises()
    expect(expense.items).toHaveLength(0)
    expect(drafts.files[0]).toMatchObject({ id: 'file-1', role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof' })
    expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('shows the material save failure and keeps the pending edit (mobile=%s)', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const proof = serverFile('payment-proof', '合成付款材料.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    drafts.files = [proof]
    vi.spyOn(drafts, 'updateFile').mockRejectedValueOnce(new Error('合成保存失败（请求编号 synthetic-material-save）'))
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await wrapper.get('[data-testid="edit-reimbursement-material"]').trigger('click')
      const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find(entry => entry.props('title') === '编辑')!
      const amount = dialog.get<HTMLInputElement>('input[aria-label="付款金额"]')
      await amount.setValue('40.50')
      await dialog.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      const alert = dialog.getComponent(ActionableAlert).get('[role="alert"]')
      expect(alert.text()).toContain('合成保存失败')
      expect(alert.get('.request-reference').text()).toContain('synthetic-material-save')
      expect(dialog.props('modelValue')).toBe(true)
      expect(amount.element.value).toBe('40.50')
    } finally { wrapper.unmount() }
  })

  it('confirming an existing invoice purpose preserves employee edits without rerunning recognition', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = recognizedFile('file-1', '已人工核对.pdf')
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    Object.assign(expense.items[0]!, { amount: '455.00', description: '人工修正的说明', itineraryAutoMatchDisabled: true })
    const expected = JSON.parse(JSON.stringify(expense.items[0]))
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file: source })
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    await wrapper.find('.el-table__row').get('[data-testid="edit-reimbursement-material"]').trigger('click')
    await flushPromises()
    const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find((entry) => entry.props('title') === '编辑')!
    await dialog.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    await flushPromises()
    expect(expense.items[0]).toMatchObject(expected)
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('changing an attachment to an invoice respects edits made while OCR is pending (%s)', async (editedDuringRecognition) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = [serverFile('file-1', '需修正用途.pdf', 'ATTACHMENT_ONLY')]
    const classified = { ...drafts.files[0]!, role: 'EXPENSE_SOURCE' as const }
    const recognized = recognizedFile('file-1', '需修正用途.pdf')
    const pending = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file: classified })
    vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(pending.promise)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get('[data-testid="edit-reimbursement-material"]').trigger('click')
    const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find((entry) => entry.props('title') === '编辑')!
    dialog.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'expense')
    await flushPromises()
    await dialog.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    await vi.waitFor(() => expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce())
    if (editedDuringRecognition) {
      expense.upsertDraftOcrItem(recognized)
      Object.assign(expense.items[0]!, { amount: '455.00', description: '员工刚才修正' })
    }
    pending.resolve({ draftId: 'draft-1', revision: 3, file: recognized })
    await flushPromises()
    expect(expense.items).toHaveLength(1)
    expect(expense.items[0]?.amount).toBe(editedDuringRecognition ? '455.00' : '454.00')
    if (editedDuringRecognition) expect(expense.items[0]?.description).toBe('员工刚才修正')
    expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('retries an unclassified material and inserts its recovered invoice without another upload', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = [serverFile('file-1', '模糊材料.pdf', 'ATTACHMENT_ONLY', {
      materialClassification: { status: 'needs_confirmation', kind: 'unknown', reason: null, pageCount: 1 },
    })]
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file: recognizedFile('file-1', '模糊材料.pdf') })
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await wrapper.findAll('button').find((button) => button.text() === '重新识别')!.trigger('click')
    await flushPromises()
    expect(expense.items).toHaveLength(1)
    expect(expense.items[0]?.sourceFileId).toBe('file-1')
    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('preselects a successful payment proof upload until confirmed, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'hotel', name: '住宿费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.upsertManualItem({ category: 'hotel', description: '酒店住宿', date: '2026-09-01', displayDate: '2026-09-01', amount: '600.00', receiptCount: 1 })
    const proof = serverFile('payment-1', '付款截图.jpg', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    const pending = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
    vi.mocked(uploadReimbursementDraftFile).mockReturnValueOnce(pending.promise)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    const picker = await openProofPicker(wrapper)
    expect(picker.get('[data-testid="proof-picker-upload"]').classes()).toContain('is-plain')
    await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
    await selectFiles(wrapper, 'durable-payment-proof-input', [new File(['image'], proof.name, { type: 'image/jpeg' })])
    expect(expense.items[0]?.paymentProofFileIds ?? []).toEqual([])
    expect(wrapper.text()).toContain('待补付款凭证')
    pending.resolve({ draftId: 'draft-1', revision: 2, file: proof })
    await flushPromises()
    expect(expense.items[0]?.paymentProofFileIds ?? []).toEqual([])
    expect(picker.findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')).toEqual([proof.id])
    await picker.findAll('button').find(button => button.text() === '取消')!.trigger('click')
    expect(expense.items[0]?.paymentProofFileIds ?? []).toEqual([])
    await openProofPicker(wrapper)
    expect(picker.findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')).toEqual([])
    await confirmProofSelection(wrapper, [proof.id])
    expect(expense.items[0]?.paymentProofFileIds).toEqual([proof.id])
    expect(wrapper.text()).not.toContain('待补付款凭证')
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    expect(uploadReimbursementDraftFile).toHaveBeenCalledWith('draft-1', 1, expect.any(File), expect.objectContaining({ role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof' }))
    await openProofPicker(wrapper)
    await confirmProofSelection(wrapper, [])
    expect(expense.items[0]?.paymentProofFileIds).toEqual([])
    expect(drafts.files.map((file) => file.id)).toContain('payment-1')
    expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('待补付款凭证')
    wrapper.unmount()
  })

  it.each([false, true])('explains why uploads are disabled at the attachment limit, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    expense.setReceiptUploadLimits({ ...expense.receiptUploadLimits, maxFiles: 1 })
    expense.upsertManualItem({ category: 'local_transport', transportType: 'ride_hailing',
      description: '合成网约车', date: '2026-09-01', displayDate: '2026-09-01', amount: '600.00', receiptCount: 1 })
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = [serverFile('existing', '已有票据.jpg', 'ATTACHMENT_ONLY')]
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      const picker = await openProofPicker(wrapper)
      const expectDisabledReason = (testId: string) => {
        const upload = wrapper.get(`[data-testid="${testId}"]`)
        expect(upload.attributes()).toHaveProperty('disabled')
        const hint = upload.attributes('aria-describedby')
        expect(wrapper.get(`[id="${hint}"]`).text()).toBe('本次报销已达到 1 个附件上限')
      }
      expectDisabledReason('proof-picker-upload')
      expect(picker.text()).not.toContain('请先上传')
      await picker.findAll('button').find(button => button.text() === '取消')!.trigger('click')
      await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
      expectDisabledReason('manual-receipt-upload')
      expectDisabledReason('editor-itinerary-upload')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('rechecks manual receipt slots before retry and keeps existing selections, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'office', name: '办公费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = Array.from({ length: 100 }, (_, index) =>
      serverFile(`receipt-${index}`, `合成票据 ${index}.png`, 'ATTACHMENT_ONLY'))
    const ids = drafts.files.map(file => file.id)
    const retried = serverFile('receipt-retried', '合成重试.png', 'ATTACHMENT_ONLY')
    vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce({
      isAxiosError: true, response: { status: 504, data: {
        requestId: 'synthetic-receipt-limit-retry',
        error: { message: '票据上传超时' },
      } },
    })
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: retried })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await wrapper.findAll('button').find(button => button.text() === '手动添加')!.trigger('click')
      const selector = wrapper.findAllComponents({ name: 'ElFormItem' })
        .find(field => field.props('label') === '票据照片/文件')!.findComponent({ name: 'ExpenseFileSelect' })
      selector.vm.$emit('update:modelValue', ids.slice(0, 99))
      await flushPromises()
      const upload = wrapper.get('[data-testid="manual-receipt-upload"]')
      expect(upload.attributes('disabled')).toBeUndefined()
      await upload.trigger('click')
      await selectFiles(wrapper, 'manual-receipt-input', [new File(['image'], retried.name, { type: 'image/png' })])
      await flushPromises()
      const failure = wrapper.get('[data-testid="editor-receipt-upload-failure"]')
      const retry = failure.findAll('button').find(button => button.text() === '重试上传')!
      selector.vm.$emit('update:modelValue', ids)
      await flushPromises()
      await retry.trigger('click')
      expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(1)
      expect(failure.text()).toContain('最多关联 100 份票据材料')
      expect(selector.props('modelValue')).toEqual(ids)
      selector.vm.$emit('update:modelValue', ids.slice(0, 99))
      await flushPromises()
      await retry.trigger('click')
      await flushPromises()
      expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(2)
      expect(selector.props('modelValue')).toEqual([...ids.slice(0, 99), retried.id])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('counts only successful files against the remaining payment proof slots, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'hotel', name: '住宿费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = Array.from({ length: 99 }, (_, index) => serverFile(`proof-${index}`, `凭证 ${index}.jpg`,
      'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' }))
    const existingIds = drafts.files.map(file => file.id)
    expense.upsertManualItem({ category: 'hotel', description: '酒店住宿', date: '2026-09-01',
      displayDate: '2026-09-01', amount: '600.00', receiptCount: 1, paymentProofFileIds: existingIds })
    const proof = serverFile('new-proof', '新凭证.jpg', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce({ isAxiosError: true, response: { data: {
      requestId: 'synthetic-duplicate-proof',
      error: { code: 'REIMBURSEMENT_FILE_DUPLICATE', message: '该文件已上传' },
    } } }).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: proof })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      const picker = await openProofPicker(wrapper)
      await picker.get('[data-testid="proof-picker-upload"]').trigger('click')
      await selectFiles(wrapper, 'durable-payment-proof-input', ['重复凭证.jpg', proof.name, '额外凭证.jpg']
        .map(name => new File(['image'], name, { type: 'image/jpeg' })))
      await flushPromises()
      expect(vi.mocked(uploadReimbursementDraftFile).mock.calls.map(([, , file]) => file.name))
        .toEqual(['重复凭证.jpg', proof.name])
      expect(expense.items[0]?.paymentProofFileIds).toEqual(existingIds)
      expect(picker.findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')).toEqual([...existingIds, proof.id])
      const statuses = picker.get('.association-upload-status')
      expect(statuses.findAll('p').map(row => row.text())).toEqual([
        '已跳过 1 份重复文件',
        '新凭证.jpg · 已完成',
        '额外凭证.jpg · 每笔费用最多关联 100 份付款凭证',
      ])
      expect(statuses.find('.field-error, .request-reference').exists()).toBe(false)
      const batch = wrapper.get('[data-testid="batch-progress"]')
      expect(batch.get('[data-stage="upload"] strong').text()).toBe('1 份')
      expect(batch.text()).toContain('超出关联上限 1 份')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('adds a manual expense and saves a selected payment proof, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'other', name: '其他费用', order: 1, manualSelectable: true }]
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const proof = serverFile('payment-card-fee', '银行付款凭证.jpg', 'ATTACHMENT_ONLY', {
      attachmentKind: 'payment_proof',
      paymentDetails: { amount: '50.00', date: '2026-07-09', description: '制卡费', categoryId: null },
      materialClassification: { status: 'classified', kind: 'payment_proof', reason: null, pageCount: 1 },
      ocrStatus: 'COMPLETE',
    })
    drafts.files = [proof]
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      const pending = wrapper.get('.receipt-row--association')
      expect(pending.findAll('.receipt-actions button').map(button => button.text()))
        .toEqual(['关联费用', '编辑', '删除'])
      expect(expense.items).toHaveLength(0)
      await wrapper.get('.manual-item-button').trigger('click')
      await flushPromises()

      const dialog = wrapper.findAllComponents({ name: 'ElDialog' })
        .find(entry => entry.props('title') === '新增费用明细')!
      const form = (label: string) => dialog.findAllComponents({ name: 'ElFormItem' }).find(entry => entry.props('label') === label)!
      const date = form('发生日期').findComponent({ name: 'ElDatePicker' })
      const description = form('说明').findComponent({ name: 'ElInput' })
      const amount = form('金额（元）').findComponent({ name: 'ElInput' })
      const payment = form('付款凭证').findComponent({ name: 'ElSelect' })
      expect([date.props('modelValue'), description.props('modelValue'), amount.props('modelValue')]).toEqual(['', '', ''])
      expect(payment.props('modelValue')).toEqual([])
      date.vm.$emit('update:modelValue', '2026-07-09')
      description.vm.$emit('update:modelValue', '制卡费')
      amount.vm.$emit('update:modelValue', '52.001')
      payment.vm.$emit('update:modelValue', [proof.id])
      const save = dialog.findAll('button').find(button => button.text() === '保存')!
      const error = vi.spyOn(shortNotice, 'error')
      await save.trigger('click')
      await vi.waitFor(() => expect(form('金额（元）').get('.el-form-item__error').text()).toContain('最多两位小数'))
      expect(expense.items).toHaveLength(0)
      expect(error).not.toHaveBeenCalled()

      amount.vm.$emit('update:modelValue', '52.00')
      await save.trigger('click')
      await flushPromises()
      expect(expense.items).toHaveLength(1)
      expect(expense.items[0]).toMatchObject({
        source: 'manual', category: 'other', date: '2026-07-09', amount: '52.00',
        description: '制卡费', receiptCount: 1, paymentProofFileIds: [proof.id],
      })
      expect(expense.items[0]!.sourceFileId).toBeUndefined()
      expect(wrapper.find('.receipt-row--association').exists()).toBe(false)
      const saved = { ...draft(2), input: { ...draft().input, items: expense.buildDraftExpenseItems() } }
      expense.hydrateFromDraft(saved, drafts.files)
      await flushPromises()
      expect(expense.items[0]).toMatchObject({ source: 'manual', amount: '52.00', paymentProofFileIds: [proof.id] })
      expect(wrapper.get('[data-testid="payment-proof-attached"]').text()).toContain(proof.name)
    } finally { wrapper.unmount() }
  })

  it('uploads multiple hotel bills, reuses one for another stay and keeps manual expenses when unlinked', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'lodging', name: '住宿费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    for (const description of ['住宿一', '住宿二']) expense.upsertManualItem({ category: 'lodging', description, date: '2026-09-01', displayDate: '2026-09-01', amount: '100.00', receiptCount: 1 })
    vi.mocked(uploadReimbursementDraftFile).mockImplementation(async (draftId, revision, file) => ({
      draftId, revision: revision + 1,
      file: serverFile(file.name, file.name, 'ATTACHMENT_ONLY', { attachmentKind: 'hotel_bill' }),
    }))
    vi.mocked(recognizeReimbursementDraftFile).mockImplementation(async (draftId, fileId, input) => ({
      draftId, revision: input.expectedRevision + 1,
      file: serverFile(fileId, fileId, 'ATTACHMENT_ONLY', { attachmentKind: 'hotel_bill', ocrStatus: 'FAILED', hotelBillDetails: { warnings: ['HOTEL_BILL_INCOMPLETE'] } }),
    }))
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    await openProofPicker(wrapper, '住宿明细')
    await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
    await selectFiles(wrapper, 'durable-hotel-bill-input', [new File(['a'], 'hotel-a.pdf', { type: 'application/pdf' }), new File(['b'], 'hotel-b.pdf', { type: 'application/pdf' })])
    await flushPromises()
    expect(expense.items).toHaveLength(2)
    expect(expense.items[0]!.hotelBillFileIds ?? []).toEqual([])
    await confirmProofSelection(wrapper, ['hotel-a.pdf', 'hotel-b.pdf'], '住宿明细')
    expect(wrapper.text()).not.toContain('住宿信息识别不完整')
    await openProofPicker(wrapper, '住宿明细', 1)
    await confirmProofSelection(wrapper, ['hotel-a.pdf'], '住宿明细')
    expect(expense.items[1]!.hotelBillFileIds).toEqual(['hotel-a.pdf'])
    expense.removeDraftFileAssociation('hotel-a.pdf')
    expect(expense.items.map((item) => item.amount)).toEqual(['100.00', '100.00'])
    expect(expense.items.map((item) => item.hotelBillFileIds)).toEqual([['hotel-b.pdf'], []])
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => [false, true].map(failure => ({ mobile, failure }))))(
    'keeps existing proofs while adding another through the association dialog, mobile=$mobile failure=$failure', async ({ mobile, failure }) => {
      const expense = useExpenseStore()
      expense.categories = [{ id: 'other', name: '其他', order: 1, manualSelectable: true }]
      const drafts = useReimbursementDraftStore()
      drafts.currentDraft = draft(8)
      const existing = serverFile('payment-1', '已关联付款.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
      const added = serverFile('payment-2', '补充付款.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
      drafts.files = [existing]
      expense.upsertManualItem({ category: 'other', description: '需要补充凭证的费用', date: '2026-09-01',
        displayDate: '2026-09-01', amount: '680.00', receiptCount: 1, paymentProofFileIds: [existing.id] })
      const pending = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
      vi.mocked(uploadReimbursementDraftFile).mockReturnValueOnce(pending.promise)
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      try {
        await flushPromises()
        const group = wrapper.get('[data-testid="payment-proof-group"]')
        const heading = group.get('.expense-material-group__heading')
        expect(group.find('[data-testid="payment-proof-needed"]').exists()).toBe(false)
        const add = heading.findAll('button').find(button => button.text() === '关联付款凭证')!
        expect(add.isVisible()).toBe(true)
        await add.trigger('click')
        await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
        await selectFiles(wrapper, 'durable-payment-proof-input', [new File(['image'], added.name, { type: 'image/png' })])
        expect(expense.items[0]?.paymentProofFileIds).toEqual([existing.id])
        if (failure) pending.reject({
          isAxiosError: true,
          response: { status: 504, data: {
            requestId: 'synthetic-proof-timeout',
            error: { code: 'FILE_UPLOAD_TIMEOUT', message: '补充付款凭证上传超时' },
          } },
        })
        else pending.resolve({ draftId: 'draft-1', revision: 9, file: added })
        await flushPromises()
        expect(expense.items[0]?.paymentProofFileIds).toEqual([existing.id])
        if (!failure) {
          const picker = proofPicker(wrapper)
          expect(picker.findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')).toEqual([existing.id, added.id])
          await picker.findAll('button').find(button => button.text() === '确认关联')!.trigger('click')
          expect(expense.items[0]?.paymentProofFileIds).toEqual([existing.id, added.id])
        }
        expect(expense.items[0]?.amount).toBe('680.00')
        expect(group.text()).toContain(existing.name)
        if (failure) {
          const failed = wrapper.get('.association-upload-status .batch-file--upload-failed')
          expect(failed.text()).toContain('补充付款凭证上传超时')
          expect(failed.get('.request-reference').text()).toContain('synthetic-proof-timeout')
          expect(failed.find('[aria-label="复制请求编号"]').exists()).toBe(true)
        } else expect(group.text()).toContain(added.name)
        expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
        expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  const proofCases = [
    { kind: 'payment_proof', label: '付款凭证', field: 'paymentProofFileIds', category: 'other' },
    { kind: 'hotel_bill', label: '住宿明细', field: 'hotelBillFileIds', category: 'lodging' },
    { kind: 'waybill', label: '运单明细', field: 'waybillFileIds', category: 'employee_welfare' },
  ] as const

  it.each([false, true].flatMap(mobile => proofCases.map(proof => ({ ...proof, mobile }))))(
    'preserves the $kind upload and discards only pending checkbox changes on cancel, mobile=$mobile',
    async ({ kind, label, field, category, mobile }) => {
      const expense = useExpenseStore()
      const drafts = useReimbursementDraftStore()
      drafts.currentDraft = { ...draft(8), status: 'REVIEW_READY' }
      expense.categories = [{ id: category, name: label, order: 1, manualSelectable: true }]
      const original = serverFile('proof-old', '原有关联合成材料.pdf', 'ATTACHMENT_ONLY', {
        attachmentKind: kind, sizeBytes: 2048,
      })
      const uploaded = serverFile('proof-new', '新增合成材料.pdf', 'ATTACHMENT_ONLY', { attachmentKind: kind })
      drafts.files = [original]
      expense.upsertManualItem({ category, welfareType: category === 'employee_welfare' ? 'express' : undefined,
        description: '保留日期金额说明', date: '2026-09-01', displayDate: '2026-09-01', amount: '600.00',
        receiptCount: 1, [field]: [original.id] })
      const before = expense.buildDraftExpenseItems()
      vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 9, file: uploaded })
      vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 10,
        file: { ...uploaded, ocrStatus: 'COMPLETE' } })
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      try {
        await flushPromises()
        const picker = await openProofPicker(wrapper, label)
        const list = picker.get('[data-testid="proof-material-list"]')
        expect(list.text()).toContain(original.name)
        expect(list.text()).not.toContain('2 KiB')
        expect(wrapper.get('[data-testid="proof-picker-summary"]').text()).toContain('保留日期金额说明')
        const upload = picker.get('[data-testid="proof-picker-upload"]')
        expect(upload.text()).toContain('上传' + label)
        expect(upload.classes()).toContain('is-plain')
        expect(picker.find('.material-association-dialog--mobile').exists()).toBe(mobile)
        await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
        await selectFiles(wrapper, `durable-${kind.replaceAll('_', '-')}-input`, [new File(['synthetic'], uploaded.name, { type: 'application/pdf' })])
        await flushPromises()
        expect(picker.props('modelValue')).toBe(true)
        expect(picker.findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')).toEqual([original.id, uploaded.id])
        expect(expense.buildDraftExpenseItems()).toEqual(before)
        expect(drafts.files.map(file => file.id)).toEqual([original.id, uploaded.id])
        expect(recognizeReimbursementDraftFile).toHaveBeenCalledTimes(kind === 'payment_proof' ? 0 : 1)
        picker.findComponent({ name: 'ElCheckboxGroup' }).vm.$emit('update:modelValue', [uploaded.id])
        await flushPromises()
        await picker.findAll('button').find(button => button.text() === '取消')!.trigger('click')
        expect(expense.buildDraftExpenseItems()).toEqual(before)
        expect(drafts.files.map(file => file.id)).toContain(uploaded.id)
        await openProofPicker(wrapper, label)
        expect(picker.findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')).toEqual([original.id])
        await confirmProofSelection(wrapper, [original.id, uploaded.id], label)
        expect(expense.items[0]![field]).toEqual([original.id, uploaded.id])
        expect(expense.items[0]).toMatchObject({ description: '保留日期金额说明', date: '2026-09-01', amount: '600.00', receiptCount: 1 })
        expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => ['purpose', 'association'].map(change => ({ mobile, change }))))(
    'requires a fresh check when proof $change changes while the dialog is open, mobile=$mobile', async ({ mobile, change }) => {
      const expense = useExpenseStore()
      const drafts = useReimbursementDraftStore()
      drafts.currentDraft = draft(8)
      expense.categories = [{ id: 'other', name: '其他', order: 1, manualSelectable: true }]
      const files = ['old', 'new', 'concurrent'].map(id => serverFile(id, `${id}.pdf`, 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' }))
      drafts.files = files
      expense.upsertManualItem({ category: 'other', description: '合成费用', date: '2026-09-01', displayDate: '2026-09-01',
        amount: '600.00', receiptCount: 1, paymentProofFileIds: ['old'] })
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      try {
        await flushPromises()
        const picker = await openProofPicker(wrapper)
        picker.findComponent({ name: 'ElCheckboxGroup' }).vm.$emit('update:modelValue', ['new'])
        if (change === 'purpose') drafts.files[1]!.attachmentKind = 'other'
        else expense.items[0]!.paymentProofFileIds = ['concurrent']
        await flushPromises()
        await picker.findAll('button').find(button => button.text() === '确认关联')!.trigger('click')
        expect(picker.props('modelValue')).toBe(true)
        expect(picker.getComponent(ActionableAlert).get('[role="alert"]').text()).toContain(change === 'purpose' ? '用途已变化' : '关联已变化')
        expect(expense.items[0]!.paymentProofFileIds).toEqual(change === 'purpose' ? ['old'] : ['concurrent'])
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => ['proof', 'global'].map(next => ({ mobile, next }))))(
    'retains a failed upload and retries only that file after a later $next upload, mobile=$mobile', async ({ mobile, next }) => {
      const expense = useExpenseStore()
      const drafts = useReimbursementDraftStore()
      drafts.currentDraft = draft()
      expense.categories = [{ id: 'other', name: '其他', order: 1, manualSelectable: true }]
      expense.upsertManualItem({ category: 'other', description: '合成费用', date: '2026-09-01', displayDate: '9月1日', amount: '600.00', receiptCount: 1 })
      const failed = new File(['synthetic-failed'], 'failed-file.pdf', { type: 'application/pdf' })
      const added = serverFile('next-file', 'next-file.pdf', 'ATTACHMENT_ONLY', { attachmentKind: next === 'proof' ? 'payment_proof' : 'other' })
      const retried = serverFile('retry-file', failed.name, 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
      const upload = vi.spyOn(drafts, 'uploadFile').mockRejectedValueOnce(new Error('合成网络中断'))
        .mockImplementationOnce(async () => { drafts.files.push(added); return { draftId: 'draft-1', revision: 2, file: added } })
        .mockImplementationOnce(async () => { drafts.files.push(retried); return { draftId: 'draft-1', revision: 3, file: retried } })
      vi.spyOn(drafts, 'finishFilePipeline').mockResolvedValue(true)
      vi.spyOn(drafts, 'recognizeFile').mockResolvedValue({ draftId: 'draft-1', revision: 3, file: { ...added, ocrStatus: 'COMPLETE' } })
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      try {
        await flushPromises(); await openProofPicker(wrapper)
        await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
        await selectFiles(wrapper, 'durable-payment-proof-input', [failed]); await flushPromises()
        await proofPicker(wrapper).findAll('button').find(button => button.text() === '取消')!.trigger('click')
        if (next === 'proof') {
          await openProofPicker(wrapper)
          await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
          await selectFiles(wrapper, 'durable-payment-proof-input', [new File(['second'], added.name, { type: 'application/pdf' })])
          await proofPicker(wrapper).findAll('button').find(button => button.text() === '取消')!.trigger('click')
        } else await selectFiles(wrapper, 'durable-expense-input', [new File(['second'], added.name, { type: 'application/pdf' })])
        await flushPromises()
        const state = wrapper.vm as unknown as { hasUnpersistedFailedUploads: boolean }
        expect(state.hasUnpersistedFailedUploads).toBe(true)
        const failedRow = wrapper.findAll('[data-testid="batch-file"]').find(row => row.text().includes(failed.name))!
        expect(failedRow.text()).toContain('合成网络中断')
        expect(drafts.files.map(file => file.id)).toEqual([added.id])
        await failedRow.findAll('button').find(button => button.text() === '重试上传')!.trigger('click'); await flushPromises()
        expect(upload).toHaveBeenCalledTimes(3)
        expect(upload.mock.calls.map(args => args[0].name)).toEqual([failed.name, added.name, failed.name])
        expect(upload.mock.calls[2]![0]).toBe(failed)
        expect(state.hasUnpersistedFailedUploads).toBe(false)
        expect(drafts.files.map(file => file.id)).toEqual([added.id, retried.id])
        expect(expense.items[0]?.paymentProofFileIds ?? []).toEqual([])
      } finally { wrapper.unmount() }
    })

  it.each([false, true])('retains local failed files when clearing only uploaded material, mobile=%s', async mobile => {
    const expense = useExpenseStore(), drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.categories = [{ id: 'other', name: '其他', order: 1, manualSelectable: true }]
    expense.upsertManualItem({ category: 'other', description: '合成费用', date: '2026-09-01', displayDate: '9月1日', amount: '600.00', receiptCount: 1 })
    drafts.files = [serverFile('saved', '已上传附件.pdf', 'ATTACHMENT_ONLY')]
    vi.spyOn(drafts, 'uploadFile').mockRejectedValueOnce(new Error('合成网络中断'))
    vi.spyOn(drafts, 'clearFiles').mockImplementation(async () => { drafts.files = []; return { draftId: 'draft-1', revision: 2, deletedFileIds: ['saved'] } })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises(); await openProofPicker(wrapper)
      await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
      await selectFiles(wrapper, 'durable-payment-proof-input', [new File(['failed'], '保留失败文件.pdf', { type: 'application/pdf' })]); await flushPromises()
      await proofPicker(wrapper).findAll('button').find(button => button.text() === '取消')!.trigger('click')
      await wrapper.findAll('button').find(button => button.text() === '清空文件')!.trigger('click'); await flushPromises()
      expect(drafts.files).toEqual([])
      expect(wrapper.get('[data-testid="batch-progress"]').text()).toContain('保留失败文件.pdf')
      expect((wrapper.vm as unknown as { hasUnpersistedFailedUploads: boolean }).hasUnpersistedFailedUploads).toBe(true)
      await wrapper.get('[data-testid="batch-progress"]').findAll('button').find(button => button.text() === '移除')!.trigger('click')
      expect((wrapper.vm as unknown as { hasUnpersistedFailedUploads: boolean }).hasUnpersistedFailedUploads).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('retains a rejected main upload without retrying or counting it, mobile=%s', async mobile => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const valid = serverFile('replacement', '重选的文件.png', 'ATTACHMENT_ONLY', { ocrStatus: 'COMPLETE' })
    const upload = vi.spyOn(drafts, 'uploadFile')
      .mockRejectedValueOnce(new ReportedApiError('INVALID_IMAGE', '图片解码失败', 'synthetic-batch-invalid-image'))
      .mockImplementationOnce(async () => {
        drafts.files.push(valid)
        return { draftId: 'draft-1', revision: 2, file: valid }
      })
    vi.spyOn(drafts, 'finishFilePipeline').mockResolvedValue(true)
    const recognize = vi.spyOn(drafts, 'recognizeFile').mockResolvedValue({ draftId: 'draft-1', revision: 2, file: valid })
    vi.spyOn(drafts, 'clearFiles').mockImplementation(async () => {
      drafts.files = []
      return { draftId: 'draft-1', revision: 3, deletedFileIds: [valid.id] }
    })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await selectFiles(wrapper, 'durable-expense-input', [new File(['bad'], '损坏材料.png', { type: 'image/png' })])
      await flushPromises()
      const batch = wrapper.get('[data-testid="batch-progress"]')
      const rejected = batch.get('[data-testid="batch-file"]')
      expect(rejected.text()).toContain('图片损坏或格式无效，请更换文件')
      expect(rejected.text()).toContain('synthetic-batch-invalid-image')
      expect(rejected.find('[data-batch-retry]').exists()).toBe(false)
      expect(batch.find('[role="progressbar"]').exists()).toBe(false)
      const state = wrapper.vm as unknown as { hasUnpersistedFailedUploads: boolean }
      expect(state.hasUnpersistedFailedUploads).toBe(true)

      await selectFiles(wrapper, 'durable-expense-input', [new File(['valid'], valid.name, { type: 'image/png' })])
      await flushPromises()
      expect(upload).toHaveBeenCalledTimes(2)
      expect(recognize).toHaveBeenCalledOnce()
      expect(batch.get('[data-stage="upload"] strong').text()).toBe('1 份')
      expect(batch.get('[data-stage="recognition"] strong').text()).toBe('1 份')
      expect(state.hasUnpersistedFailedUploads).toBe(true)

      await wrapper.get('.clear-files-button').trigger('click')
      await flushPromises()
      expect(drafts.files).toEqual([])
      expect(batch.get('[data-testid="batch-file"]').text()).toContain('损坏材料.png')
      expect(state.hasUnpersistedFailedUploads).toBe(true)
      await batch.findAll('button').find(button => button.text() === '移除')!.trigger('click')
      expect(state.hasUnpersistedFailedUploads).toBe(false)
      expect(wrapper.find('[data-testid="batch-progress"]').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('continues keyboard navigation across rejected and retryable upload removals, mobile=%s', async mobile => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const upload = vi.spyOn(drafts, 'uploadFile')
      .mockRejectedValueOnce(new ReportedApiError('INVALID_IMAGE', '图片解码失败', 'synthetic-rejected-first'))
      .mockRejectedValueOnce(new Error('合成网络超时'))
      .mockRejectedValueOnce(new ReportedApiError('INVALID_IMAGE', '图片解码失败', 'synthetic-rejected-last'))
    vi.spyOn(drafts, 'finishFilePipeline').mockResolvedValue(true)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, attachTo: document.body, global: { plugins: [pinia, ElementPlus] } })
    try {
      await selectFiles(wrapper, 'durable-expense-input', ['首张损坏.png', '超时.png', '末张损坏.png']
        .map(name => new File(['fixture'], name, { type: 'image/png' })))
      await flushPromises()
      const rows = () => wrapper.findAll('[data-testid="batch-file"]')
      for (const index of [0, 1, 0]) {
        const remove = rows()[index]!.get<HTMLButtonElement>('.batch-progress-actions .el-button--danger')
        remove.element.focus()
        await remove.trigger('click')
        await flushPromises()
        if (rows().length) {
          expect(rows()[0]!.text()).toContain('超时.png')
          expect(document.activeElement).toBe(rows()[0]!.element)
        }
      }
      const uploadButton = wrapper.get(mobile ? '.mobile-upload-button' : '.receipt-upload-button')
      expect(document.activeElement).toBe(uploadButton.element)
      expect(wrapper.find('[data-testid="batch-progress"]').exists()).toBe(false)
      expect(upload).toHaveBeenCalledTimes(3)
    } finally { wrapper.unmount() }
  })

  it('reuses a shared payment proof and changing the amount does not delete its link', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'hotel', name: '住宿费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = [serverFile('payment-1', '合并付款.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })]
    for (const description of ['住宿一', '住宿二']) expense.upsertManualItem({ category: 'hotel', description, date: '2026-09-01', displayDate: '2026-09-01', amount: '600.00', receiptCount: 1 })
    expense.items[1]!.paymentProofFileIds = ['payment-1']
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    const picker = await openProofPicker(wrapper)
    picker.findComponent({ name: 'ElCheckboxGroup' }).vm.$emit('update:modelValue', ['payment-1'])
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text() === '确认关联')!.trigger('click')
    expect(expense.items.map((item) => item.paymentProofFileIds)).toEqual([['payment-1'], ['payment-1']])
    expense.items[0]!.amount = '100.00'
    await flushPromises()
    expect(expense.items[0]?.paymentProofFileIds).toEqual(['payment-1'])
    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('returns focus to the visible expense when its material editor closes, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = recognizedFile('source-1', '合成铁路票据.jpg')
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    const wrapper = mount(ExpenseItemsCard, {
      attachTo: document.body, props: { mobile }, global: { plugins: [pinia, ElementPlus] },
    })
    try {
      await flushPromises()
      const rowSelector = mobile ? '.expense-mobile-card' : '.el-table__row'
      const edit = wrapper.get<HTMLButtonElement>(`${rowSelector} [data-testid="edit-reimbursement-material"]`)
      const description = wrapper.get<HTMLElement>('.expense-mobile-card [data-expense-focus-id]').element
      vi.spyOn(description, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
      edit.element.focus()
      await edit.trigger('click')
      await flushPromises()
      const dialog = materialEditor(wrapper)
      dialog.vm.$emit('update:modelValue', false)
      dialog.vm.$emit('closed')
      await flushPromises()
      expect(document.activeElement).toBe(description)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('edits recognized shipment data directly and keeps the expense untouched, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const original = { kind: 'waybill' as const, total: '30.00', shipments: [
      { number: 'SF0000000012345', date: '2026-11-10', amount: '12.00', senderCity: '示例市' },
      { number: 'SF0000000012346', date: '2026-11-11', amount: '18.00', recipientCity: '示例市' },
    ] }
    const waybill = serverFile('waybill-1', '合成运单明细.pdf', 'ATTACHMENT_ONLY', {
      attachmentKind: 'waybill', waybillDetails: original, ocrStatus: 'COMPLETE',
    })
    drafts.files = [waybill]
    expense.items = [{ id: 'express-1', source: 'manual', category: 'employee_welfare', welfareType: 'express',
      date: '2026-11-10', displayDate: '11月10日', description: '寄送资料', amount: '30.00', receiptCount: 1,
      waybillFileIds: [waybill.id] }]
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 9,
      file: { ...waybill, materialEdits: { kind: 'waybill', total: null } },
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const edit = wrapper.get(`${mobile ? '.expense-mobile-card' : '.el-table__row'} [aria-label="运单明细"] [data-testid="edit-reimbursement-material"]`)
      await edit.trigger('click')
      await flushPromises()
      const editor = materialEditor(wrapper)
      const total = () => editor.get<HTMLInputElement>('input[aria-label="发票合计"]')
      expect(total().element.value).toBe('30.00')
      const rows = editor.findAll('.material-edit-row-toggle')
      expect(rows).toHaveLength(2)
      for (const row of rows) {
        expect(row.get('.material-edit-row-toggle__action').classes()).toEqual(
          expect.arrayContaining(['el-button--primary', 'is-plain']),
        )
      }
      expect(editor.find('input[aria-label="运单号码"]').exists()).toBe(false)
      await rows[0]!.trigger('click')
      expect(rows[0]!.get('.material-edit-row-toggle__action').text()).toBe('收起')
      expect(editor.get<HTMLInputElement>('input[aria-label="运单号码"]').element.value).toBe(original.shipments[0]!.number)
      expect(editor.get<HTMLInputElement>('input[aria-label="本单运费"]').element.value).toBe('12.00')
      await rows[1]!.trigger('click')
      expect(editor.get<HTMLInputElement>('input[aria-label="运单号码"]').element.value).toBe(original.shipments[1]!.number)
      await total().setValue('')
      await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      expect(updateReimbursementDraftFile).toHaveBeenCalledWith('draft-1', waybill.id, {
        expectedRevision: 8, materialEdits: { kind: 'waybill', total: null },
      }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
      expect(drafts.files[0]!.waybillDetails).toEqual(original)
      expect(expense.items[0]).toMatchObject({ amount: '30.00', receiptCount: 1, waybillFileIds: [waybill.id] })
      await edit.trigger('click')
      await flushPromises()
      expect(total().element.value).toBe('')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('blocks a checkout earlier than check-in and lets it be left blank, mobile=%s', async mobile => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const hotel = serverFile('hotel-dates', '合成住宿明细.pdf', 'ATTACHMENT_ONLY', {
      attachmentKind: 'hotel_bill', hotelBillDetails: { checkIn: '2026-11-10', checkOut: '2026-11-12' },
      ocrStatus: 'COMPLETE',
    })
    drafts.files = [hotel]
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 9, file: { ...hotel, materialEdits: { kind: 'hotel_bill', checkOut: null } },
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await wrapper.get('.receipt-row--association [data-testid="edit-reimbursement-material"]').trigger('click')
      await flushPromises()
      const editor = materialEditor(wrapper)
      const checkoutField = editor.findAllComponents({ name: 'ElFormItem' })
        .find(field => field.props('label') === '离店日期')!
      const dateInput = checkoutField.get<HTMLInputElement>('input')
      const save = editor.findAll('button').find(button => button.text() === '保存')!
      for (const invalid of ['2026-11-31', '2026-02-29', '2026-13-01']) {
        await dateInput.setValue(invalid)
        await dateInput.trigger('blur')
        await save.trigger('click')
        expect(dateInput.element.value).toBe(invalid)
        expect(checkoutField.props('error')).toBe('请输入有效日期，格式为 YYYY-MM-DD')
        expect(updateReimbursementDraftFile).not.toHaveBeenCalled()
      }
      await dateInput.setValue('2026-11-09')
      await save.trigger('click')
      expect(checkoutField.props('error')).toBe('离店日期不能早于入住日期')
      expect(dateInput.attributes('aria-invalid')).toBe('true')
      await vi.waitFor(() => {
        expect(dateInput.attributes('aria-describedby')).toBe(checkoutField.get('[role="alert"]').attributes('id'))
      })
      expect(updateReimbursementDraftFile).not.toHaveBeenCalled()
      await dateInput.setValue('')
      await flushPromises()
      expect(dateInput.attributes('aria-invalid')).toBe('false')
      expect(dateInput.attributes('aria-describedby')).toBeUndefined()
      await save.trigger('click')
      await flushPromises()
      expect(updateReimbursementDraftFile).toHaveBeenCalledWith('draft-1', hotel.id, {
        expectedRevision: 8, materialEdits: { kind: 'hotel_bill', checkOut: null },
      }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('rejects an incomplete trip time and allows deliberate clearing, mobile=%s', async mobile => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const itinerary = recognizedItinerary('trip-time')
    const trip = (itinerary.ocrResult as ItineraryOcrResult).trips[0]!
    trip.time = '09:30:00'
    drafts.files = [itinerary]
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 9, file: itinerary,
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await wrapper.get('.receipt-row--association [data-testid="edit-reimbursement-material"]').trigger('click')
      await flushPromises()
      const editor = materialEditor(wrapper)
      const time = editor.get<HTMLInputElement>('input[aria-label="时间"]')
      const save = editor.findAll('button').find(button => button.text() === '保存')!
      expect(time.element.value).toBe('09:30:00')
      await time.setValue('09:')
      await save.trigger('click')
      expect(time.element.value).toBe('09:')
      expect(time.attributes('aria-invalid')).toBe('true')
      expect(updateReimbursementDraftFile).not.toHaveBeenCalled()
      await time.setValue('')
      await save.trigger('click')
      await flushPromises()
      expect(updateReimbursementDraftFile).toHaveBeenCalledWith('draft-1', itinerary.id, {
        expectedRevision: 8,
        materialEdits: { kind: 'itinerary', trips: [expect.objectContaining({ time: null })] },
      }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('validates itinerary dates and displays and searches an end-only date, mobile=%s', async mobile => {
    const drafts = useReimbursementDraftStore()
    const expense = useExpenseStore()
    drafts.currentDraft = draft(8)
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const itinerary = recognizedItinerary('trip-dates')
    drafts.files = [itinerary]
    expense.upsertManualItem({ category: 'local_transport', transportType: 'ride_hailing', description: 'Date test',
      date: '2026-11-10', displayDate: '2026-11-10', amount: '60.00', receiptCount: 1 })
    const edits = { kind: 'itinerary', startDate: null, endDate: '2026-08-31' } as const
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 9, file: { ...itinerary, materialEdits: edits },
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await wrapper.get('.receipt-row--association [data-testid="edit-reimbursement-material"]').trigger('click')
      await flushPromises()
      const editor = materialEditor(wrapper)
      const endDate = editor.get<HTMLInputElement>('input[aria-label="结束日期"]')
      const save = editor.findAll('button').find(button => button.text() === '保存')!
      await endDate.setValue(edits.endDate)
      await save.trigger('click')
      const endField = editor.findAllComponents({ name: 'ElFormItem' })
        .find(field => field.props('label') === '结束日期')!
      expect(endField.props('error')).toBe('结束日期不能早于开始日期')
      expect(updateReimbursementDraftFile).not.toHaveBeenCalled()
      await editor.get<HTMLInputElement>('input[aria-label="开始日期"]').setValue('')
      await save.trigger('click')
      await flushPromises()
      expect(updateReimbursementDraftFile).toHaveBeenCalledWith('draft-1', itinerary.id, {
        expectedRevision: 8, materialEdits: edits,
      }, expect.objectContaining({ signal: expect.any(AbortSignal) }))
      expect(wrapper.get('.receipt-row--association').text()).toContain(edits.endDate)
      await wrapper.findAll('button').find(button => button.text() === '关联行程单')!.trigger('click')
      await flushPromises()
      const picker = wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '关联行程单')!
      await picker.get<HTMLInputElement>('input[aria-label="搜索行程单"]').setValue(edits.endDate)
      expect(picker.get('[data-testid="proof-material-list"]').text()).toContain(itinerary.name)
      expect(picker.get('[data-testid="proof-material-list"]').text()).toContain(edits.endDate)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('disables material editing while persisted recognition is running, mobile=%s', async mobile => {
    const drafts = useReimbursementDraftStore()
    const expense = useExpenseStore()
    drafts.currentDraft = draft(8)
    expense.categories = [{ id: 'lodging', name: '住宿费', order: 1, manualSelectable: true }]
    const pending = serverFile('pending-hotel', '未关联住宿.pdf', 'ATTACHMENT_ONLY', {
      attachmentKind: 'hotel_bill', ocrStatus: 'RUNNING',
    })
    const linked = { ...pending, id: 'linked-hotel', name: '已关联住宿.pdf' }
    drafts.files = [pending, linked]
    expense.upsertManualItem({ category: 'lodging', description: '合成住宿费',
      date: '2026-11-10', displayDate: '2026-11-10', amount: '21.00',
      receiptCount: 1, hotelBillFileIds: [linked.id] })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const pendingRow = wrapper.get('[data-material-file-id="pending-hotel"]')
      expect(pendingRow.text()).toContain('识别中')
      const button = '[data-testid="edit-reimbursement-material"]'
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
      const attached = row.get('[data-testid="hotel-bill-attached"]')
      const status = attached.get('.expense-material-file__action-reason')
      expect(status.text()).toBe('材料识别中，完成后可编辑')
      expect(attached.get(button).attributes('aria-describedby')).toBe(status.attributes('id'))
      for (const entry of [pendingRow, attached]) {
        expect(entry.get(button).attributes('disabled')).toBeDefined()
        expect(entry.get(button).attributes('title')).toBe('材料识别中，完成后可编辑')
      }
      drafts.files = [{ ...pending, ocrStatus: 'COMPLETE' }, { ...linked, ocrStatus: 'COMPLETE' }]
      await flushPromises()
      expect(wrapper.get('[data-material-file-id="pending-hotel"]').get(button).attributes('disabled')).toBeUndefined()
      expect(row.get('[data-testid="hotel-bill-attached"]').get(button).attributes('disabled')).toBeUndefined()
      expect(attached.find('.expense-material-file__action-reason').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps edits disabled while generating an Excel preview, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.categories = [{ id: 'other', name: '其他', order: 1, manualSelectable: true }]
    const file = serverFile('excel-material', '合成材料.pdf', 'ATTACHMENT_ONLY')
    drafts.files = [file]
    expense.upsertManualItem({ category: 'other', description: '合成费用',
      date: '2026-11-10', displayDate: '2026-11-10', amount: '21.00', receiptCount: 1,
      receiptAttachmentFileIds: [file.id] })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
      const edit = row.get('[data-testid="edit-reimbursement-material"]')
      expect(edit.attributes('disabled')).toBeUndefined()
      drafts.downloadingPreview = true
      await flushPromises()
      expect(edit.attributes('disabled')).toBeDefined()
      const reason = wrapper.get(`[id="${edit.attributes('aria-describedby')}"]`)
      expect(reason.text()).toBe(mobile ? '请等待当前文件操作完成' : 'Excel 预览生成中')
      expect(row.find('.expense-material-file__action-reason').exists()).toBe(mobile)
      drafts.downloadingPreview = false
      await flushPromises()
      expect(edit.attributes('disabled')).toBeUndefined()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('can link an existing payment proof to an expense below the required amount, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'other', name: '其他', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const proof = serverFile('available-proof', '合成付款凭证.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    drafts.files = [proof]
    const lowAmountItemId = expense.upsertManualItem({
      category: 'other', description: '合成低金额费用', date: '2026-09-01', displayDate: '2026-09-01',
      amount: '120.00', receiptCount: 1,
    })
    const existingProofItemId = expense.upsertManualItem({
      category: 'other', description: '合成已有付款凭证费用', date: '2026-09-02', displayDate: '2026-09-02',
      amount: '620.00', receiptCount: 1, paymentProofFileIds: [proof.id],
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const rowSelector = mobile ? '.expense-mobile-card' : '.el-table__row'
      const row = wrapper.findAll(rowSelector).find(entry => entry.text().includes('合成低金额费用'))!
      expect(row.find('.expense-item-card__materials').exists()).toBe(false)
      await row.get('[data-testid="edit-expense-item"]').trigger('click')
      const editor = wrapper.findAllComponents({ name: 'ElDialog' })
        .find(dialog => dialog.props('title') === '编辑费用明细')!
      editor.findAllComponents({ name: 'ElFormItem' }).find(field => field.props('label') === '付款凭证')!
        .findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', [proof.id])
      await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      expect(expense.items.find(item => item.id === lowAmountItemId)?.paymentProofFileIds).toEqual([proof.id])
      expect(expense.items.find(item => item.id === existingProofItemId)?.paymentProofFileIds).toEqual([proof.id])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('links a pending proof to the chosen expense, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'office', name: '办公费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const proof = serverFile('loose-proof', '合成付款凭证.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    drafts.files = [proof]
    const first = expense.upsertManualItem({ category: 'office', description: '打印验收资料', date: '2026-09-01',
      displayDate: '2026-09-01', amount: '32.00', receiptCount: 1 })
    const second = expense.upsertManualItem({ category: 'office', description: '购买办公用品', date: '2026-09-02',
      displayDate: '2026-09-02', amount: '56.00', receiptCount: 1 })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      expect(wrapper.get('.receipt-card-heading').text()).toBe('费用明细')
      const file = wrapper.get('[data-material-file-id="loose-proof"]')
      if (mobile) {
        await file.get('button[aria-haspopup="dialog"]').trigger('click')
        const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find(entry => entry.props('title') === '关联费用')!
        await dialog.get('input[aria-label="搜索费用"]').setValue('不存在')
        expect(dialog.text()).toContain('未找到匹配的费用')
        await dialog.get('input[aria-label="搜索费用"]').setValue('验收 32')
        expect(dialog.findAll('.expense-association-option')).toHaveLength(1)
        await dialog.get('.expense-association-option').trigger('click')
      } else {
        await file.getComponent({ name: 'ElDropdown' }).vm.$emit('command', first)
      }
      expect(expense.items.find(item => item.id === first)?.paymentProofFileIds).toEqual([proof.id])
      expect(expense.items.find(item => item.id === second)?.paymentProofFileIds ?? []).toEqual([])
      expect(wrapper.find('[data-material-file-id="loose-proof"]').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps one recognition retry after linking a failed batch proof, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'lodging', name: '住宿费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const itemId = expense.upsertManualItem({ category: 'lodging', description: '合成住宿费用', date: '2026-09-01',
      displayDate: '2026-09-01', amount: '100.00', receiptCount: 1 })
    const file = serverFile('hotel-1', '合成住宿明细.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'hotel_bill' })
    const reason = '合成住宿明细读取失败'
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 2,
      file: {
        ...file, ocrStatus: 'FAILED',
        materialClassification: { status: 'confirmed', kind: 'hotel_bill', reason: null, pageCount: 1,
          error: { code: 'OCR_FAILED', message: reason } },
      },
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await selectFiles(wrapper, 'durable-expense-input', [new File(['pdf'], file.name, { type: 'application/pdf' })])
      await flushPromises()
      const batch = wrapper.get('[data-testid="batch-progress"]')
      const pending = wrapper.get('[data-material-file-id="hotel-1"]')
      expect(batch.text()).not.toContain(reason)
      expect(batch.get('[data-batch-review]').text()).toBe('去处理')
      expect(pending.text()).toContain(reason)
      expect(pending.text()).toContain('重新识别')
      if (mobile) {
        await pending.get('button[aria-haspopup="dialog"]').trigger('click')
        const picker = wrapper.findAllComponents({ name: 'ElDialog' }).find(entry => entry.props('title') === '关联费用')!
        await picker.get('.expense-association-option').trigger('click')
      } else {
        pending.getComponent({ name: 'ElDropdown' }).vm.$emit('command', itemId)
        await flushPromises()
      }
      expect(expense.items[0]!.hotelBillFileIds).toEqual([file.id])
      expect(batch.text()).toContain('已关联费用')
      expect(batch.text()).not.toContain(reason)
      expect(batch.text()).not.toContain('重新识别')
      expect(batch.get('[data-stage="recognition"] strong').text()).toBe('0 份')
      const attached = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row').get('.expense-material-file')
      expect(attached.text()).toContain(reason)
      expect(attached.findAll('button').filter(button => button.text() === '重新识别')).toHaveLength(1)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows batch actions only for materials or expenses needing review, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    useReimbursementDraftStore().currentDraft = draft()
    const splitReason = '此文件包含多张发票，请将每张发票单独上传。'
    const purposeReason = '材料同时包含行程和付款信息，请确认用途'
    const split = serverFile('split', '合并发票.pdf', 'ATTACHMENT_ONLY', {
      ocrStatus: 'COMPLETE', materialClassification: {
        status: 'needs_confirmation', kind: 'unknown', reason: splitReason, reasonCode: 'single_page_required', pageCount: 4,
      },
    })
    const ambiguous = serverFile('ambiguous', '待确认的材料.pdf', 'ATTACHMENT_ONLY', {
      ocrStatus: 'COMPLETE', materialClassification: {
        status: 'needs_confirmation', kind: 'unknown', reason: purposeReason, pageCount: 1,
      },
    })
    const hotel = serverFile('hotel', '账单明细.pdf', 'ATTACHMENT_ONLY', {
      attachmentKind: 'hotel_bill', ocrStatus: 'COMPLETE', hotelBillDetails: { guest: '合成员工' },
    })
    const receipt = recognizedFile('receipt', '待填金额的票据.pdf', '')
    const materialFiles = [split, ambiguous, hotel, receipt]
    vi.mocked(uploadReimbursementDraftFile).mockImplementation(async (draftId, _revision, file) => {
      const stored = materialFiles.find(entry => entry.name === file.name)!
      return { draftId, revision: 2, file: { ...stored, ocrStatus: 'NOT_REQUESTED', ocrResult: null } }
    })
    vi.mocked(recognizeReimbursementDraftFile).mockImplementation(async (draftId, id) => ({
      draftId, revision: 2, file: materialFiles.find(file => file.id === id)!,
    }))
    const wrapper = mount(ExpenseItemsCard, { attachTo: document.body, props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await selectFiles(wrapper, 'durable-expense-input', materialFiles.map(file => new File(['pdf'], file.name, { type: 'application/pdf' })))
      await flushPromises()
      const batch = wrapper.get('[data-testid="batch-progress"]')
      expect(batch.find('[role="progressbar"]').exists()).toBe(false)
      expect(batch.get('[data-stage="upload"] strong').text()).toBe('4 份')
      const batchRows = batch.findAll('[data-testid="batch-file"]')
      const receiptResult = batchRows.find(row => row.text().includes(receipt.name))!
      expect(receiptResult.text()).toContain('待补费用信息')
      expect(receiptResult.get('[data-batch-review]').text()).toBe('去补填')
      const hotelResult = batchRows.find(row => row.text().includes(hotel.name))!
      expect(hotelResult.get('.el-tag').text()).toBe('已完成')
      expect(hotelResult.find('[data-batch-review]').exists()).toBe(false)
      expect(wrapper.get('[data-material-file-id="hotel"]').text()).toContain('关联费用')
      expect(batch.text()).not.toContain(splitReason)
      expect(batch.text()).not.toContain(purposeReason)
      const splitRow = wrapper.get('[data-material-file-id="split"]')
      expect(splitRow.text()).toContain(splitReason)
      expect(splitRow.text()).not.toContain('重新识别')
      vi.spyOn(splitRow.element, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList)
      const scrollIntoView = vi.fn()
      Object.defineProperty(splitRow.element, 'scrollIntoView', { value: scrollIntoView })
      const batchSplitRow = batchRows.find(row => row.text().includes(split.name))!
      expect(batchSplitRow.text()).toContain('需拆分')
      await batchSplitRow.get('[data-batch-review]').trigger('click')
      expect(scrollIntoView).toHaveBeenCalledOnce()
      expect(document.activeElement).toBe(splitRow.element)
      const ambiguousRow = wrapper.get('[data-material-file-id="ambiguous"]')
      expect(ambiguousRow.text()).toContain(purposeReason)
      expect(ambiguousRow.text()).not.toContain('重新识别')
      await ambiguousRow.get('[data-testid="edit-reimbursement-material"]').trigger('click')
      expect(materialEditor(wrapper).text()).toContain('材料用途')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps a recognized receipt pending when the expense limit is reached, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    expense.setExpenseItemLimit(1)
    useReimbursementDraftStore().currentDraft = draft()
    const files = [recognizedFile('first', '第一张发票.pdf'), recognizedFile('second', '第二张发票.pdf')]
    for (const [index, file] of files.entries()) {
      vi.mocked(uploadReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: index + 2,
        file: serverFile(file.id, file.name, 'ATTACHMENT_ONLY') })
      vi.mocked(recognizeReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: index + 2, file })
    }
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await selectFiles(wrapper, 'durable-expense-input', files.map(file => new File(['pdf'], file.name, { type: 'application/pdf' })))
      await flushPromises()
      const batch = wrapper.get('[data-testid="batch-progress"]')
      expect(expense.items.map(item => item.sourceFileId)).toEqual(['first'])
      expect(batch.get('[data-stage="recognition"] strong').text()).toBe('2 份')
      expect(batch.get('[data-testid="batch-outcome"]').text()).toContain('1 份已完成 · 1 份待处理')
      const second = batch.findAll('[data-testid="batch-file"]').find(row => row.text().includes(files[1]!.name))!
      expect(second.text()).toContain('待确认入账')
      expect(second.get('[data-batch-review]').text()).toBe('去处理')
      const pending = wrapper.get('[data-material-file-id="second"]')
      expect(pending.text()).toContain('费用明细已达到 1 条上限')
      expect(pending.text()).not.toContain('识别结果不完整')
      expect(pending.findAll('button').find(button => button.text() === '添加到费用明细')!.attributes()).toHaveProperty('disabled')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('unlinks a payment proof from just the selected expense, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const proof = serverFile('shared-payment', '合成共用凭证.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    drafts.files = [proof]
    expense.categories = [{ id: 'other', name: '其他', order: 1, manualSelectable: true }]
    for (const description of ['第一笔费用', '第二笔费用']) {
      expense.upsertManualItem({
        category: 'other', description, date: '2026-09-01', displayDate: '2026-09-01',
        amount: '600.00', receiptCount: 1, paymentProofFileIds: [proof.id],
      })
    }
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const item = expense.items[0]!
      const materials = wrapper.get(`[data-expense-material-id="${item.id}"]`)
      const unlink = materials.get('[data-testid="edit-reimbursement-material"]')
      expect(unlink.classes()).toContain('is-plain')
      expect(unlink.classes()).not.toContain('el-button--danger')
      await unlinkMaterial(wrapper, unlink)
      expect(expense.items.map(row => row.paymentProofFileIds)).toEqual([[], [proof.id]])
      expect(drafts.files.map(file => file.id)).toEqual([proof.id])
      expect(materials.find('[data-testid="payment-proof-needed"]').exists()).toBe(true)
      expect(materials.find('[data-testid="payment-proof-attached"]').exists()).toBe(false)
      expect(wrapper.get(`[data-expense-material-id="${expense.items[1]!.id}"]`).find('[data-testid="payment-proof-attached"]').exists()).toBe(true)
      expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('unlinks a reusable itinerary from just one expense, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = taxiInvoice()
    const itinerary = recognizedItinerary()
    drafts.files = [source, itinerary]
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    expense.upsertDraftOcrItem(source)
    expense.items[0]!.itineraryFileIds = [itinerary.id]
    expense.upsertManualItem({
      category: 'local_transport', transportType: 'ride_hailing', description: '另一笔合成网约车费用',
      date: '2026-09-01', displayDate: '2026-09-01', amount: '60.00', receiptCount: 1,
      itineraryFileIds: [itinerary.id],
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const rows = wrapper.findAll(mobile ? '.expense-mobile-card' : '.el-table__row')
      const unlink = rows[0]!.get('section[aria-label="行程单"] [data-testid="edit-reimbursement-material"]')
      expect(unlink.classes()).toContain('is-plain')
      expect(unlink.classes()).not.toContain('el-button--danger')
      await unlinkMaterial(wrapper, unlink)
      expect(expense.buildDraftExpenseItems()[0]).toMatchObject({
        itineraryFileIds: [], itineraryAutoMatchDisabled: true,
      })
      expect(expense.items[1]?.itineraryFileIds).toEqual([itinerary.id])
      expect(rows[0]!.text()).toContain('待补行程单')
      expect(rows[1]!.find('section[aria-label="行程单"] [data-testid="edit-reimbursement-material"]').exists()).toBe(true)
      expect(drafts.files).toEqual([source, itinerary])
      expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
      expect(updateReimbursementDraftFile).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it('retains an old payment proof if replacement upload fails and never deletes the file', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'hotel', name: '住宿费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = [serverFile('payment-1', '原付款.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })]
    expense.upsertManualItem({ category: 'hotel', description: '住宿', date: '2026-09-01', displayDate: '2026-09-01', amount: '600.00', receiptCount: 1 })
    expense.items[0]!.paymentProofFileIds = ['payment-1']
    vi.spyOn(drafts, 'uploadFile').mockRejectedValue(new Error('网络中断，请重试'))
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    await openProofPicker(wrapper)
    await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
    await selectFiles(wrapper, 'durable-payment-proof-input', [new File(['img'], '新付款.png', { type: 'image/png' })])
    await flushPromises()
    expect(expense.items[0]?.paymentProofFileIds).toEqual(['payment-1'])
    expect(wrapper.get('.association-upload-status').text()).toContain('网络中断')
    expect(wrapper.get('.association-upload-status').text()).toContain('重试上传')
    expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('preselects a retried upload when recognition fails, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.categories = [{ id: 'lodging', name: '住宿费', order: 1, manualSelectable: true }]
    expense.upsertManualItem({ category: 'lodging', description: '合成住宿费', date: '2026-09-01',
      displayDate: '9月1日', amount: '600.00', receiptCount: 1 })
    const proof = serverFile('retry-hotel', '合成重试住宿.png', 'ATTACHMENT_ONLY', { attachmentKind: 'hotel_bill' })
    const upload = vi.spyOn(drafts, 'uploadFile').mockRejectedValueOnce(new Error('合成上传超时'))
      .mockImplementationOnce(async () => {
        drafts.files.push(proof)
        return { draftId: 'draft-1', revision: 2, file: proof }
      })
    const pending = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    const recognize = vi.spyOn(drafts, 'recognizeFile').mockRejectedValueOnce(new Error('合成识别超时'))
      .mockReturnValueOnce(pending.promise)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, attachTo: document.body,
      global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      await wrapper.findAll('button').find(button => button.text() === '关联住宿明细')!.trigger('click')
      await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
      await selectFiles(wrapper, 'durable-hotel-bill-input', [new File(['synthetic'], proof.name, { type: 'image/png' })])
      await flushPromises()
      const status = wrapper.get('.association-upload-status')
      expect(status.text()).toContain('合成上传超时')
      await status.findAll('button').find(button => button.text() === '重试上传')!.trigger('click')
      await flushPromises()
      expect(upload).toHaveBeenCalledTimes(2)
      expect(status.text()).toContain('合成识别超时')
      expect(status.text()).not.toContain('重试上传')
      const picker = proofPicker(wrapper, '住宿明细')
      expect(picker.findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')).toEqual([proof.id])
      expect(expense.items[0]?.hotelBillFileIds ?? []).toEqual([])
      await picker.findAll('button').find(button => button.text() === '确认关联')!.trigger('click')
      picker.vm.$emit('closed')
      expect(expense.items[0]?.hotelBillFileIds).toEqual([proof.id])
      const linked = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row').get('[data-testid="hotel-bill-attached"]')
      expect(linked.text()).toContain('合成识别超时')
      const actions = linked.findAll<HTMLButtonElement>('.material-actions button')
      expect(actions.map(button => button.text())).toEqual(['重新识别', '编辑'])
      const [retry, edit] = actions
      retry!.element.focus()
      await retry!.trigger('click')
      expect(retry!.attributes('aria-busy')).toBe('true')
      expect(document.activeElement).toBe(retry!.element)
      expect(linked.text()).toContain('合成识别超时')
      expect(linked.find('.expense-material-file__action-reason').exists()).toBe(false)
      expect(edit!.attributes('aria-describedby')).toBe(wrapper.get('.receipt-operation-status').attributes('id'))
      const recognized = { ...proof, ocrStatus: 'COMPLETE' as const, hotelBillDetails: { total: '600.00' } }
      drafts.files = [recognized]
      pending.resolve({ draftId: 'draft-1', revision: 3, file: recognized })
      await flushPromises()
      expect(recognize).toHaveBeenCalledTimes(2)
      expect(expense.items[0]?.hotelBillFileIds).toEqual([proof.id])
      expect(linked.text()).toContain('600.00')
      expect(linked.text()).not.toContain('合成识别超时')
      expect(linked.text()).not.toContain('重新识别')
      expect(document.activeElement).toBe(edit!.element)
    } finally { wrapper.unmount() }
  })

  it('cancels a row proof upload when the file picker returns to a different reimbursement', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'hotel', name: '住宿费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.upsertManualItem({ category: 'hotel', description: '住宿', date: '2026-09-01', displayDate: '2026-09-01', amount: '600.00', receiptCount: 1 })
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    await openProofPicker(wrapper)
    await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
    drafts.currentDraft = draft(1, 'draft-2')
    expense.reset()
    await flushPromises()
    await selectFiles(wrapper, 'durable-payment-proof-input', [new File(['img'], '付款.png', { type: 'image/png' })])
    await flushPromises()
    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    expect(drafts.files).toEqual([])
    wrapper.unmount()
  })

  it('shows ambiguous taxi evidence as a proposal until explicitly confirmed', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    Object.assign(invoice.ocrResult, { type: 'invoice', transportType: 'other', requiresItinerary: false, description: '合肥机场→滨湖酒店', invoiceNumbers: [] })
    const itinerary = recognizedItinerary()
    drafts.files = [invoice, itinerary]
    expense.upsertDraftOcrItem(invoice)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(expense.items[0]?.itineraryFileIds).toEqual([])
    expect(wrapper.text()).toContain('疑似对应打车行程')
    await wrapper.findAll('button').find((button) => button.text() === '确认关联')!.trigger('click')
    expect(expense.items[0]).toMatchObject({ transportType: 'ride_hailing', requiresItinerary: true, itineraryFileIds: ['proof-1'] })
    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([
    { mobile: false, selector: '.el-table__row' },
    { mobile: true, selector: '.expense-mobile-card' },
  ])('resolves field reminders after confirmation and hydration, retaining independent doubts after edits, mobile=$mobile', async ({ mobile, selector }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = taxiInvoice()
    Object.assign(source.ocrResult, { type: 'invoice', description: null, invoiceNumbers: [], warnings: ['INVOICE_DATE_USED_AS_OCCURRENCE'] })
    const proof = recognizedItinerary()
    const result = proof.ocrResult as ItineraryOcrResult
    result.summary.startDate = result.summary.endDate = result.trips[0]!.date = '2026-08-13'
    drafts.files = [source, proof]
    expense.upsertDraftOcrItem(source)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    const row = wrapper.get(selector)
    expect(row.get('[data-review-field="date"]').text()).toContain('发生日期暂用开票日期')
    expect(row.find('[data-review-field="category"]').exists()).toBe(false)
    await row.findAll('button').find(button => button.text() === '确认关联')!.trigger('click')
    await flushPromises()
    expect(row.find('[data-review-field="date"]').exists()).toBe(false)
    expect(row.text()).not.toContain('需人工核对')
    const restore = () => expense.hydrateFromDraft({ ...draft(), input: { ...draft().input, items: expense.buildDraftExpenseItems() } }, drafts.files)
    restore()
    await flushPromises()
    expect(row.findAll('[data-review-field]')).toHaveLength(0)
    expect(row.text()).not.toContain('待完善')

    Object.assign(source.ocrResult!, { warnings: ['INVOICE_DATE_USED_AS_OCCURRENCE', 'LOW_OCR_CONFIDENCE', 'QR_AMOUNT_MISMATCH'] })
    expense.items[0]!.amount = '59.00'
    await flushPromises()
    expect(row.get('[data-review-field="amount"]').text()).toContain('二维码与票面金额不一致')
    expect(row.get('[data-review-field="amount"]').text()).toContain('金额与关联行程不一致')
    expect(row.get('[data-review-field="description"]').text()).toContain('识别置信度较低')
    expect(row.find('[data-review-field="date"]').exists()).toBe(false)
    await row.get('[data-testid="edit-expense-item"]').trigger('click')
    await flushPromises()
    const editor = wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '编辑费用明细')!
    await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
    await flushPromises()
    expect(row.get('[data-review-field="amount"]').text()).toContain('二维码与票面金额不一致')
    expect(row.get('[data-review-field="description"]').text()).toContain('识别置信度较低')
    restore()
    await flushPromises()
    expect(row.get('[data-review-field="amount"]').text()).toContain('金额与关联行程不一致')
    expect(row.get('[data-review-field="description"]').text()).toContain('识别置信度较低')
    expect(source.ocrResult?.warnings).toEqual(['INVOICE_DATE_USED_AS_OCCURRENCE', 'LOW_OCR_CONFIDENCE', 'QR_AMOUNT_MISMATCH'])
    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([
    { mobile: false, selector: '.el-table__row' },
    { mobile: true, selector: '.expense-mobile-card' },
  ])('keeps unresolved dates for incomplete or automatic links and reacts to updated evidence, mobile=$mobile', async ({ mobile, selector }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = taxiInvoice()
    source.ocrResult.warnings = ['INVOICE_DATE_USED_AS_OCCURRENCE']
    const proof = recognizedItinerary()
    const result = proof.ocrResult as ItineraryOcrResult
    result.complete = false
    result.warnings = ['ITINERARY_ROWS_INCOMPLETE']
    drafts.files = [source, proof]
    expense.upsertDraftOcrItem(source)
    expense.items[0]!.itineraryFileIds = [proof.id]
    expense.items[0]!.itineraryAutoMatchDisabled = true
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    const row = wrapper.get(selector)
    expect(row.get('[data-review-field="date"]').text()).toContain('发生日期暂用开票日期')
    expect(row.text()).toContain('识别不完整或存在疑问')
    result.complete = true
    result.warnings = []
    drafts.files = [source, { ...proof, ocrResult: { ...result } }]
    await flushPromises()
    expect(row.find('[data-review-field="date"]').exists()).toBe(false)
    expense.items[0]!.itineraryAutoMatchDisabled = false
    await flushPromises()
    expect(row.get('[data-review-field="date"]').text()).toContain('发生日期暂用开票日期')
    wrapper.unmount()
  })

  it.each([false, true])('confirms an amount-only proposal with one click and preserves edits (%s)', async (edited) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    Object.assign(invoice.ocrResult, { type: 'invoice', categoryName: '市内交通', description: null,
      invoiceNumbers: [], warnings: ['INVOICE_DATE_USED_AS_OCCURRENCE', 'MANUAL_REVIEW_REQUIRED'] })
    const proof = recognizedItinerary()
    const result = proof.ocrResult as ItineraryOcrResult
    result.summary.startDate = result.summary.endDate = result.trips[0]!.date = '2026-08-13'
    drafts.files = [invoice, proof]
    expense.upsertDraftOcrItem(invoice)
    if (edited) Object.assign(expense.items[0]!, { date: '2026-08-12', displayDate: '2026-08-12', description: '手动核对过的路线' })
    const before = JSON.stringify(expense.items)
    const originalOcr = JSON.stringify(invoice.ocrResult)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(JSON.stringify(expense.items)).toBe(before)
    // The same recommendation is available in the desktop row and mobile card.
    expect(wrapper.findAll('.itinerary-suggestion')).toHaveLength(2)
    expect(wrapper.text()).toContain('仅金额相同，请核对是否为同一笔')
    expect(wrapper.text()).not.toContain('待补行程单 · 网约车费用')
    expect(wrapper.text().includes('确认后补全：乘车日期、路线说明')).toBe(!edited)
    await wrapper.findAll('button').find((button) => button.text() === '确认关联')!.trigger('click')
    await flushPromises()
    expect(expense.items[0]).toMatchObject({
      itineraryFileIds: ['proof-1'], itineraryAutoMatchDisabled: true, amount: '60.00',
      date: edited ? '2026-08-12' : '2026-08-13', displayDate: edited ? '2026-08-12' : '2026-08-13',
      description: edited ? '手动核对过的路线' : '合肥机场 → 滨湖酒店',
    })
    if (!edited) {
      expect(expense.items[0]!.warnings).not.toContain('INVOICE_DATE_USED_AS_OCCURRENCE')
      expect(expense.items[0]!.warnings).not.toContain('MISSING_DESCRIPTION')
    }
    expect(JSON.stringify(invoice.ocrResult)).toBe(originalOcr)
    expect(wrapper.findAll('.itinerary-suggestion')).toHaveLength(0)
    const saved = { ...draft(), input: { ...draft().input, items: expense.buildDraftExpenseItems() } }
    expense.hydrateFromDraft(saved, drafts.files)
    expect(expense.items[0]!.itineraryFileIds).toEqual(['proof-1'])
    expect(expense.items[0]!.description).toBe(edited ? '手动核对过的路线' : '合肥机场 → 滨湖酒店')
    if (!edited) {
      expect(expense.items[0]!.warnings).not.toContain('INVOICE_DATE_USED_AS_OCCURRENCE')
      expect(expense.items[0]!.warnings).not.toContain('MISSING_DESCRIPTION')
    }
    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('keeps per-file identifier conflicts across refresh and clears them only after correcting the association (mobile=%s)', async mobile => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = taxiInvoice()
    source.ocrResult.warnings = ['INVOICE_DATE_USED_AS_OCCURRENCE', 'LOW_OCR_CONFIDENCE']
    const proofs = ['proof-good', 'proof-wrong'].map((id, index) => {
      const file = recognizedItinerary(id)
      const result = file.ocrResult as ItineraryOcrResult
      result.summary.invoiceNumbers = [index ? 'INV-OTHER' : 'INV-001']
      result.summary.amount = result.trips[0]!.amount = '30.00'
      return file
    })
    drafts.files = [source, ...proofs]
    expense.upsertDraftOcrItem(source)
    Object.assign(expense.items[0]!, { itineraryFileIds: proofs.map(file => file.id), itineraryAutoMatchDisabled: true })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    const row = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
    const restore = () => expense.hydrateFromDraft({ ...draft(), input: { ...draft().input, items: expense.buildDraftExpenseItems() } }, drafts.files)
    for (let pass = 0; pass < 2; pass++) {
      expect(row.get('[data-review-field="itinerary"]').text()).toContain('编号与关联行程不一致')
      expect(row.get('[data-review-field="date"]').text()).toContain('发生日期暂用开票日期')
      restore()
      await flushPromises()
    }
    expense.items[0]!.itineraryFileIds = ['proof-good']
    const good = proofs[0]!.ocrResult as ItineraryOcrResult
    good.summary.amount = good.trips[0]!.amount = '60.00'
    restore()
    await flushPromises()
    expect(row.find('[data-review-field="itinerary"]').exists()).toBe(false)
    expect(row.find('[data-review-field="date"]').exists()).toBe(false)
    expect(row.get('[data-review-field="description"]').text()).toContain('识别置信度较低')
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => [false, true].map(foreign => ({ mobile, foreign }))))(
    'does not treat a new OCR date as an employee edit (mobile=$mobile, foreign=$foreign)', async ({ mobile, foreign }) => {
      const expense = useExpenseStore()
      expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
      const drafts = useReimbursementDraftStore()
      drafts.currentDraft = draft(8)
      const source = recognizedFile('retry-review', '合成核对票据.pdf', '60.00')
      source.ocrStatus = 'FAILED'
      Object.assign(source.ocrResult, { originalCurrency: 'CNY', status: 'failed',
        error: { code: 'OCR_FAILED', message: '识别失败，请重试' } })
      drafts.files = [source]
      expense.upsertDraftOcrItem(source)
      expense.upsertManualItem({ ...expense.items[0]!, description: '仅修改用途说明' })
      const recognized = recognizedFile(source.id, source.name, '60.00')
      Object.assign(recognized.ocrResult, { date: '2026-09-03', type: foreign ? 'foreign_receipt' : 'train',
        originalCurrency: foreign ? 'USD' : 'CNY', warnings: ['INVOICE_DATE_USED_AS_OCCURRENCE', 'LOW_OCR_CONFIDENCE',
          ...(foreign ? ['FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT'] : [])] })
      vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 9, file: recognized })
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      await flushPromises()
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
      await row.findAll('button').find(button => button.text() === '重试识别')!.trigger('click')
      await flushPromises()
      const saved = expense.buildDraftExpenseItems()
      expect(saved[0]).not.toHaveProperty('dateEdited')
      const assertUnresolved = () => {
        expect(row.get('[data-review-field="date"]').text()).toContain('发生日期暂用开票日期')
        expect(row.get('[data-review-field="description"]').text()).toContain('识别置信度较低')
        expect(row.find('[data-review-field="amount"]').exists()).toBe(false)
      }
      assertUnresolved()
      expense.hydrateFromDraft({ ...draft(9), input: { ...draft().input, items: saved } }, drafts.files)
      await flushPromises()
      assertUnresolved()
      expect(expense.buildDraftExpenseItems()).toEqual(saved)
      await row.get('[data-testid="edit-expense-item"]').trigger('click')
      await flushPromises()
      const editor = wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '编辑费用明细')!
      const form = (label: string) => editor.findAllComponents({ name: 'ElFormItem' }).find(field => field.props('label') === label)!
      form('发生日期').findComponent({ name: 'ElDatePicker' }).vm.$emit('update:modelValue', '2026-09-02')
      await flushPromises()
      await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      const corrected = expense.buildDraftExpenseItems()
      expect(corrected[0]?.dateEdited).toBe(true)
      expense.hydrateFromDraft({ ...draft(9), input: { ...draft().input, items: corrected } }, drafts.files)
      await flushPromises()
      expect(row.find('[data-review-field="date"]').exists()).toBe(false)
      expect(row.find('[data-review-field="amount"]').exists()).toBe(false)
      expect(row.get('[data-review-field="description"]').text()).toContain('识别置信度较低')
      expect(row.text()).not.toContain('币种待确认')
      expect(row.text()).not.toContain('原币 待补充')
      if (foreign) expect(expense.items[0]!.originalCurrency).toBe(saved[0]?.originalCurrency)
      wrapper.unmount()
    },
  )

  it('rechecks a suggestion at click time and does not bind a removed proof or a locked expense', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    Object.assign(invoice.ocrResult, { type: 'invoice', description: null, invoiceNumbers: [] })
    drafts.files = [invoice, recognizedItinerary()]
    expense.upsertDraftOcrItem(invoice)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    const suggestion = wrapper.findComponent({ name: 'ExpenseItinerarySuggestion' })
    expect(suggestion.exists()).toBe(true)
    drafts.currentDraft!.status = 'LOCKED'
    await flushPromises()
    suggestion.vm.$emit('confirm')
    expect(expense.items[0]!.itineraryFileIds).toEqual([])
    drafts.currentDraft!.status = 'DRAFT'
    drafts.files = [invoice]
    suggestion.vm.$emit('confirm')
    expect(expense.items[0]!.itineraryFileIds).toEqual([])
    wrapper.unmount()
  })

  it.each([false, true])('shows the shared itinerary list inline and saves its selection with the expense (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    drafts.files = [invoice, recognizedItinerary(), recognizedItinerary('proof-2')]
    expense.upsertDraftOcrItem(invoice)
    expense.items[0]!.itineraryAutoMatchDisabled = true
    drafts.files[2]!.name = '第二份行程.pdf'
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    const dialog = () => wrapper.get('.expense-item-editor')
    const list = () => dialog().get('[data-testid="proof-material-list"]')
    const dialogButton = (label: string) => dialog().findAll('button').find(button => button.text() === label)!
    const openEditor = async () => {
      await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
      await flushPromises()
    }

    await openEditor()
    expect(dialog().find('.expense-file-select__trigger[aria-label="对应行程单"]').exists()).toBe(false)
    expect(list().text()).toContain('合计 ¥60.00')
    expect(list().text()).toContain('合肥机场 → 滨湖酒店')
    const search = dialog().get('[data-testid="proof-material-search"]')
    await search.setValue('第二份')
    expect(list().findAll('.proof-list-name').map(row => row.text())).toEqual(['第二份行程.pdf'])
    await list().get('input[type="checkbox"]').setValue(true)
    expect(expense.items[0]?.itineraryFileIds).toEqual([])
    const second = drafts.files[2]!
    drafts.files = drafts.files.filter(file => file.id !== second.id)
    await flushPromises()
    await dialogButton('保存').trigger('click')
    await vi.waitFor(() => expect(dialog().get('.el-form-item__error').text())
      .toBe('所选行程单已删除或用途已变化，请关闭后重新打开核对'))
    expect(dialog().isVisible()).toBe(true)
    expect(expense.items[0]?.itineraryFileIds).toEqual([])
    await dialogButton('取消').trigger('click')
    drafts.files = [...drafts.files, second]

    await openEditor()
    expect((dialog().get('[data-testid="proof-material-search"]').element as HTMLInputElement).value).toBe('')
    for (const checkbox of list().findAll('input[type="checkbox"]')) {
      expect((checkbox.element as HTMLInputElement).checked).toBe(false)
      await checkbox.setValue(true)
    }
    await dialogButton('保存').trigger('click')
    expect(expense.items[0]?.itineraryFileIds).toEqual(['proof-1', 'proof-2'])
    await openEditor()
    expect(list().findAll('input[type="checkbox"]').map(input => (input.element as HTMLInputElement).checked)).toEqual([true, true])
    await dialog().get('button[aria-label="清空所选行程单"]').trigger('click')
    expect(list().findAll('input[type="checkbox"]').map(input => (input.element as HTMLInputElement).checked)).toEqual([false, false])
    expect(expense.items[0]?.itineraryFileIds).toEqual(['proof-1', 'proof-2'])
    wrapper.unmount()
  })

  it('opens the itinerary file picker from the editor without removing the upload entry', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    drafts.files = [invoice]
    expense.upsertDraftOcrItem(invoice)
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile: true },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    await flushPromises()
    const input = wrapper.get('[data-testid="durable-itinerary-input"]')
    const click = vi.spyOn(input.element as HTMLInputElement, 'click')
    const upload = wrapper.get('[data-testid="editor-itinerary-upload"]')

    expect(wrapper.get('.expense-item-editor').text()).toContain('还没有可关联的行程单，请先上传。')
    expect(wrapper.find('.expense-item-editor [data-testid="proof-material-list"]').exists()).toBe(false)
    await upload.trigger('click')

    expect(click).toHaveBeenCalledOnce()
    expect(upload.text()).toBe('上传行程单')
    expect(upload.classes()).toContain('is-plain')
    expect(input.attributes('accept')).toBeUndefined()
    wrapper.unmount()
  })

  it.each([false, true])('selects and changes itineraries without opening or saving expense fields (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    const itineraries = Array.from({ length: 6 }, (_, index) => ({
      ...recognizedItinerary(`proof-${index + 1}`),
      name: index === 0 ? '行程.pdf' : `合成长文件名-市内往返与客户现场项目核对行程单-${index + 1}.pdf`,
    }))
    drafts.files = [invoice, ...itineraries]
    expense.upsertDraftOcrItem(invoice)
    const item = expense.items[0]!
    item.itineraryAutoMatchDisabled = true
    const before = { ...item, itineraryFileIds: [] }
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    const row = () => wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
    const dialog = () => wrapper.findAllComponents({ name: 'ElDialog' }).find((entry) => entry.props('modelValue'))!
    const button = (label: string) => dialog().findAll('button').find((entry) => entry.text().trim() === label)!
    const clickRow = (label: string) => row().findAll('button').find((entry) => entry.text().trim() === label)!.trigger('click')
    await flushPromises()

    await clickRow('关联行程单')
    expect(dialog().props('title')).toBe('关联行程单')
    expect(dialog().text()).toContain('对应行程单')
    const summary = wrapper.get('[data-testid="itinerary-picker-summary"]').text()
    expect(summary).toContain(item.displayDate)
    expect(summary).toContain(item.description)
    expect(summary).toContain('¥60.00')
    expect(button('确认关联').attributes('disabled')).toBeDefined()
    const selector = () => dialog().findComponent({ name: 'ElCheckboxGroup' })
    const choose = (selection: string[]) => selector().vm.$emit('update:modelValue', selection)
    expect(selector().props('modelValue')).toEqual([])

    choose(['proof-1'])
    await flushPromises()
    expect(dialog().text()).toContain('行程.pdf')

    choose(itineraries.map(file => file.id))
    await flushPromises()
    expect(dialog().text()).toContain('已选 6 份')
    for (const file of itineraries) expect(dialog().text()).toContain(file.name)

    choose(itineraries.slice(0, 5).map(file => file.id))
    await flushPromises()
    expect(dialog().text()).toContain('已选 5 份')

    choose(['proof-2', 'proof-1'])
    await flushPromises()
    choose(['proof-2'])
    await flushPromises()
    expect(selector().props('modelValue')).toEqual(['proof-2'])
    expect(item.itineraryFileIds).toEqual([])
    await button('确认关联').trigger('click')
    await flushPromises()
    expect(item).toEqual({ ...before, itineraryFileIds: ['proof-2'] })

    await clickRow('关联行程单')
    expect(dialog().props('title')).toBe('关联行程单')
    expect(selector().props('modelValue')).toEqual(['proof-2'])
    choose([])
    await flushPromises()
    expect(selector().props('modelValue')).toEqual([])
    await button('取消').trigger('click')
    expect(item.itineraryFileIds).toEqual(['proof-2'])
    await clickRow('关联行程单')
    choose(['proof-1'])
    await flushPromises()
    drafts.files = drafts.files.filter((file) => file.id !== 'proof-1')
    await flushPromises()
    await button('确认关联').trigger('click')
    expect(item.itineraryFileIds).toEqual(['proof-2'])
    expect(dialog().props('title')).toBe('关联行程单')
    await button('取消').trigger('click')

    await row().get('[data-testid="edit-expense-item"]').trigger('click')
    expect(dialog().props('title')).toBe('编辑费用明细')
    expect(dialog().findAllComponents({ name: 'ElFormItem' }).map((entry) => entry.props('label')))
      .toEqual(expect.arrayContaining(['费用类别', editorItineraryLabel]))
    expect(wrapper.find('[data-testid="itinerary-picker-summary"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('puts the recommended itinerary first in both editors (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    Object.assign(invoice.ocrResult, { type: 'invoice', description: null, invoiceNumbers: [],
      warnings: ['INVOICE_DATE_USED_AS_OCCURRENCE'] })
    const proof = recognizedItinerary()
    const other = serverFile('proof-unused', '其他行程.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary' })
    drafts.files = [invoice, other, proof]
    expense.upsertDraftOcrItem(invoice)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    const row = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
    const dialog = () => wrapper.findAllComponents({ name: 'ElDialog' }).find(entry => entry.props('modelValue'))!
    await row.findAll('button').find(button => button.text() === '选择其他')!.trigger('click')
    expect(dialog().props('title')).toBe('关联行程单')
    expect(dialog().findAll('.proof-list-name').map(entry => entry.text())).toEqual([proof.name, other.name])
    await dialog().findAll('button').find(button => button.text() === '取消')!.trigger('click')
    await row.get('[data-testid="edit-expense-item"]').trigger('click')
    expect(dialog().props('title')).toBe('编辑费用明细')
    expect(dialog().findAll('.proof-list-name').map(entry => entry.text())).toEqual([proof.name, other.name])
    wrapper.unmount()
  })

  it.each([false, true])('previews an automatic itinerary match and saves it only after confirmation (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    const itinerary = recognizedItinerary()
    const manualItinerary = serverFile('manual-itinerary', '手动行程.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary' })
    drafts.files = [invoice, manualItinerary]
    expense.upsertDraftOcrItem(invoice)
    const item = expense.items[0]!
    item.itineraryFileIds = [manualItinerary.id]
    item.itineraryAutoMatchDisabled = true
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, attachTo: document.body, global: { plugins: [pinia, ElementPlus] } })
    const open = () => wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
      .findAll('button').find(button => button.text() === '关联行程单')!.trigger('click')
    const dialog = () => wrapper.findAllComponents({ name: 'ElDialog' }).find(entry => entry.props('modelValue'))!
    const button = (label: string) => dialog().findAll('button').find(button => button.text() === label)!
    const click = (label: string) => button(label).trigger('click')
    const matchButton = () => dialog().get<HTMLButtonElement>('button[aria-label="自动匹配行程单"]')
    const match = () => matchButton().trigger('click')
    const selector = () => dialog().findComponent({ name: 'ElCheckboxGroup' })
    const matchNotice = vi.spyOn(shortNotice, 'info')
    await flushPromises()
    await open()
    matchButton().element.focus()
    await match()
    expect(matchNotice).toHaveBeenCalledExactlyOnceWith('未匹配到行程单', { duration: 2400 })
    expect(dialog().text()).not.toContain('未匹配到行程单')
    expect(document.activeElement).toBe(matchButton().element)
    expect(selector().props('modelValue')).toEqual([manualItinerary.id])
    expect(item.itineraryFileIds).toEqual([manualItinerary.id])
    expect(item.itineraryAutoMatchDisabled).toBe(true)

    drafts.files = [invoice, manualItinerary, itinerary]
    await flushPromises()
    const search = dialog().get<HTMLInputElement>('[data-testid="proof-material-search"]')
    await search.setValue('手动行程')
    expect(dialog().find(`input[value="${itinerary.id}"]`).exists()).toBe(false)
    matchButton().element.focus()
    const matchControl = matchButton().element
    await match()
    await flushPromises()
    expect(matchButton().element).toBe(matchControl)
    expect(matchControl.disabled).toBe(false)
    expect(dialog().get('.material-association-footer [role="status"]').text()).toBe('已选 1 份')
    expect(dialog().text()).not.toContain('点「确认关联」')
    expect(matchNotice).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(button('确认关联').element)
    expect(search.element.value).toBe('手动行程')
    expect(dialog().findAll('[data-testid="proof-material-list"] input').map(input => input.attributes('value')))
      .toEqual([itinerary.id, manualItinerary.id])
    expect(dialog().get('input:checked').attributes('value')).toBe(itinerary.id)
    expect(selector().props('modelValue')).toEqual([itinerary.id])
    expect(item.itineraryFileIds).toEqual([manualItinerary.id])
    expect(item.itineraryAutoMatchDisabled).toBe(true)
    drafts.files = [invoice, manualItinerary, itinerary, recognizedItinerary('proof-duplicate')]
    await flushPromises()
    const header = matchButton().element.closest('.el-dialog')!.querySelector('.el-dialog__header')!
    const bounds = vi.spyOn(header, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 12, 304, 42))
    await match()
    expect(matchNotice).toHaveBeenLastCalledWith('未匹配到行程单', { duration: 2400, offset: 58 })
    bounds.mockRestore()
    expect(selector().props('modelValue')).toEqual([itinerary.id])
    await click('确认关联')
    expect(dialog().props('title')).toBe('关联行程单')
    expect(item.itineraryFileIds).toEqual([manualItinerary.id])

    await click('取消')
    drafts.files = [invoice, manualItinerary, itinerary]
    await flushPromises()
    await open()
    expect(selector().props('modelValue')).toEqual([manualItinerary.id])
    await match()
    await click('确认关联')
    expect(dialog()).toBeUndefined()
    expect(item.itineraryFileIds).toEqual([itinerary.id])
    expect(item.itineraryAutoMatchDisabled).toBe(false)
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('uploads from an empty picker without auto-linking, even after reopening (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    drafts.files = [invoice]
    expense.upsertDraftOcrItem(invoice)
    const proof = { ...recognizedItinerary(), materialClassification: {
      status: 'confirmed', kind: 'itinerary', reason: null, pageCount: 1, manualAssociation: true,
    } as const }
    vi.mocked(uploadReimbursementDraftFile)
      .mockRejectedValueOnce(Object.assign(new Error('合成行程单超时'), {
        isAxiosError: true, response: { status: 504, data: {
          requestId: 'synthetic-itinerary-upload',
          error: { message: '行程单文件检查超时，请重试' },
        } },
      }))
      .mockResolvedValue({ draftId: 'draft-1', revision: 2,
        file: { ...proof, ocrResult: null, ocrStatus: 'NOT_REQUESTED' } })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 3, file: proof })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    await wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row').findAll('button')
      .find((entry) => entry.text() === '关联行程单')!.trigger('click')
    expect(wrapper.text()).toContain('还没有可关联的行程单')
    const upload = '[data-testid="editor-itinerary-upload"]'
    await wrapper.get(upload).trigger('click')
    await selectFiles(wrapper, 'durable-itinerary-input', [new File(['failed'], '合成失败行程单.pdf', { type: 'application/pdf' })])
    await flushPromises()
    const uploadButton = wrapper.get(upload)
    expect(uploadButton.attributes('disabled')).toBeDefined()
    expect(wrapper.get(`#${uploadButton.attributes('aria-describedby')}`).text()).toBe('处理完失败文件后可继续上传。')
    const failure = wrapper.get('[data-testid="batch-progress"] .batch-file--upload-failed')
    expect(failure.get('.batch-progress-name').text()).toBe('合成失败行程单.pdf')
    expect(failure.get('.request-reference').text()).toContain('synthetic-itinerary-upload')
    const retry = failure.findAll('button').find(button => button.text() === '重试上传')!
    const remove = failure.findAll('button').find(button => button.text() === '移除')!
    expect(retry.classes()).toEqual(expect.arrayContaining(['el-button--primary', 'el-button--small', 'is-plain']))
    expect(remove.classes()).toEqual(expect.arrayContaining(['el-button--danger', 'el-button--small', 'is-plain']))
    await remove.trigger('click')
    expect(wrapper.find('.batch-file--upload-failed').exists()).toBe(false)
    expect(uploadButton.attributes('disabled')).toBeUndefined()
    expect(uploadButton.attributes('aria-describedby')).toBeUndefined()
    expect(drafts.files).toEqual([invoice])
    expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    await wrapper.get(upload).trigger('click')
    await selectFiles(wrapper, 'durable-itinerary-input', [new File(['pdf'], proof.name, { type: 'application/pdf' })])
    await flushPromises()
    expect(uploadReimbursementDraftFile).toHaveBeenLastCalledWith('draft-1', 1, expect.objectContaining({ name: proof.name }),
      expect.objectContaining({ role: 'ATTACHMENT_ONLY', attachmentKind: 'itinerary', manualItineraryAssociation: true }))
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(expense.items[0]!.itineraryFileIds).toEqual([])
    expect(proofPicker(wrapper, '行程单').findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')).toEqual([proof.id])
    await wrapper.findAll('button').find((entry) => entry.text().trim() === '取消')!.trigger('click')
    expect(expense.items[0]!.itineraryAutoMatchDisabled).toBe(false)
    wrapper.unmount()
    const reopened = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(expense.items[0]!.itineraryFileIds).toEqual([])
    reopened.unmount()
  })

  it.each([false, true])('keeps server itinerary size rejections visible until dismissed (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    expense.setReceiptUploadLimits({ ...expense.receiptUploadLimits, maxFileBytes: 7 })
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    drafts.files = [invoice]
    expense.upsertDraftOcrItem(invoice)
    const rejection = new ReportedApiError('FILE_TOO_LARGE', '单个文件超过大小限制', 'synthetic-size-limit')
    const proof = recognizedItinerary()
    vi.mocked(uploadReimbursementDraftFile)
      .mockRejectedValueOnce(rejection)
      .mockRejectedValueOnce(rejection)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 2,
        file: { ...proof, ocrResult: null, ocrStatus: 'NOT_REQUESTED' } })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 3, file: proof })
    const wrapper = mount(ExpenseItemsCard, { attachTo: document.body, props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    const rejectionMessage = '.editor-upload-rejection'
    const currentNotice = () => wrapper.findAll(rejectionMessage).filter(notice => notice.isVisible()).at(-1)
    const isRejectionVisible = () => Boolean(currentNotice())
    await flushPromises()
    await wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row').findAll('button')
      .find(entry => entry.text() === '关联行程单')!.trigger('click')
    const upload = '[data-testid="editor-itinerary-upload"]'
    await wrapper.get(upload).trigger('click')
    await selectFiles(wrapper, 'durable-itinerary-input', [new File(['8 bytes!'], '超限行程单.pdf')])
    await flushPromises()
    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    expect(currentNotice()?.text()).toContain('超限行程单.pdf · 超过 7 B，请选择较小的文件')

    await wrapper.get(upload).trigger('click')
    await selectFiles(wrapper, 'durable-itinerary-input', [new File(['pdf'], '服务拒绝行程单.pdf')])
    await flushPromises()
    expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(wrapper.find('.itinerary-upload-error').exists()).toBe(false)
    expect(wrapper.get(upload).attributes('disabled')).toBeUndefined()
    expect(currentNotice()?.text()).toContain('服务拒绝行程单.pdf · 超过 7 B，请选择较小的文件')
    expect(currentNotice()?.text()).not.toContain('synthetic-size-limit')
    expect(drafts.mutationError).toBe('')
    expect(drafts.files).toEqual([invoice])

    const closeNotice = currentNotice()!.get<HTMLButtonElement>('[aria-label="关闭上传提示"]')
    closeNotice.element.focus()
    await closeNotice.trigger('click')
    await vi.waitFor(() => expect(isRejectionVisible()).toBe(false))
    expect(document.activeElement).toBe(wrapper.get(upload).element)
    await wrapper.get(upload).trigger('click')
    await selectFiles(wrapper, 'durable-itinerary-input', [new File(['pdf'], '再次被服务拒绝.pdf')])
    await flushPromises()
    expect(isRejectionVisible()).toBe(true)
    await wrapper.get(upload).trigger('click')
    await selectFiles(wrapper, 'durable-itinerary-input', [new File(['pdf'], proof.name)])
    await flushPromises()
    expect(isRejectionVisible()).toBe(true)
    await currentNotice()!.get('[aria-label="关闭上传提示"]').trigger('click')
    await vi.waitFor(() => expect(isRejectionVisible()).toBe(false))
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true])('shows a late upload rejection after the preview closes (mobile=%s)', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = { ...taxiInvoice(), name: '示例来源.png', mediaType: 'image/png' }
    drafts.files = [invoice]
    expense.upsertDraftOcrItem(invoice)
    const upload = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
    vi.mocked(uploadReimbursementDraftFile).mockReturnValueOnce(upload.promise)
    vi.mocked(getReimbursementFileContent).mockResolvedValueOnce(new Blob(['image'], { type: 'image/png' }))
    const error = vi.spyOn(shortNotice, 'error').mockImplementation(() => {})
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
      await row.findAll('button').find(entry => entry.text() === '关联行程单')!.trigger('click')
      const picker = wrapper.findAllComponents({ name: 'ElDialog' }).find(entry => entry.props('title') === '关联行程单')!
      await picker.get('[data-testid="editor-itinerary-upload"]').trigger('click')
      await selectFiles(wrapper, 'durable-itinerary-input', [new File(['pdf'], '多页行程单.pdf')])
      await vi.waitFor(() => expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce())
      await picker.findAll('button').find(entry => entry.text() === '取消')!.trigger('click')
      picker.vm.$emit('closed')
      await row.get('[aria-label="预览票据 示例来源.png"]').trigger('click')
      await flushPromises()
      const preview = wrapper.findAllComponents({ name: 'ElDialog' }).find(entry => entry.props('title') === '票据预览：示例来源.png')!
      expect(preview.props('modelValue')).toBe(true)
      upload.reject(new ReportedApiError('MULTI_PAGE_PDF_UNSUPPORTED', '请把每份材料单独上传', 'synthetic-multipage'))
      await flushPromises()
      expect(error).not.toHaveBeenCalled()
      await preview.findAll('button').find(entry => entry.text() === '关闭')!.trigger('click')
      preview.vm.$emit('closed')
      await flushPromises()
      expect(error).toHaveBeenCalledExactlyOnceWith('多页行程单.pdf · PDF 页数超限，请拆分后再上传')
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('preselects full-editor itinerary uploads without committing on upload or cancel (mobile=%s)', async mobile => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const invoice = taxiInvoice()
    drafts.files = [invoice]
    expense.upsertDraftOcrItem(invoice)
    const proof = { ...recognizedItinerary('cancelled-itinerary'), name: '合成取消行程单.pdf',
      materialClassification: { status: 'confirmed', kind: 'itinerary', reason: null, pageCount: 1, manualAssociation: true } as const }
    const retried = { ...recognizedItinerary('retried-itinerary'), name: '合成重试行程单.pdf',
      materialClassification: proof.materialClassification }
    vi.mocked(uploadReimbursementDraftFile)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: { ...proof, ocrStatus: 'NOT_REQUESTED', ocrResult: null } })
      .mockRejectedValueOnce(new ReportedApiError('UPLOAD_BUSY', '合成上传失败', 'synthetic-itinerary-upload'))
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 4, file: { ...retried, ocrStatus: 'NOT_REQUESTED', ocrResult: null } })
    vi.mocked(recognizeReimbursementDraftFile)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, file: proof })
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 5, file: retried })
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft(3))
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const editor = () => wrapper.findAllComponents({ name: 'ElDialog' })
        .find(dialog => dialog.props('title') === '编辑费用明细')!
      const select = async (file: ReimbursementDraftFile) => {
        await editor().get('[data-testid="editor-itinerary-upload"]').trigger('click')
        await selectFiles(wrapper, 'durable-itinerary-input', [new File(['pdf'], file.name, { type: 'application/pdf' })])
        await flushPromises()
      }
      const selectedIds = () => editor().findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')
      const click = (text: string) => editor().findAll('button').find(button => button.text() === text)!.trigger('click')
      const open = () => wrapper.get('[data-testid="edit-expense-item"]').trigger('click')

      await open()
      await select(proof)
      expect(vi.mocked(uploadReimbursementDraftFile).mock.calls[0]?.[3]).toMatchObject({ manualItineraryAssociation: true })
      expect(selectedIds()).toEqual([proof.id])
      expect(expense.items[0]?.itineraryFileIds).toEqual([])
      await click('取消')
      await open()
      expect(drafts.files.map(file => file.id)).toContain(proof.id)
      expect(selectedIds()).toEqual([])

      await select(retried)
      expect(editor().get('.itinerary-upload-error').text()).toContain('合成上传失败')
      await click('重试上传')
      await flushPromises()
      const attempts = vi.mocked(uploadReimbursementDraftFile).mock.calls
      expect(attempts).toHaveLength(3)
      expect(attempts[1]?.[3]).toMatchObject({ manualItineraryAssociation: true, uploadOperationId: expect.any(String) })
      expect(attempts[2]?.[3]).toMatchObject({ uploadOperationId: attempts[1]?.[3]?.uploadOperationId })
      expect(selectedIds()).toEqual([retried.id])
      expect(expense.items[0]?.itineraryFileIds).toEqual([])
      await click('保存')
      await flushPromises()
      expect(expense.items[0]?.itineraryFileIds).toEqual([retried.id])
      expect(expense.items[0]?.itineraryAutoMatchDisabled).toBe(true)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => [false, true].map(fullEditor => ({ mobile, fullEditor }))))(
    'skips excess itinerary uploads before saving the association (mobile=$mobile, fullEditor=$fullEditor)', async ({ mobile, fullEditor }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const invoice = taxiInvoice()
    const existing = Array.from({ length: 99 }, (_, index) => recognizedItinerary(`itinerary-${index}`))
    const added = recognizedItinerary('new-itinerary')
    drafts.files = [invoice, ...existing]
    expense.upsertDraftOcrItem(invoice)
    expense.items[0]!.itineraryFileIds = existing.map(file => file.id)
    expense.items[0]!.itineraryAutoMatchDisabled = true
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file: added })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 3, file: added })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      if (fullEditor) await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
      const picker = fullEditor
        ? wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '编辑费用明细')!
        : await openProofPicker(wrapper, '行程单')
      await picker.get('[data-testid="editor-itinerary-upload"]').trigger('click')
      await selectFiles(wrapper, 'durable-itinerary-input', [
        new File(['pdf-1'], 'new.pdf', { type: 'application/pdf' }),
        new File(['pdf-2'], 'extra.pdf', { type: 'application/pdf' }),
      ])
      await flushPromises()
      expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
      expect(expense.items[0]?.itineraryFileIds).toHaveLength(99)
      expect(picker.findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')).toHaveLength(100)
      expect(picker.text()).toContain('每笔费用最多关联 100 份行程单')
      expect(picker.get('[data-testid="editor-itinerary-upload"]').attributes('disabled')).toBeDefined()
      await picker.findAll('button').find(button => button.text() === (fullEditor ? '保存' : '确认关联'))!.trigger('click')
      expect(expense.items[0]?.itineraryFileIds).toEqual([...existing.map(file => file.id), added.id])
    } finally { wrapper.unmount() }
  })

  it.each(['invoice_first', 'itinerary_first'])('matches itinerary OCR without creating an expense in %s order and persists through hydration', async (order) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    const proof = recognizedItinerary()
    if (order === 'invoice_first') { drafts.files = [invoice]; expense.upsertDraftOcrItem(invoice) }
    else drafts.files = [proof]
    const fileToUpload = order === 'invoice_first' ? proof : invoice
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file: { ...fileToUpload, ocrResult: null, ocrStatus: 'NOT_REQUESTED' } })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 3, file: fileToUpload })
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await selectFiles(wrapper, order === 'invoice_first' ? 'durable-itinerary-input' : 'durable-expense-input', [new File(['pdf'], fileToUpload.name, { type: 'application/pdf' })])
    await flushPromises()
    expect(uploadReimbursementDraftFile).toHaveBeenCalledWith('draft-1', 1, expect.any(File), expect.objectContaining(order === 'invoice_first'
      ? { attachmentKind: 'itinerary', role: 'ATTACHMENT_ONLY' }
      : { attachmentKind: 'other', role: 'ATTACHMENT_ONLY', autoClassify: true }))
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(expense.items).toHaveLength(1)
    expect(expense.items[0]).toMatchObject({ sourceFileId: 'invoice-1', itineraryFileIds: ['proof-1'], receiptCount: 1 })
    const persisted = expense.buildDraftExpenseItems()
    expense.hydrateFromDraft({ ...draft(4), input: { ...draft().input, items: persisted } }, drafts.files)
    expect(expense.items[0]?.itineraryFileIds).toEqual(['proof-1'])
    expect(expense.buildDraftExpenseItems()).toEqual(persisted)
    wrapper.unmount()
  })

  it.each([false, true])('rejects a native proof selection from a cancelled picker after reopening, mobile=%s', async mobile => {
    const expense = useExpenseStore(), drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    expense.upsertManualItem({ category: 'local_transport', description: '合成费用', date: '2026-11-01', displayDate: '2026-11-01', amount: '600.00', receiptCount: 1 })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      await openProofPicker(wrapper)
      await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
      await proofPicker(wrapper).findAll('button').find(button => button.text() === '取消')!.trigger('click')
      await openProofPicker(wrapper)
      await selectFiles(wrapper, 'durable-payment-proof-input', [new File(['synthetic'], '旧弹窗材料.pdf', { type: 'application/pdf' })])
      await flushPromises()
      expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
      expect(drafts.files).toEqual([])
      expect(expense.items[0]!.paymentProofFileIds ?? []).toEqual([])
      expect(proofPicker(wrapper).props('modelValue')).toBe(true)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('preserves a concurrent proof association until the picker is reopened, mobile=%s', async mobile => {
    const expense = useExpenseStore(), drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    expense.upsertManualItem({ category: 'local_transport', description: '合成费用', date: '2026-11-01', displayDate: '2026-11-01', amount: '600.00', receiptCount: 1 })
    const first = serverFile('synthetic-payment-first', '合成原凭证.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    const second = serverFile('synthetic-payment-second', '合成新凭证.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    drafts.files = [first, second]
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises(); await openProofPicker(wrapper)
      expense.items[0]!.paymentProofFileIds = [first.id]
      await confirmProofSelection(wrapper, [second.id])
      expect(expense.items[0]!.paymentProofFileIds).toEqual([first.id])
      expect(proofPicker(wrapper).text()).toContain('本笔费用的材料关联已变化')
      await proofPicker(wrapper).findAll('button').find(button => button.text() === '取消')!.trigger('click')
      await openProofPicker(wrapper)
      expect(proofPicker(wrapper).findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')).toEqual([first.id])
      await confirmProofSelection(wrapper, [second.id])
      expect(expense.items[0]!.paymentProofFileIds).toEqual([second.id])
      expect(drafts.files.map(file => file.id)).toEqual([first.id, second.id])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('does not attach the previous picker upload failures to a reopened picker, mobile=%s', async mobile => {
    const expense = useExpenseStore(), drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    expense.upsertManualItem({ category: 'local_transport', description: '合成费用', date: '2026-11-01', displayDate: '2026-11-01', amount: '600.00', receiptCount: 1 })
    vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(Object.assign(new Error('合成上传失败'), {
      isAxiosError: true, response: { status: 422, data: { error: { code: 'SYNTHETIC_UPLOAD_FAILED', message: '合成上传失败' } } },
    }))
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises(); await openProofPicker(wrapper)
      await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
      await selectFiles(wrapper, 'durable-payment-proof-input', [new File(['synthetic'], '合成失败材料.pdf', { type: 'application/pdf' })])
      await flushPromises()
      expect(proofPicker(wrapper).text()).toContain('合成失败材料.pdf')
      await proofPicker(wrapper).findAll('button').find(button => button.text() === '取消')!.trigger('click')
      await openProofPicker(wrapper)
      expect(proofPicker(wrapper).text()).not.toContain('合成失败材料.pdf')
      expect(wrapper.text()).toContain('合成失败材料.pdf')
      expect((wrapper.vm as unknown as { hasUnpersistedFailedUploads: boolean }).hasUnpersistedFailedUploads).toBe(true)
      expect(expense.items[0]!.paymentProofFileIds ?? []).toEqual([])
    } finally { wrapper.unmount() }
  })

  it('uploads payment proofs without OCR or receipt-count changes', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    useReimbursementDraftStore().currentDraft = draft()
    expense.upsertManualItem({ category: 'local_transport', description: '合成费用', date: '2026-09-01',
      displayDate: '2026-09-01', amount: '600.00', receiptCount: 1 })
    const original = expense.buildDraftExpenseItems()
    const file = serverFile('payment-1', '转账.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file })
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    await openProofPicker(wrapper)
    await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
    await selectFiles(wrapper, 'durable-payment-proof-input', [new File(['pdf'], file.name, { type: 'application/pdf' })])
    await flushPromises()
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    expect(expense.items).toHaveLength(1)
    expect(expense.buildDraftExpenseItems()).toEqual(original)
    await confirmProofSelection(wrapper, [file.id])
    expect(expense.buildDraftExpenseItems()).toEqual([{ ...original[0], paymentProofFileIds: [file.id] }])
    expect(useReimbursementDraftStore().files.map(file => file.id)).toContain('payment-1')
    expect(wrapper.text()).toContain('付款凭证')
    wrapper.unmount()
  })

  it.each(([false, true] as const).flatMap(mobile =>
    (['travel', 'general'] as const).map(kind => ({ mobile, kind })),
  ))('uses the common expense editor and retains ride-hailing evidence for $kind, mobile=$mobile', async ({ mobile, kind }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    const general = kind === 'general'
    drafts.reimbursementKind = kind
    drafts.currentDraft = { ...draft(), kind }
    drafts.reimbursementOptions = {
      templateConfigVersion: 3, reimbursementProcessCode: 'PROC-EXPENSE',
      companyOptions: [], budgetCodeOptions: [], travelProfiles: [],
      subjectOptions: [{ value: 'synthetic-traffic', label: '交通费', key: null, categoryId: 'local_transport' }],
    }
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const invoice = taxiInvoice()
    drafts.files = [invoice]
    expense.upsertDraftOcrItem(invoice)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const selector = mobile ? '.expense-mobile-card' : '.el-table__row'
      await wrapper.get(selector).get('[data-testid="edit-expense-item"]').trigger('click')
      const editor = wrapper.findAllComponents({ name: 'ElDialog' })
        .find(dialog => dialog.props('title') === '编辑费用明细')!
      const field = (label: string) => editor.findAllComponents({ name: 'ElFormItem' })
        .find(entry => entry.props('label') === label)
      const categoryLabel = general ? '费用科目' : '费用类别'
      const category = field(categoryLabel)!.findComponent({ name: 'ElSelect' })
      expect(category.props('placeholder')).toBe(`请选择${categoryLabel}`)
      expect(category.props('modelValue')).toBe(general ? '' : 'local_transport')
      if (general) category.vm.$emit('update:modelValue', 'synthetic-traffic')
      await flushPromises()
      expect(field(editorItineraryLabel)).toBeDefined()
      expect(field('说明')).toBeDefined()
      await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      const [saved] = expense.buildDraftExpenseItems()
      expect(saved).toMatchObject({
        category: 'local_transport', transportType: 'ride_hailing', requiresItinerary: true,
        ...(general ? { subjectValue: 'synthetic-traffic' } : {}),
      })
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('edits an existing expense after its OA subject is renamed without changing the option value, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = 'general'
    drafts.currentDraft = { ...draft(), kind: 'general' }
    const subject = { value: 'synthetic-office', label: '办公用品', key: null, categoryId: 'other' as const }
    drafts.reimbursementOptions = {
      templateConfigVersion: 3, reimbursementProcessCode: 'PROC-EXPENSE',
      companyOptions: [], budgetCodeOptions: [], travelProfiles: [], subjectOptions: [subject],
    }
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    expense.items = [{
      id: 'old-office', source: 'manual', category: 'office', subjectValue: subject.value,
      date: '2026-09-01', displayDate: '9月1日', description: '纸张', amount: '25.00', receiptCount: 1,
    }]
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
      await row.get('[data-testid="edit-expense-item"]').trigger('click')
      const editor = wrapper.findAllComponents({ name: 'ElDialog' })
        .find(dialog => dialog.props('title') === '编辑费用明细')!
      const amount = editor.findAllComponents({ name: 'ElFormItem' })
        .find(field => field.props('label') === '金额（元）')!
      amount.findComponent({ name: 'ElInput' }).vm.$emit('update:modelValue', '26.00')
      await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      expect(expense.items[0]).toMatchObject({ category: 'other', subjectValue: subject.value, amount: '26.00' })
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps a confirmed taxi free of itinerary controls and auto links (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    Object.assign(invoice.ocrResult, { transportType: 'other', requiresItinerary: false })
    drafts.files = [invoice, recognizedItinerary()]
    expense.upsertDraftOcrItem(invoice)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(expense.items[0]?.itineraryFileIds).toEqual([])
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    const transportField = wrapper.findAllComponents({ name: 'ElFormItem' }).find((field) => field.props('label') === '市内交通类型')
    expect(transportField).toBeDefined()
    transportField!.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'taxi')
    await flushPromises()
    expect(wrapper.findAllComponents({ name: 'ElFormItem' }).some((field) => field.props('label') === editorItineraryLabel)).toBe(false)
    expect(wrapper.find('[data-testid="editor-itinerary-upload"]').exists()).toBe(false)
    await wrapper.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    await flushPromises()
    expect(expense.buildDraftExpenseItems()[0]).toMatchObject({ transportType: 'taxi', requiresItinerary: false, itineraryFileIds: [], itineraryAutoMatchDisabled: false })
    wrapper.unmount()
  })

  it('keeps insufficient evidence manual and retries matching after the employee corrects amount, date and route', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    Object.assign(invoice.ocrResult, { transportType: 'other', requiresItinerary: false, invoiceNumbers: [], amount: '70.00', date: '2026-09-02', description: '交通费用' })
    drafts.files = [invoice, recognizedItinerary()]
    expense.upsertDraftOcrItem(invoice)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    const formItem = (label: string) => wrapper.findAllComponents({ name: 'ElFormItem' }).find((field) => field.props('label') === label)!
    formItem('市内交通类型').findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'ride_hailing')
    await flushPromises()
    expect(formItem(editorItineraryLabel).findAll('.proof-list-name').map(row => row.text())).toEqual(['行程.pdf'])
    await wrapper.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    await flushPromises()
    expect(expense.items[0]?.itineraryFileIds).toEqual([])
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    formItem('发生日期').findComponent({ name: 'ElDatePicker' }).vm.$emit('update:modelValue', '2026-09-01')
    formItem('金额（元）').findComponent({ name: 'ElInput' }).vm.$emit('update:modelValue', '60.00')
    formItem('说明').findComponent({ name: 'ElInput' }).vm.$emit('update:modelValue', '合肥机场至滨湖酒店')
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    await flushPromises()
    expect(expense.buildDraftExpenseItems()[0]?.itineraryFileIds).toEqual(['proof-1'])
    wrapper.unmount()
  })

  it.each([false, true])('lets the employee correct an automatically recognized ride-hailing invoice on both presentations (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    drafts.files = [invoice]
    expense.upsertDraftOcrItem(invoice)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    const transportField = wrapper.findAllComponents({ name: 'ElFormItem' })
      .find((field) => field.props('label') === '市内交通类型')
    expect(transportField).toBeDefined()
    expect(wrapper.text()).toContain(editorItineraryLabel)
    transportField!.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'taxi')
    await flushPromises()
    expect(wrapper.findAllComponents({ name: 'ElFormItem' }).some((field) => field.props('label') === editorItineraryLabel)).toBe(false)
    expect(wrapper.find('[data-testid="editor-itinerary-upload"]').exists()).toBe(false)
    await wrapper.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    await flushPromises()
    expect(expense.buildDraftExpenseItems()[0]).toMatchObject({ transportType: 'taxi', requiresItinerary: false })
    wrapper.unmount()
  })

  it.each([false, true])('clears city-transport-only state when an automatically recognized item changes category (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true },
      { id: 'rail_fare', name: '火车票', order: 2, manualSelectable: true },
    ]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    const itinerary = recognizedItinerary()
    drafts.files = [invoice, itinerary]
    expense.upsertDraftOcrItem(invoice)
    expense.items[0]!.itineraryFileIds = [itinerary.id]

    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    const categoryField = wrapper.findAllComponents({ name: 'ElFormItem' })
      .find((field) => field.props('label') === '费用类别')!
    categoryField.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'rail_fare')
    await flushPromises()

    expect(wrapper.findAllComponents({ name: 'ElFormItem' })
      .some((field) => field.props('label') === '市内交通类型')).toBe(false)
    expect(wrapper.findAllComponents({ name: 'ElFormItem' })
      .some((field) => field.props('label') === editorItineraryLabel)).toBe(false)
    await wrapper.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    await flushPromises()
    expect(expense.buildDraftExpenseItems()[0]).toMatchObject({
      category: 'rail_fare',
      transportType: 'other',
      requiresItinerary: false,
      itineraryFileIds: [],
    })
    wrapper.unmount()
  })

  it.each([false, true])('keeps a cleared itinerary until matching is requested from the actions beside upload (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const invoice = taxiInvoice()
    const manualItinerary = serverFile('manual-itinerary', '手动行程.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary' })
    drafts.files = [invoice, recognizedItinerary(), manualItinerary]
    expense.upsertDraftOcrItem(invoice)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(expense.items[0]?.itineraryFileIds).toEqual(['proof-1'])
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    const itinerary = wrapper.findAllComponents({ name: 'ElFormItem' }).find((field) => field.props('label') === editorItineraryLabel)!
    await itinerary.get('button[aria-label="清空所选行程单"]').trigger('click')
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    const input = { ...draft().input, items: expense.buildDraftExpenseItems() }
    expect(input.items[0]?.itineraryFileIds).toEqual([])
    expect(input.items[0]).toMatchObject({ itineraryAutoMatchDisabled: true })
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(updateReimbursementDraft).mockReturnValue(pending.promise)
    const saving = drafts.saveDraft(input)
    await vi.waitFor(() => expect(updateReimbursementDraft).toHaveBeenCalledOnce())
    pending.resolve({ ...draft(2), input })
    await saving
    await flushPromises()
    expect(expense.buildDraftExpenseItems()[0]?.itineraryFileIds).toEqual([])
    wrapper.unmount()
    invoice.ocrResult.invoiceNumbers = []
    expense.hydrateFromDraft({ ...draft(2), input }, drafts.files)
    const restored = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(expense.buildDraftExpenseItems()[0]).toMatchObject({ itineraryFileIds: [], itineraryAutoMatchDisabled: true })
    await restored.get('[data-testid="edit-expense-item"]').trigger('click')
    const actions = restored.get('.expense-item-editor .itinerary-field-actions')
    expect(actions.findAll('button').map(button => button.text())).toEqual(['自动匹配', '上传行程单'])
    const match = () => restored.get('.expense-item-editor button[aria-label="自动匹配行程单"]')
    const editorButton = (label: string) => restored.get('.expense-item-editor').findAll('button')
      .find(button => button.text() === label)!
    const editRoute = () => restored.get('.expense-item-editor textarea').setValue('合肥机场至滨湖酒店')
    const checkedItineraries = () => restored.findAll('.expense-item-editor [data-testid="proof-material-list"] input:checked')
      .map(input => input.attributes('value'))
    const changeTransport = async (type: string) => {
      const transport = restored.findAllComponents({ name: 'ElFormItem' }).find(field => field.props('label') === '市内交通类型')!
      transport.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', type)
      await flushPromises()
    }
    expect(restored.get('.expense-item-editor').text()).not.toContain('自动匹配会保存当前编辑。')
    expect(restored.get('.expense-item-editor').text()).not.toContain('已保留手动选择')
    const notice = vi.spyOn(shortNotice, 'info')
    await flushPromises()
    await restored.get(`.expense-item-editor input[value="${manualItinerary.id}"]`).setValue(true)
    const search = restored.get<HTMLInputElement>('.expense-item-editor [data-testid="proof-material-search"]')
    await search.setValue('手动行程')
    await match().trigger('click')
    expect(notice).toHaveBeenCalledExactlyOnceWith('未匹配到行程单', { duration: 2400 })
    expect(checkedItineraries()).toEqual([manualItinerary.id])
    expect(editorButton('保存').exists()).toBe(true)
    await editRoute()
    await match().trigger('click')
    await flushPromises()
    expect(match().attributes('disabled')).toBeUndefined()
    expect(checkedItineraries()).toEqual(['proof-1'])
    expect(search.element.value).toBe('手动行程')
    expect(restored.findAll('.expense-item-editor [data-testid="proof-material-list"] input').map(input => input.attributes('value')))
      .toEqual(['proof-1', manualItinerary.id])
    expect(expense.buildDraftExpenseItems()[0]).toMatchObject({ itineraryFileIds: [], itineraryAutoMatchDisabled: true })
    await changeTransport('taxi')
    await changeTransport('ride_hailing')
    expect(checkedItineraries()).toEqual([manualItinerary.id])
    await editorButton('取消').trigger('click')
    expect(expense.buildDraftExpenseItems()[0]).toMatchObject({ itineraryFileIds: [], itineraryAutoMatchDisabled: true })
    await restored.get('[data-testid="edit-expense-item"]').trigger('click')
    await editRoute()
    await match().trigger('click')
    drafts.files = [invoice, recognizedItinerary(), recognizedItinerary('proof-duplicate')]
    await flushPromises()
    await editorButton('保存').trigger('click')
    await vi.waitFor(() => expect(restored.get('.expense-item-editor .el-form-item__error').text())
      .toBe('匹配依据已变化，请重新匹配或手动选择'))
    expect(expense.buildDraftExpenseItems()[0]).toMatchObject({ itineraryFileIds: [], itineraryAutoMatchDisabled: true })
    drafts.files = [invoice, recognizedItinerary()]
    await flushPromises()
    await editorButton('保存').trigger('click')
    await flushPromises()
    expect(expense.buildDraftExpenseItems()[0]).toMatchObject({
      description: '合肥机场至滨湖酒店', itineraryFileIds: ['proof-1'], itineraryAutoMatchDisabled: false,
    })
    restored.unmount()
  })

  it.each(['other', 'local_transport'])('requires payment proof only when the source is known to be non-rail (%s)', async (categoryId) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = recognizedFile('file-1', '待确认.pdf', '600.00')
    Object.assign(source.ocrResult, { categoryId, status: categoryId === 'other' ? 'failed' : 'recognized', railType: null })
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    expense.items[0]!.category = 'rail_fare'
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    const railField = wrapper.findAllComponents({ name: 'ElFormItem' }).find((field) => field.props('label') === '铁路票种')
    expect(railField).toBeUndefined()
    expect(wrapper.findAllComponents({ name: 'ElFormItem' })
      .some(field => field.props('label') === '付款凭证')).toBe(categoryId === 'local_transport')
    expect(wrapper.find('[data-testid="payment-proof-needed"]').exists()).toBe(categoryId === 'local_transport')
    if (categoryId === 'local_transport') expect(wrapper.text()).toContain('原票识别为非铁路票据')
    wrapper.unmount()
  })

  it('discards a late purpose-change response after switching drafts without OCR or relinking', async () => {
    const pending = deferred<Awaited<ReturnType<typeof updateReimbursementDraftFile>>>()
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = [serverFile('proof-1', '原材料.pdf', 'ATTACHMENT_ONLY')]
    vi.mocked(updateReimbursementDraftFile).mockReturnValue(pending.promise)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get('[data-testid="edit-reimbursement-material"]').trigger('click')
    await flushPromises()
    const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find((entry) => entry.props('title') === '编辑')!
    dialog.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'itinerary')
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    await vi.waitFor(() => expect(updateReimbursementDraftFile).toHaveBeenCalledOnce())
    drafts.currentDraft = draft(1, 'draft-2')
    drafts.files = []
    expense.reset()
    pending.resolve({ draftId: 'draft-1', revision: 2, file: recognizedItinerary() })
    await flushPromises()
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    expect(drafts.files).toEqual([])
    expect(expense.items).toEqual([])
    expect(dialog.props('modelValue')).toBe(false)
    wrapper.unmount()
  })

  it.each(([false, true] as const).flatMap(mobile =>
    (['travel', 'general'] as const).flatMap(kind =>
      (['waybill', 'hotel_bill', 'payment_proof', 'other', 'itinerary'] as const).flatMap(proofKind =>
        [false, true].map(alreadyDismissed => ({ mobile, kind, proofKind, alreadyDismissed })),
      ),
    ),
  ))('removes obsolete source disposition when converting a receipt to $proofKind ($kind, mobile=$mobile, ignored=$alreadyDismissed)', async ({ mobile, kind, proofKind, alreadyDismissed }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = kind
    drafts.currentDraft = { ...draft(), kind }
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const source = recognizedFile('converted-source', '合成来源票据.pdf')
    const otherSource = recognizedFile('other-source', '合成保留票据.pdf')
    const payment = serverFile('existing-payment', '合成既有付款.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    drafts.files = [source, otherSource, payment]
    expense.upsertDraftOcrItem(source)
    if (alreadyDismissed) expense.removeItem(expense.items[0]!.id)
    expense.dismissDraftOcrFile(otherSource.id)
    expense.items.push({ id: 'control-row', category: 'office', source: 'manual',
      date: '2026-09-02', displayDate: '9月2日', description: '合成保留费用', amount: '60.00',
      receiptCount: 1, paymentProofFileIds: [payment.id] })
    const converted = serverFile(source.id, source.name, 'ATTACHMENT_ONLY', { attachmentKind: proofKind })
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file: converted })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 3,
      file: { ...converted, ocrStatus: 'COMPLETE' } })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const material = wrapper.find(`[data-material-file-id="${source.id}"]`)
      const sourceRow = wrapper.findAll(mobile ? '.expense-mobile-card' : '.el-table__row')
        .find(row => row.text().includes(source.name))
      const container = material.exists() ? material : sourceRow!
      await container.get('[data-testid="edit-reimbursement-material"]').trigger('click')
      const editor = wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '编辑')!
      editor.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', proofKind)
      await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      expect(expense.items.map(item => item.id)).toEqual(['control-row'])
      expect(expense.items[0]!.paymentProofFileIds).toEqual([payment.id])
      expect(expense.dismissedOcrFileIds).toEqual([otherSource.id])
      expect(drafts.files.find(file => file.id === source.id)).toMatchObject({ role: 'ATTACHMENT_ONLY', attachmentKind: proofKind })
      expect(drafts.files).toHaveLength(3)
      expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
      expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each(([false, true] as const).flatMap(mobile =>
    (['travel', 'general'] as const).flatMap(kind =>
      (['hotel_bill', 'waybill', 'itinerary'] as const).map(proofKind => ({ mobile, kind, proofKind }))),
  ))('preserves shared proof links when confirming the same material purpose ($proofKind, $kind, mobile=$mobile)', async ({ mobile, kind, proofKind }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = kind
    drafts.currentDraft = { ...draft(), kind }
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const payment = proofKind === 'itinerary' ? recognizedItinerary('shared-proof')
      : serverFile('shared-proof', '合成共享材料.png', 'ATTACHMENT_ONLY', { attachmentKind: proofKind })
    const field = { hotel_bill: 'hotelBillFileIds',
      waybill: 'waybillFileIds', itinerary: 'itineraryFileIds' }[proofKind]
    drafts.files = [payment]
    expense.items = ['first-row', 'second-row'].map(id => ({ id, category: 'office', source: 'manual',
      date: '2026-09-02', displayDate: '9月2日', description: '合成保留费用', amount: '60.00',
      receiptCount: 1, [field]: [payment.id] }))
    const before = JSON.parse(JSON.stringify(expense.items))
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file: payment })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const container = wrapper.findAll(mobile ? '.expense-mobile-card' : '.el-table__row')[0]!
      await container.get('[data-testid="edit-reimbursement-material"]').trigger('click')
      const editor = wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '编辑')!
      await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      expect(expense.items).toEqual(before)
      expect(drafts.files).toEqual([payment])
      expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
      expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each(([false, true] as const).flatMap(mobile =>
    (['travel', 'general'] as const).map(kind => ({ mobile, kind })),
  ))('keeps an ignored receipt ignored when confirming its existing purpose ($kind, mobile=$mobile)', async ({ mobile, kind }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = kind
    drafts.currentDraft = { ...draft(), kind }
    const source = recognizedFile('ignored-source', '合成忽略票据.pdf')
    drafts.files = [source]
    expense.dismissDraftOcrFile(source.id)
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file: source })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 3, file: source })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const container = wrapper.get(`[data-material-file-id="${source.id}"]`)
      await container.get('[data-testid="edit-reimbursement-material"]').trigger('click')
      const editor = wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '编辑')!
      await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
      expect(expense.items).toEqual([])
      expect(expense.dismissedOcrFileIds).toEqual([source.id])
    } finally { wrapper.unmount() }
  })

  it.each(([false, true] as const).flatMap(mobile =>
    (['travel', 'general'] as const).flatMap(kind =>
      (['linked', 'ignored'] as const).flatMap(disposition =>
        (['ACTIVE', 'DELETING'] as const).map(status => ({ mobile, kind, disposition, status })))),
  ))('reconciles receipt references after interrupted deletion ($kind, mobile=$mobile, $disposition, $status)', async ({ mobile, kind, disposition, status }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = kind
    drafts.currentDraft = { ...draft(8), kind }
    const source = recognizedFile('interrupted-source', '合成删除票据.pdf', '10.00')
    const payment = serverFile('control-proof', '合成保留付款.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    drafts.files = [source, payment]
    expense.upsertDraftOcrItem(source)
    if (disposition === 'ignored') expense.removeItem(expense.items[0]!.id)
    expense.items.push({ id: 'control-row', category: 'office', source: 'manual',
      date: '2026-09-02', displayDate: '9月2日', description: '合成保留费用', amount: '60.00',
      receiptCount: 1, paymentProofFileIds: [payment.id] })
    drafts.currentDraft.input.items = expense.buildDraftExpenseItems()
    drafts.currentDraft.input.dismissedOcrFileIds = [...expense.dismissedOcrFileIds]
    const readback = JSON.parse(JSON.stringify(drafts.currentDraft)) as ReimbursementDraft
    if (status === 'DELETING') {
      readback.revision = 9
      readback.input.items = readback.input.items.filter(item => item.sourceFileId !== source.id)
      readback.input.dismissedOcrFileIds = []
    }
    vi.mocked(deleteReimbursementDraftFile).mockRejectedValueOnce(new Error('合成清理中断'))
    vi.mocked(getReimbursementDraft).mockResolvedValue(readback)
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({ draftId: 'draft-1', revision: readback.revision,
      items: [{ ...source, status }, payment] })
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const success = vi.spyOn(shortNotice, 'success')
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const container = disposition === 'ignored' ? wrapper.get(`[data-material-file-id="${source.id}"]`)
        : wrapper.findAll(mobile ? '.expense-mobile-card' : '.el-table__row').find(row => row.text().includes(source.name))!
      await container.findAll('button').find(button => ['删除', '删除文件'].includes(button.text()))!.trigger('click')
      await flushPromises()
      expect(deleteReimbursementDraftFile).toHaveBeenCalledOnce()
      expect(getReimbursementDraft).toHaveBeenCalledOnce()
      expect(drafts.files.find(file => file.id === source.id)?.status).toBe(status)
      expect(expense.items.some(item => item.sourceFileId === source.id)).toBe(status === 'ACTIVE' && disposition === 'linked')
      expect(expense.dismissedOcrFileIds.includes(source.id)).toBe(status === 'ACTIVE' && disposition === 'ignored')
      expect(expense.items.find(item => item.id === 'control-row')?.paymentProofFileIds).toEqual([payment.id])
      if (status === 'DELETING') {
        expect(wrapper.text()).toContain('重试删除')
        expect(wrapper.text()).toContain('已同步报销内容最新状态')
        expect(success).not.toHaveBeenCalled()
      }
    } finally { wrapper.unmount() }
  })

  it('changes an existing material purpose, clears incompatible proof links and recognizes without reupload', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = taxiInvoice()
    const proof = recognizedItinerary()
    drafts.files = [source, { ...proof, attachmentKind: 'payment_proof', ocrResult: null }]
    expense.upsertDraftOcrItem(source)
    expense.items[0]!.paymentProofFileIds = [proof.id]
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file: { ...proof, ocrResult: null } })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 3, file: proof })
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    // A reused proof is deliberately not deleted when unlinked, then its purpose can be changed.
    await flushPromises()
    await openProofPicker(wrapper)
    await confirmProofSelection(wrapper, [])
    await wrapper.get('[data-testid="edit-reimbursement-material"]').trigger('click')
    await flushPromises()
    const selector = wrapper.findAllComponents({ name: 'ElDialog' }).find((entry) => entry.props('title') === '编辑')!.findComponent({ name: 'ElSelect' })
    selector.vm.$emit('update:modelValue', 'itinerary')
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text() === '保存')!.trigger('click')
    await flushPromises()
    expect(updateReimbursementDraftFile).toHaveBeenCalledWith('draft-1', proof.id, { role: 'ATTACHMENT_ONLY', attachmentKind: 'itinerary', expectedRevision: 1 }, expect.any(Object))
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    expect(expense.items[0]).toMatchObject({ itineraryFileIds: [proof.id], paymentProofFileIds: [] })
    expect(expense.items).toHaveLength(1)
    wrapper.unmount()
  })

  it.each([
    { amount: '500.00', category: 'rail_fare', railType: 'unknown', expected: false },
    { amount: '500.01', category: 'rail_fare', railType: 'unknown', expected: false },
    { amount: '600.00', category: 'rail_fare', railType: 'high_speed', expected: false },
    { amount: '600.00', category: 'rail_fare', railType: 'emu', expected: false },
    { amount: '600.00', category: 'local_transport', railType: null, expected: true },
  ] as const)('allows available payment proofs and only requires them for qualifying expenses %j', async ({ amount, category, railType, expected }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: category, name: '费用类别', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = recognizedFile('file-1', '费用.pdf', amount)
    Object.assign(source.ocrResult, { categoryId: category, railType })
    drafts.files = [source, recognizedItinerary(), serverFile('payment-1', '付款.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' }), serverFile('other-1', '其他.pdf', 'ATTACHMENT_ONLY')]
    expense.upsertDraftOcrItem(source)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    expect(wrapper.find('[data-testid="payment-proof-needed"]').exists()).toBe(expected)
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    const paymentField = wrapper.findAllComponents({ name: 'ElFormItem' }).find((field) => field.props('label') === '付款凭证')
    expect(paymentField?.findAllComponents({ name: 'ElOption' }).map((option) => option.props('value'))).toEqual(['payment-1'])
    expect(paymentField?.findComponent({ name: 'ElSelect' }).props('multipleLimit')).toBe(100)
    const railField = wrapper.findAllComponents({ name: 'ElFormItem' }).find((field) => field.props('label') === '铁路票种')
    expect(railField).toBeUndefined()
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile =>
    (['travel', 'general'] as const).flatMap(kind =>
      (['high_speed', 'emu', 'regular', 'unknown'] as const).map(observedRailType => ({ mobile, kind, observedRailType }))),
  ))('exempts railway expenses without showing a subtype selector ($kind, $observedRailType, mobile=$mobile)', async ({ mobile, kind, observedRailType }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = kind
    drafts.currentDraft = { ...draft(), kind }
    drafts.reimbursementOptions = {
      templateConfigVersion: 3, reimbursementProcessCode: 'PROC-SYNTHETIC',
      companyOptions: [], budgetCodeOptions: [], travelProfiles: [],
      subjectOptions: [
        { value: 'synthetic-rail', label: '交通费', key: null, categoryId: 'local_transport' },
      ],
    }
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const source = recognizedFile('source-rail', '合成铁路票.pdf', '600.00')
    Object.assign(source.ocrResult, { railType: observedRailType, transportType: 'rail' })
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    if (kind === 'general') expense.changeItemCategory(expense.items[0]!.id, 'synthetic-rail')
    const itemId = expense.items[0]!.id
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
      const field = (label: string) => wrapper.findAllComponents({ name: 'ElFormItem' })
        .find(entry => entry.props('label') === label)
      expect(field('付款凭证')).toBeUndefined()
      expect(field('铁路票种')).toBeUndefined()
      expect(wrapper.find('[data-testid="payment-proof-needed"]').exists()).toBe(false)
      await wrapper.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      expect(expense.items).toHaveLength(1)
      expect(expense.items[0]).toMatchObject({
        id: itemId, sourceFileId: source.id, transportType: 'rail',
        category: kind === 'general' ? 'local_transport' : 'rail_fare',
        railType: observedRailType,
      })
    } finally { wrapper.unmount() }
  })

  it('pipelines automatic classification while explicit other attachments upload without OCR', async () => {
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
    ]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    vi.mocked(uploadReimbursementDraftFile).mockImplementation(
      async (_draftId, revision, file, options) => ({
        draftId: 'draft-1',
        revision: revision + 1,
        file: serverFile(
          `file-${revision}`,
          file.name,
          options?.role ?? 'EXPENSE_SOURCE',
        ),
      }),
    )
    vi.mocked(recognizeReimbursementDraftFile).mockImplementation(
      async (_draftId, fileId, input) => {
        const uploaded = drafts.files.find((file) => file.id === fileId)!
        return {
          draftId: 'draft-1',
          revision: input.expectedRevision,
          file: recognizedFile(fileId, uploaded.name),
        }
      },
    )
    const wrapper = mount(ExpenseItemsCard, {
      global: { plugins: [pinia, ElementPlus] },
    })

    await selectFiles(wrapper, 'durable-expense-input', [
      new File(['a'], '发票一.pdf', { type: 'application/pdf' }),
      new File(['b'], '发票二.jpg', { type: 'image/jpeg' }),
    ])
    await flushPromises()
    await selectFiles(wrapper, 'durable-attachment-input', [
      new File(['c'], '行程单.pdf', { type: 'application/pdf' }),
    ])
    await flushPromises()

    expect(vi.mocked(uploadReimbursementDraftFile).mock.calls.map((call) => [
      call[1], call[2].name, call[3]?.role,
    ])).toEqual([
      [1, '发票一.pdf', 'ATTACHMENT_ONLY'],
      [2, '发票二.jpg', 'ATTACHMENT_ONLY'],
      [3, '行程单.pdf', 'ATTACHMENT_ONLY'],
    ])
    expect(vi.mocked(recognizeReimbursementDraftFile).mock.calls.map((call) => [
      call[1], call[2].expectedRevision,
    ])).toEqual([
      ['file-1', 2],
      ['file-2', 3],
    ])
    expect(expense.items.map((item) => item.id)).toEqual(['ocr-file-1', 'ocr-file-2'])
    expect(drafts.currentDraft?.revision).toBe(4)
    expect(wrapper.text()).toContain('行程单.pdf')
    expect(wrapper.text()).toContain('其他材料')
    expect(wrapper.text()).toContain('发票一.pdf 的行程')
    expect(wrapper.find('[aria-label="预览票据 发票一.pdf"]').exists()).toBe(true)
    expect(wrapper.findAll('.receipt-row').some((row) => row.text().includes('发票一.pdf'))).toBe(false)

    wrapper.unmount()
  })

  it.each([
    ['hotel', 'hotel', false], ['rail_fare', 'rail', false],
    ['local_transport', 'other', false], ['local_transport', 'taxi', false],
    ['local_transport', 'ride_hailing', true],
  ] as const)('shows itinerary editing only for ride-hailing expenses (%s/%s)', async (category, transportType, visible) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: category, name: category, order: 1, manualSelectable: true }]
    expense.items = [{
      id: 'manual', category, transportType, date: '2026-09-01', displayDate: '2026-09-01',
      description: '本次费用', amount: '10.00', receiptCount: 1, source: 'manual',
    }]
    useReimbursementDraftStore().currentDraft = draft()
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    await flushPromises()
    expect(wrapper.findAllComponents({ name: 'ElFormItem' }).some((item) =>
      String(item.props('label')).includes('对应行程单'),
    )).toBe(visible)
    wrapper.unmount()
  })

  it('keeps a source invoice fixed at one receipt and permits manual aggregate receipt counts', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = recognizedFile('file-1', '单张发票.pdf')
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    await flushPromises()
    expect(wrapper.findAllComponents({ name: 'ElInputNumber' })).toHaveLength(0)
    await wrapper.findAllComponents({ name: 'ElButton' }).find((button) => button.text() === '取消')!.trigger('click')
    await wrapper.findAll('button').find((button) => button.text() === '手动添加')!.trigger('click')
    await flushPromises()
    expect(wrapper.findAllComponents({ name: 'ElInputNumber' })).toHaveLength(1)
    expect(wrapper.findAllComponents({ name: 'ElFormItem' }).find((item) => item.props('label') === '票据张数')!.text())
      .toContain('按实际票据张数填写，证明材料不计入。')
    wrapper.unmount()
  })

  it('keeps every selected placeholder stable and publishes OCR rows together at batch completion', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const calculate = vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const upload = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
    const recognition = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    vi.mocked(uploadReimbursementDraftFile).mockReturnValueOnce(upload.promise)
      .mockImplementation(async (draftId, revision, file) => ({
        draftId, revision: revision + 1, file: serverFile('file-2', file.name, 'EXPENSE_SOURCE'),
      }))
    vi.mocked(recognizeReimbursementDraftFile)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 4, file: recognizedFile('file-1', '第一张.pdf') })
      .mockReturnValueOnce(recognition.promise)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await selectFiles(wrapper, 'durable-expense-input', [
      new File(['a'], '第一张.pdf', { type: 'application/pdf' }),
      new File(['b'], '第二张.pdf', { type: 'application/pdf' }),
    ])
    expect(wrapper.findAll('[data-testid="batch-file"]')).toHaveLength(2)
    const placeholders = wrapper.findAll('[data-testid="batch-file"]').map((row) => row.element)
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    upload.resolve({ draftId: 'draft-1', revision: 2, file: serverFile('file-1', '第一张.pdf', 'EXPENSE_SOURCE') })
    await flushPromises()
    expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(2)
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledTimes(2)
    expect(wrapper.findAll('[data-testid="batch-file"]').map((row) => row.element)).toEqual(placeholders)
    expect(expense.items).toHaveLength(0)
    expect(calculate).not.toHaveBeenCalled()
    recognition.resolve({ draftId: 'draft-1', revision: 5, file: recognizedFile('file-2', '第二张.pdf') })
    await flushPromises()
    expect(expense.items).toHaveLength(2)
    expect(wrapper.get('[data-testid="batch-progress"]').text()).toContain('2 份已完成')
    expect(wrapper.findAll('[data-testid="batch-file"]').map(row => row.element)).toEqual(placeholders)
    expect(wrapper.get('[data-testid="batch-progress"]').text()).toContain('第一张.pdf')
    expect(calculate).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('continues the batch after individual upload and OCR failures without replaying either request, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    let revision = 1
    let failedUploadAttempts = 0
    const retained: ReimbursementDraftFile[] = []
    vi.mocked(getReimbursementDraft).mockImplementation(async () => draft(revision))
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async () => ({ draftId: 'draft-1', revision, items: [...retained] }))
    vi.mocked(uploadReimbursementDraftFile).mockImplementation(async (draftId, expected, file) => {
      expect(expected).toBe(revision)
      if (file.name === '上传失败.pdf' && failedUploadAttempts++ === 0) throw new Error('单张上传失败')
      const uploaded = serverFile(`file-${revision}`, file.name, 'EXPENSE_SOURCE')
      retained.push(uploaded)
      return { draftId, revision: ++revision, file: uploaded }
    })
    vi.mocked(recognizeReimbursementDraftFile).mockImplementation(async (draftId, fileId, input) => {
      expect(input.expectedRevision).toBeLessThanOrEqual(revision)
      const uploaded = retained.find((file) => file.id === fileId)!
      if (uploaded.name === '识别失败.pdf') throw new Error('单张识别失败')
      const result = recognizedFile(fileId, uploaded.name)
      retained[retained.indexOf(uploaded)] = result
      return { draftId, revision, file: result }
    })
    const wrapper = mount(ExpenseItemsCard, { attachTo: document.body, props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await selectFiles(wrapper, 'durable-expense-input', ['上传失败.pdf', '识别失败.pdf', '成功一.pdf', '成功二.pdf'].map((name) =>
      new File(['pdf'], name, { type: 'application/pdf' }),
    ))
    await flushPromises()
    expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(4)
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledTimes(3)
    expect(expense.items.map((item) => item.description)).toEqual(['成功一.pdf 的行程', '成功二.pdf 的行程'])
    expect(wrapper.get('[data-testid="batch-progress"]').text()).toContain('单张上传失败')
    expect(wrapper.get('[data-testid="batch-progress"]').text()).not.toContain('单张识别失败')
    expect(wrapper.get('[data-material-file-id] .receipt-error').text()).toContain('单张识别失败')
    const failedUploadRow = wrapper.findAll('[data-testid="batch-file"]')
      .find((row) => row.text().includes('上传失败.pdf'))
    expect(failedUploadRow).toBeDefined()
    expect(failedUploadRow!.text()).toContain('重试上传')
    expect(failedUploadRow!.text()).toContain('移除')
    const retry = failedUploadRow!.findAll('button').find((button) => button.text() === '重试上传')!
    retry.element.focus()
    await retry.trigger('click')
    await flushPromises()
    expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(5)
    expect(expense.items.map((item) => item.description)).toContain('上传失败.pdf 的行程')
    expect(failedUploadRow!.text()).toContain('已完成')
    expect(drafts.processingFiles).toBe(false)
    expect(document.activeElement).toBe(failedUploadRow?.element)
    wrapper.unmount()
  })

  it.each([false, true])('keeps a persisted automatic-classification failure and its request number visible, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const uploaded = serverFile('file-1', '排队票据.pdf', 'ATTACHMENT_ONLY', {
      materialClassification: {
        status: 'pending', kind: 'unknown', reason: null, pageCount: 1,
      },
    })
    const failed = serverFile('file-1', '排队票据.pdf', 'ATTACHMENT_ONLY', {
      ocrStatus: 'FAILED',
      materialClassification: {
        status: 'needs_confirmation', kind: 'unknown', reason: '本地识别繁忙，请稍后重试', pageCount: 1,
        error: { code: 'OCR_BUSY', message: '本地识别繁忙，请稍后重试', requestId: 'synthetic-classification-timeout' },
      },
    })
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 2, file: uploaded,
    })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 2, file: failed,
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })

    await selectFiles(wrapper, 'durable-expense-input', [
      new File(['pdf'], '排队票据.pdf', { type: 'application/pdf' }),
    ])
    await flushPromises()

    const batch = wrapper.get('[data-testid="batch-progress"]')
    expect(batch.text()).toContain('1 份待处理')
    expect(batch.get('[data-stage="recognition"] strong').text()).toBe('0 份')
    expect(batch.text()).not.toContain('自动识别繁忙')
    const pending = wrapper.get('[data-material-file-id="file-1"]')
    expect(pending.text()).toContain('自动识别繁忙')
    expect(pending.get('.request-reference').text()).toContain('synthetic-classification-timeout')
    expect(batch.text()).not.toContain('已处理完成')
    expect(expense.items).toHaveLength(0)
    wrapper.unmount()
    const reloaded = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      expect(reloaded.get('[data-material-file-id="file-1"] .request-reference').text())
        .toContain('synthetic-classification-timeout')
    } finally { reloaded.unmount() }
  })

  it.each([false, true].flatMap(mobile => [false, true].map(keep => ({ mobile, keep }))))(
    'resolves a failed receipt through the material list without counting it as recognized, mobile=$mobile attachment=$keep',
    async ({ mobile, keep }) => {
      const expense = useExpenseStore()
      expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
      const drafts = useReimbursementDraftStore()
      drafts.currentDraft = draft()
      const name = '合成待补费用.pdf'
      const id = 'file-1'
      const recognized = recognizedFile(id, name)
      const failed = {
        ...recognized, ocrStatus: 'FAILED',
        ocrResult: { ...recognized.ocrResult, amount: null, status: 'failed',
          error: { code: 'OCR_FAILED', message: '合成票面读取失败' } },
      } satisfies ReimbursementDraftFile
      vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({
        draftId: 'draft-1', revision: 2, file: serverFile(id, name, 'ATTACHMENT_ONLY'),
      })
      vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file: failed })
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      try {
        await selectFiles(wrapper, 'durable-expense-input', [new File(['pdf'], name, { type: 'application/pdf' })])
        await flushPromises()
        const batch = wrapper.get('[data-testid="batch-progress"]')
        const pending = wrapper.get('[data-material-file-id="file-1"]')
        expect(batch.text()).not.toContain('合成票面读取失败')
        expect(pending.text()).toContain('合成票面读取失败')
        expect(pending.text()).toContain('重新识别')
        const action = keep ? '保留为附件' : '添加到费用明细'
        await pending.findAll('button').find(button => button.text() === action)!.trigger('click')
        await flushPromises()
        if (!keep) {
          expect(batch.get('[data-testid="batch-outcome"]').text()).toContain('1 份待处理')
          expect(batch.text()).toContain('待补费用信息')
          expect(batch.get('[data-batch-review]').text()).toBe('去补填')
          expect(expense.items[0]?.amount).toBe('')
          expense.items[0]!.amount = '45.00'
          await flushPromises()
        }
        expect(batch.get('[data-testid="batch-outcome"]').text()).toContain('1 份已完成')
        expect(batch.text()).toContain(keep ? '已保留为附件' : '已添加到费用明细')
        expect(batch.text()).not.toContain('待处理')
        expect(batch.text()).not.toContain('重新识别')
        expect(batch.get('[data-stage="recognition"] strong').text()).toBe('0 份')
        expect(expense.dismissedOcrFileIds).toEqual(keep ? [id] : [])
        expect(expense.items.map(item => item.sourceFileId)).toEqual(keep ? [] : [id])
      } finally {
        wrapper.unmount()
      }
    },
  )

  it.each(
    [false, true].flatMap(mobile => [false, true].map(readDisconnected => ({ mobile, readDisconnected }))),
  )('publishes saved results in order after a lost OCR response, mobile=$mobile, late read=$readDisconnected', async ({ mobile, readDisconnected }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const name = '合成首次识别.pdf'
    const uploaded = serverFile('file-1', name, 'ATTACHMENT_ONLY', {
      materialClassification: { status: 'pending', kind: 'unknown', reason: null, pageCount: 1 },
    })
    const complete = recognizedFile('file-1', name)
    complete.materialClassification = { status: 'classified', kind: 'expense', reason: null, pageCount: 1 }
    const second = recognizedFile('file-2', '合成第二张票据.pdf')
    second.materialClassification = complete.materialClassification
    vi.mocked(uploadReimbursementDraftFile)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: uploaded })
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, file: {
        ...uploaded, id: second.id, name: second.name, sortOrder: 2,
      } })
    vi.mocked(recognizeReimbursementDraftFile)
      .mockImplementationOnce(async () => {
        if (readDisconnected) vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('首次回读网络中断'))
        else {
          vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft(3))
          vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, items: [complete, second] })
        }
        throw new Error('首次识别响应丢失')
      })
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, file: second })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await selectFiles(wrapper, 'durable-expense-input', [name, second.name]
        .map(filename => new File(['pdf'], filename, { type: 'application/pdf' })))
      await flushPromises()
      expect(recognizeReimbursementDraftFile).toHaveBeenCalledTimes(2)
      if (readDisconnected) {
        expect(expense.items).toHaveLength(0)
        vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, items: [complete, second] })
        await drafts.refreshCurrentFiles()
        await flushPromises()
      }
      expect(expense.items.map(item => item.sourceFileId)).toEqual([complete.id, second.id])
      const batch = wrapper.get('[data-testid="batch-progress"]')
      expect(batch.text()).toContain('2 份已完成')
      expect(batch.get('[data-stage="recognition"] strong').text()).toBe('2 份')
      expect(wrapper.text()).not.toContain('首次识别响应丢失')
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => (['recognized', 'ignored', 'edited', 'failed', 'needsConfirmation', 'deleted'] as const)
    .map(outcome => ({ mobile, outcome }))))(
    'uses the persisted $outcome after reopening while OCR is running, mobile=$mobile', async ({ mobile, outcome }) => {
      const expense = useExpenseStore()
      expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
      const drafts = useReimbursementDraftStore()
      drafts.currentDraft = draft()
      const completed = recognizedFile('file-1', '票据.pdf')
      const running = serverFile(completed.id, completed.name, 'ATTACHMENT_ONLY', {
        ocrStatus: 'RUNNING',
        materialClassification: { status: 'pending', kind: 'unknown', reason: null, pageCount: 1 },
      })
      drafts.files = [running]
      if (outcome === 'ignored') expense.dismissedOcrFileIds = [completed.id]
      if (outcome === 'edited') {
        expect(expense.upsertDraftOcrItem(completed)).toBe(true)
        expense.items[0]!.description = '手工核对后的说明'
      }
      const finalFiles = outcome === 'deleted' ? [] : outcome === 'needsConfirmation' ? [{
        ...running, ocrStatus: 'COMPLETE' as const,
        materialClassification: { status: 'needs_confirmation' as const, kind: 'unknown' as const,
          reason: '未能确定材料用途，请手动确认', pageCount: 1 },
      }] : outcome === 'failed' ? [{
        ...running, ocrStatus: 'FAILED' as const,
        materialClassification: { status: 'needs_confirmation' as const, kind: 'unknown' as const,
          reason: null, pageCount: 1,
          error: { code: 'OCR_TIMEOUT', message: '识别超时', requestId: 'ocr-timeout' } },
      }] : [{
        ...completed, materialClassification: { status: 'classified' as const, kind: 'expense' as const,
          reason: null, pageCount: 1 },
      }]
      vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
        draftId: 'draft-1', revision: 1, items: finalFiles,
      })

      vi.useFakeTimers()
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      try {
        await vi.advanceTimersByTimeAsync(2500)
        await flushPromises()
        await drafts.refreshCurrentFiles()
        await flushPromises()

        expect(expense.items.map(item => item.sourceFileId)).toEqual(
          outcome === 'recognized' || outcome === 'edited' ? [completed.id] : [],
        )
        if (outcome === 'edited') expect(expense.items[0]!.description).toBe('手工核对后的说明')
        if (outcome === 'failed') expect(wrapper.text()).toContain('识别超时')
        if (outcome === 'needsConfirmation') {
          expect(wrapper.find('[data-testid="batch-progress"]').exists()).toBe(false)
          const row = wrapper.get('[data-material-file-id="file-1"]')
          expect(row.text()).toContain('未能确定材料用途，请手动确认')
          expect(row.findAll('button').some(button => button.text() === '确认用途')).toBe(true)
        }
        expect(drafts.files).toEqual(finalFiles)
        expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
      } finally {
        wrapper.unmount()
        vi.useRealTimers()
      }
    },
  )

  it.each([false, true].flatMap(mobile => (['gateway', 'running', 'failed', 'readDisconnected', 'changedPurpose', 'confirmedAfterFailure', 'nextBatch'] as const)
    .map(outcome => ({ mobile, outcome }))))(
    'uses the persisted $outcome after losing the final OCR response, mobile=$mobile', async ({ mobile, outcome }) => {
      const expense = useExpenseStore()
      expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
      const drafts = useReimbursementDraftStore()
      drafts.currentDraft = draft()
      const name = '合成首次识别.pdf'
      const uploaded = serverFile('file-1', name, 'ATTACHMENT_ONLY', {
        materialClassification: { status: 'pending', kind: 'unknown', reason: null, pageCount: 1 },
      })
      const complete = recognizedFile('file-1', name)
      complete.materialClassification = { status: 'classified', kind: 'expense', reason: null, pageCount: 1 }
      const startsRunning = ['running', 'changedPurpose', 'confirmedAfterFailure', 'nextBatch'].includes(outcome)
      const readbackFile = outcome === 'gateway' ? complete : startsRunning ? { ...uploaded, ocrStatus: 'RUNNING' as const }
        : serverFile('file-1', name, 'ATTACHMENT_ONLY', {
          ocrStatus: 'FAILED', materialClassification: { status: 'needs_confirmation', kind: 'unknown', reason: null, pageCount: 1,
            error: { message: '无法读取材料版面', code: 'OCR_FAILED', requestId: 'synthetic-ocr-read-failed' } },
        })
      vi.mocked(uploadReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: uploaded })
      vi.mocked(recognizeReimbursementDraftFile).mockImplementationOnce(async () => {
        if (outcome === 'readDisconnected') {
          vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('首次回读网络中断'))
        } else {
          vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft(2))
          vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, items: [readbackFile] })
        }
        throw Object.assign(new Error('Gateway Timeout'), {
          isAxiosError: true, response: { status: 504, data: '<html>Gateway Timeout</html>' },
        })
      })
      vi.useFakeTimers()
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      try {
        await selectFiles(wrapper, 'durable-expense-input', [new File(['pdf'], name, { type: 'application/pdf' })])
        await flushPromises()
        const batch = wrapper.get('[data-testid="batch-progress"]')
        if (outcome === 'readDisconnected') {
          expect(batch.text()).toContain('1 份待处理')
          vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, items: [complete] })
          await drafts.refreshCurrentFiles()
          await flushPromises()
        }
        if (outcome === 'changedPurpose' || outcome === 'confirmedAfterFailure') {
          const other: ReimbursementDraftFile = {
            ...uploaded, ocrStatus: outcome === 'confirmedAfterFailure' ? 'FAILED' : 'NOT_REQUESTED',
            materialClassification: { status: 'confirmed', kind: 'other', reason: null, pageCount: 1 },
          }
          vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, items: [other] })
          await vi.advanceTimersByTimeAsync(2500)
          expect(wrapper.emitted('material-revision-changed')).toHaveLength(1)
          vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft(3))
          vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, items: [other] })
          expect(await drafts.loadDraft('draft-1', true)).toBe(true)
          await flushPromises()
          expect(batch.text()).toContain('1 份已完成')
          expect(batch.find('[data-stage="recognition"]').exists()).toBe(false)
          expect(expense.items).toHaveLength(0)
          return
        }
        if (outcome === 'nextBatch') {
          const next = recognizedFile('file-2', '另一批.pdf')
          next.materialClassification = complete.materialClassification
          const nextUploaded = { ...uploaded, id: next.id, name: next.name }
          const nextResponse = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
          vi.mocked(uploadReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, file: nextUploaded })
          vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(nextResponse.promise)
          await selectFiles(wrapper, 'durable-expense-input', [new File(['pdf'], next.name, { type: 'application/pdf' })])
          await flushPromises()
          vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, items: [
            complete, { ...nextUploaded, ocrStatus: 'RUNNING' },
          ] })
          await vi.advanceTimersByTimeAsync(2500)
          expect(drafts.files[0]?.ocrStatus).toBe('COMPLETE')
          expect(expense.items).toHaveLength(0)
          nextResponse.resolve({ draftId: 'draft-1', revision: 3, file: next })
          await flushPromises()
          expect(expense.items.map(item => item.sourceFileId)).toEqual([complete.id, next.id])
          expense.items[0]!.description = '手工核对后的说明'
          vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, items: [complete, next] })
          await drafts.refreshCurrentFiles()
          await flushPromises()
          expect(expense.items.map(item => item.sourceFileId)).toEqual([complete.id, next.id])
          expect(expense.items[0]!.description).toBe('手工核对后的说明')
          expect(recognizeReimbursementDraftFile).toHaveBeenCalledTimes(2)
          return
        }
        if (outcome === 'running') {
          expect(batch.text()).toContain('识别中')
          expect(batch.text()).not.toContain('待处理')
          expect(expense.items).toHaveLength(0)
          vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, items: [complete] })
          await vi.advanceTimersByTimeAsync(2500)
          await flushPromises()
        }
        if (outcome === 'failed') {
          expect(batch.text()).toContain('1 份待处理')
          const pending = wrapper.get('[data-material-file-id="file-1"]')
          expect(pending.text()).toContain('无法读取材料版面')
          expect(pending.get('.request-reference').text()).toContain('synthetic-ocr-read-failed')
          expect(expense.items).toHaveLength(0)
        } else {
          expect(batch.text()).toContain('1 份已完成')
          expect(batch.get('[data-stage="recognition"] strong').text()).toBe('1 份')
          expect(expense.items.map(item => item.sourceFileId)).toEqual([complete.id])
        }
        expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
        expect(drafts.mutationError).toBe('')
        expect(wrapper.text()).not.toContain('请重试或手工填写')
      } finally {
        wrapper.unmount()
        vi.useRealTimers()
      }
    },
  )

  it.each([false, true])('includes a payment proof in recognition progress when edited into an itinerary, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'hotel', name: '住宿费', order: 1, manualSelectable: true }]
    expense.upsertManualItem({ category: 'hotel', description: '合成住宿费用', date: '2026-09-01', displayDate: '2026-09-01', amount: '600.00', receiptCount: 1 })
    useReimbursementDraftStore().currentDraft = draft()
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft())
    const proof = serverFile('payment-1', '合成付款截图.jpg', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    vi.mocked(uploadReimbursementDraftFile)
      .mockRejectedValueOnce(new Error('合成票据上传超时'))
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: proof })
    vi.mocked(updateReimbursementDraftFile).mockResolvedValueOnce({
      draftId: 'draft-1', revision: 3, file: { ...proof, attachmentKind: 'itinerary' },
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await selectFiles(wrapper, 'durable-expense-input', [new File(['pdf'], '合成失败票据.pdf', { type: 'application/pdf' })])
      await flushPromises()
      const progress = () => wrapper.get('[data-stage="recognition"] strong').text()
      const picker = await openProofPicker(wrapper)
      await picker.get('[data-testid="proof-picker-upload"]').trigger('click')
      await selectFiles(wrapper, 'durable-payment-proof-input', [new File(['image'], proof.name, { type: 'image/jpeg' })])
      await flushPromises()
      await picker.findAll('button').find(button => button.text() === '取消')!.trigger('click')
      expect(progress()).toBe('0 份')

      const row = wrapper.get('[data-material-file-id="payment-1"]')
      await row.findAll('button').find(button => button.text() === '编辑')!.trigger('click')
      const editor = materialEditor(wrapper)
      editor.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'itinerary')
      const recognition = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
      vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(recognition.promise)
      await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      expect(progress()).toBe('0/2')
      expect(wrapper.get('.batch-progress-title').text()).toBe('正在处理材料')

      recognition.resolve({ draftId: 'draft-1', revision: 4, file: { ...recognizedItinerary(proof.id), name: proof.name } })
      await flushPromises()
      expect(progress()).toBe('1 份')
      const failed = wrapper.findAll('[data-testid="batch-file"]').find(file => file.text().includes('合成失败票据.pdf'))!
      expect(failed.text()).toContain('重试上传')
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true].flatMap(mobile => (['itinerary', 'other'] as const).map(purpose => ({ mobile, purpose }))))(
    'updates recognition progress when a classified payment proof becomes $purpose, mobile=$mobile', async ({ mobile, purpose }) => {
    useReimbursementDraftStore().currentDraft = draft()
    const name = '合成自动分类付款凭证.jpg'
    const uploaded = serverFile('payment-1', name, 'ATTACHMENT_ONLY', {
      materialClassification: { status: 'pending', kind: 'unknown', reason: null, pageCount: 1 },
    })
    const payment = {
      ...uploaded, attachmentKind: 'payment_proof' as const, ocrStatus: 'COMPLETE' as const,
      materialClassification: { status: 'classified' as const, kind: 'payment_proof' as const, reason: null, pageCount: 1 },
    }
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: uploaded })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: payment })
    const changed = serverFile(uploaded.id, name, 'ATTACHMENT_ONLY', {
      attachmentKind: purpose, materialClassification: { status: 'confirmed', kind: purpose, reason: null, pageCount: 1 },
    })
    vi.mocked(updateReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, file: changed })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await selectFiles(wrapper, 'durable-expense-input', [new File(['image'], name, { type: 'image/jpeg' })])
      await flushPromises()
      const batch = wrapper.get('[data-testid="batch-progress"]')
      const progress = () => batch.get('[data-stage="recognition"] strong').text()
      expect(progress()).toBe('1 份')

      await wrapper.get('[data-material-file-id="payment-1"] [data-testid="edit-reimbursement-material"]').trigger('click')
      const editor = materialEditor(wrapper)
      editor.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', purpose)
      const recognition = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
      if (purpose === 'itinerary') vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(recognition.promise)
      await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      if (purpose === 'other') {
        expect(batch.get('.batch-progress-title').text()).toBe('本批材料已处理')
        expect(batch.get('[data-stage="upload"] strong').text()).toBe('1 份')
        expect(batch.find('[data-stage="recognition"]').exists()).toBe(false)
        expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
        return
      }
      expect(batch.get('.batch-progress-title').text()).toBe('正在处理材料')
      expect(batch.get('[data-testid="batch-file"]').text()).toContain('识别中')
      expect(progress()).toBe('0/1')

      recognition.resolve({ draftId: 'draft-1', revision: 4, file: { ...recognizedItinerary(uploaded.id), name } })
      await flushPromises()
      expect(batch.get('.batch-progress-title').text()).toBe('本批材料已处理')
      expect(progress()).toBe('1 份')
    } finally {
      wrapper.unmount()
    }
  })

  it.each(
    [false, true].flatMap(mobile => (['retry', 'retryResponseLost', 'retrySplitResponseLost', 'retryRunning', 'retryRunningFailed', 'confirm', 'confirmAfterFailure', 'change', 'failed', 'rejected', 'responseLost'] as const)
      .map(action => ({ mobile, action }))),
  )('keeps unknown material pending until $action resolves it, mobile=$mobile', async ({ mobile, action }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const name = '合成待确认.pdf'
    const uploaded = serverFile('file-1', name, 'ATTACHMENT_ONLY', {
      materialClassification: { status: 'pending', kind: 'unknown', reason: null, pageCount: 1 },
    })
    const unknown = serverFile('file-1', name, 'ATTACHMENT_ONLY', {
      ocrStatus: action === 'confirmAfterFailure' ? 'FAILED' : 'COMPLETE',
      materialClassification: {
        status: 'needs_confirmation', kind: 'unknown', reason: '材料未完整识别，请确认用途或拆分后重传', reasonCode: 'incomplete_read', pageCount: 1,
      },
    })
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 2, file: uploaded,
    })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 2, file: unknown,
    })
    const confirmsOther = action === 'confirm' || action === 'confirmAfterFailure'
    const confirmed = serverFile('file-1', name, confirmsOther ? 'ATTACHMENT_ONLY' : 'EXPENSE_SOURCE', {
      ocrStatus: confirmsOther ? unknown.ocrStatus : 'NOT_REQUESTED',
      materialClassification: {
        status: 'confirmed', kind: confirmsOther ? 'other' : 'expense', reason: null, pageCount: 1,
      },
    })
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 3,
      file: confirmed,
    })
    const pollsRetry = action === 'retryRunning' || action === 'retryRunningFailed'
    if (pollsRetry) vi.useFakeTimers()
    const splitReason = '此 PDF 有多页，请上传单页发票原件。'
    const measure = HTMLElement.prototype.getClientRects
    const layout = action === 'retryRunning' ? vi.spyOn(HTMLElement.prototype, 'getClientRects')
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches('.expense-mobile-card [data-expense-focus-id]')) return { length: 1 } as DOMRectList
        return measure.call(this)
      }) : undefined
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, attachTo: document.body, global: { plugins: [pinia, ElementPlus] } })
    try {
      await selectFiles(wrapper, 'durable-expense-input', [
        new File(['pdf'], name, { type: 'application/pdf' }),
      ])
      await flushPromises()
      const batch = wrapper.get('[data-testid="batch-progress"]')
      expect(batch.text()).toContain('1 份待处理')
      expect(batch.get('[data-stage="recognition"] strong').text()).toBe('0 份')
      expect(batch.get('[data-batch-review]').text()).toBe('去处理')
      const row = wrapper.get('[data-material-file-id="file-1"]')
      expect(row.text()).toContain('材料未完整识别，请确认用途或拆分后重传')
      expect(row.findAll('button').some(button => button.text() === '确认用途')).toBe(true)
      const recognized = recognizedFile('file-1', name)
      const loseRecognitionResponse = (revision: number, file: ReimbursementDraftFile = recognized) => {
        vi.mocked(recognizeReimbursementDraftFile).mockImplementationOnce(async () => {
          vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft(revision))
          vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision, items: [file] })
          throw new Error('重新识别响应丢失')
        })
      }
      const retryButton = row.get<HTMLButtonElement>('[data-testid="retry-material-recognition"]')
      if (action === 'retry' || action === 'retryResponseLost' || action === 'retrySplitResponseLost' || pollsRetry) {
        recognized.materialClassification = { status: 'classified', kind: 'expense', reason: null, pageCount: 1 }
        if (pollsRetry) loseRecognitionResponse(3, { ...unknown, ocrStatus: 'RUNNING' })
        else if (action === 'retryResponseLost') loseRecognitionResponse(3)
        else if (action === 'retrySplitResponseLost') loseRecognitionResponse(3, {
          ...unknown, materialClassification: {
            status: 'needs_confirmation', kind: 'unknown', reason: splitReason, reasonCode: 'single_page_required', pageCount: 2,
          },
        })
        else vi.mocked(recognizeReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, file: recognized })
        retryButton.element.focus()
        await retryButton.trigger('click')
      } else {
        await row.get('[data-testid="edit-reimbursement-material"]').trigger('click')
        const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find(item => item.props('title') === '编辑')!
        if (!confirmsOther) {
          dialog.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'expense')
          recognized.materialClassification = confirmed.materialClassification
          if (action === 'failed') {
            recognized.ocrStatus = 'FAILED'
            recognized.ocrResult = { ...recognized.ocrResult, status: 'failed',
              error: { code: 'OCR_FAILED', message: '重新识别失败，请重试' } }
          }
          if (action === 'rejected') {
            vi.mocked(recognizeReimbursementDraftFile).mockRejectedValueOnce(new Error('重新识别请求失败'))
          } else if (action === 'responseLost') {
            loseRecognitionResponse(4)
          } else {
            vi.mocked(recognizeReimbursementDraftFile).mockResolvedValueOnce({
              draftId: 'draft-1', revision: 4, file: recognized,
            })
          }
        }
        await dialog.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      }
      await flushPromises()
      if (pollsRetry) {
        expect(batch.text()).toContain('重试中')
        expect(batch.text()).not.toContain('待处理')
        expect(row.text()).toContain('材料未完整识别，请确认用途或拆分后重传')
        expect(row.get('[data-testid="retry-material-recognition"]').element).toBe(retryButton.element)
        expect(retryButton.attributes('aria-busy')).toBe('true')
        expect(document.activeElement).toBe(retryButton.element)
        const terminal: ReimbursementDraftFile = action === 'retryRunning' ? recognized : {
          ...unknown, ocrStatus: 'FAILED', materialClassification: {
            status: 'needs_confirmation', kind: 'unknown', reason: '合成材料再次识别失败', pageCount: 1,
          },
        }
        vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, items: [terminal] })
        await vi.advanceTimersByTimeAsync(2500)
        await flushPromises()
        expect(batch.text()).not.toContain('材料未完整识别，请确认用途或拆分后重传')
        if (action === 'retryRunningFailed') {
          expect(row.text()).toContain('合成材料再次识别失败')
          expect(retryButton.attributes('aria-busy')).toBe('false')
          expect(document.activeElement).toBe(retryButton.element)
        } else {
          expect(batch.find('[data-batch-retry]').exists()).toBe(false)
          const edit = wrapper.get('.expense-mobile-card [data-testid="edit-expense-item"]')
          expect(document.activeElement).toBe(edit.element)
        }
      }
      expect(recognizeReimbursementDraftFile).toHaveBeenCalledTimes(confirmsOther ? 1 : 2)
      const remainsPending = ['failed', 'rejected', 'retryRunningFailed', 'retrySplitResponseLost'].includes(action)
      expect(batch.text()).toContain(remainsPending ? '1 份待处理' : '1 份已完成')
      if (action === 'retrySplitResponseLost') {
        expect(batch.text()).toContain('需拆分')
        expect(row.text()).toContain(splitReason)
        expect(row.find('[data-testid="retry-material-recognition"]').exists()).toBe(false)
        expect(wrapper.text()).not.toContain('重新识别响应丢失')
      }
      if (action === 'failed') expect(row.text()).toContain('重新识别失败')
      if (action === 'rejected') {
        expect(wrapper.get('[data-material-file-id="file-1"] .material-state-recovery').text()).toContain('重新识别请求失败')
        expect(batch.text()).not.toContain('重新识别请求失败')
      }
      const identified = !confirmsOther && !remainsPending
      if (confirmsOther) expect(batch.find('[data-stage="recognition"]').exists()).toBe(false)
      else expect(batch.get('[data-stage="recognition"] strong').text()).toBe(identified ? '1 份' : '0 份')
      expect(expense.items).toHaveLength(identified ? 1 : 0)
      if (identified) expect(wrapper.text()).not.toContain('重新识别响应丢失')
      if (action === 'failed') {
        const other = serverFile('file-1', name, 'ATTACHMENT_ONLY', {
          materialClassification: { status: 'confirmed', kind: 'other', reason: null, pageCount: 1 },
        })
        vi.mocked(updateReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 5, file: other })
        const failedRow = wrapper.get('[data-material-file-id="file-1"]')
        await failedRow.findAll('button').find(button => button.text() === '编辑')!.trigger('click')
        const editor = materialEditor(wrapper)
        editor.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'other')
        await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
        await flushPromises()
        expect(drafts.files[0]).toEqual(other)
        expect(recognizeReimbursementDraftFile).toHaveBeenCalledTimes(2)
        expect(batch.text()).toContain('1 份已完成')
        expect(batch.find('[data-stage="recognition"]').exists()).toBe(false)
      }
    } finally {
      wrapper.unmount()
      layout?.mockRestore()
      if (pollsRetry) vi.useRealTimers()
    }
  })

  it.each([false, true])('reports duplicates in the batch without a toast or recognition, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const duplicateError = Object.assign(new Error('duplicate'), {
      isAxiosError: true,
      response: {
        status: 409,
        data: {
          requestId: 'synthetic-duplicate-expense',
          error: {
            code: 'REIMBURSEMENT_FILE_DUPLICATE',
            message: '该文件已在本次报销中上传，已跳过：已上传.png',
          },
        },
      },
    })
    vi.mocked(uploadReimbursementDraftFile)
      .mockRejectedValueOnce(duplicateError)
      .mockResolvedValueOnce({
        draftId: 'draft-1',
        revision: 2,
        file: serverFile('file-1', '新票据.png', 'ATTACHMENT_ONLY'),
      })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1',
      revision: 2,
      file: recognizedFile('file-1', '新票据.png'),
    })
    const notice = vi.spyOn(shortNotice, 'info')
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })

    await selectFiles(wrapper, 'durable-expense-input', [
      new File(['same'], '重复票据.png', { type: 'image/png' }),
      new File(['new'], '新票据.png', { type: 'image/png' }),
    ])
    await flushPromises()

    expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(2)
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(expense.items).toHaveLength(1)
    expect(drafts.mutationError).toBe('')
    expect(notice).not.toHaveBeenCalled()
    const batch = wrapper.get('[data-testid="batch-progress"]')
    expect(batch.text()).toContain('已跳过 1')
    expect(batch.get('[data-stage="upload"] strong').text()).toBe('1 份')
    expect(batch.get('[data-stage="recognition"] strong').text()).toBe('1 份')
    expect(batch.text()).not.toContain('重复票据.png')
    expect(batch.text()).not.toContain('重试上传')

    vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(duplicateError)
    await selectFiles(wrapper, 'durable-expense-input', [new File(['same'], '重复票据.png', { type: 'image/png' })])
    await flushPromises()
    expect(batch.text()).toContain('已跳过 1 份重复文件')
    expect(batch.find('[role="progressbar"]').exists()).toBe(false)
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()

    wrapper.unmount()
  })

  it('uploads B while recognizing A, keeps one OCR lane, and publishes all rows only after the last result', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const calculate = vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const uploadB = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
    const ocrA = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    const ocrB = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    vi.mocked(uploadReimbursementDraftFile)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: serverFile('a', 'A.pdf', 'ATTACHMENT_ONLY') })
      .mockReturnValueOnce(uploadB.promise)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 4, file: serverFile('c', 'C.pdf', 'ATTACHMENT_ONLY') })
    vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(ocrA.promise).mockReturnValueOnce(ocrB.promise)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 4, file: recognizedFile('c', 'C.pdf') })
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await selectFiles(wrapper, 'durable-expense-input', ['A.pdf', 'B.pdf', 'C.pdf'].map((name) => new File(['pdf'], name, { type: 'application/pdf' })))
    await flushPromises()
    const placeholders = wrapper.findAll('[data-testid="batch-file"]').map((row) => row.element)
    expect(placeholders).toHaveLength(3)
    expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(2)
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(drafts.pendingMutations).toBe(2)
    expect(wrapper.get('[data-testid="batch-lane-counts"]').get('[data-stage="upload"] [role="progressbar"]').attributes('aria-valuetext')).toBe('1/3 份')
    expect(wrapper.get('[data-testid="batch-lane-counts"]').get('[data-stage="recognition"] [role="progressbar"]').attributes('aria-valuetext')).toBe('0/3 份')
    expect(wrapper.findAll('[data-testid="batch-file"]').map((row) => row.text())).toEqual(['A.pdf识别中', 'B.pdf上传中', 'C.pdf等待上传'])
    expect(wrapper.find('.expense-table').exists()).toBe(false)
    expect(wrapper.text()).toContain('还没有费用明细')
    expect(wrapper.findAll('button').find((button) => button.text() === '手动添加')!.attributes('disabled')).toBeDefined()
    await selectFiles(wrapper, 'durable-expense-input', [new File(['pdf'], '重复点击.pdf')])
    uploadB.resolve({ draftId: 'draft-1', revision: 3, file: serverFile('b', 'B.pdf', 'ATTACHMENT_ONLY') })
    await flushPromises()
    expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(3)
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(expense.items).toHaveLength(0)
    expect(calculate).not.toHaveBeenCalled()
    expect(wrapper.findAll('[data-testid="batch-file"]').map((row) => row.element)).toEqual(placeholders)
    ocrA.resolve({ draftId: 'draft-1', revision: 2, file: recognizedFile('a', 'A.pdf') })
    await flushPromises()
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledTimes(2)
    expect(wrapper.get('[data-testid="batch-lane-counts"]').get('[data-stage="recognition"] [role="progressbar"]').attributes('aria-valuetext')).toBe('1/3 份')
    expect(drafts.currentDraft!.revision).toBe(4)
    expect(expense.items).toHaveLength(0)
    expect(wrapper.find('.expense-table').exists()).toBe(false)
    expect(wrapper.text()).toContain('还没有费用明细')
    ocrB.resolve({ draftId: 'draft-1', revision: 4, file: recognizedFile('b', 'B.pdf') })
    await flushPromises()
    expect(expense.items.map((item) => item.id)).toEqual(['ocr-a', 'ocr-b', 'ocr-c'])
    expect(wrapper.find('.expense-table').exists()).toBe(true)
    expect(wrapper.findAll('.el-table__row')).toHaveLength(3)
    expect(wrapper.get('[data-testid="batch-lane-counts"]').get('[data-stage="upload"] strong').text()).toBe('3 份')
    expect(wrapper.get('[data-testid="batch-lane-counts"]').get('[data-stage="recognition"] strong').text()).toBe('3 份')
    expect(drafts.processingFiles).toBe(false)
    expect(calculate).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('cancels both in-flight lanes on reimbursement switch without starting queued files or publishing stale rows', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const uploadB = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
    const ocrA = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    vi.mocked(uploadReimbursementDraftFile)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: serverFile('a', 'A.pdf', 'ATTACHMENT_ONLY') })
      .mockReturnValueOnce(uploadB.promise)
    vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(ocrA.promise)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await selectFiles(wrapper, 'durable-expense-input', ['A.pdf', 'B.pdf', 'C.pdf'].map((name) => new File(['pdf'], name)))
    await flushPromises()
    drafts.currentDraft = draft(1, 'draft-2')
    drafts.files = []
    expect(vi.mocked(uploadReimbursementDraftFile).mock.calls[1]![3]!.signal!.aborted).toBe(true)
    expect(vi.mocked(recognizeReimbursementDraftFile).mock.calls[0]![3]!.signal!.aborted).toBe(true)
    uploadB.resolve({ draftId: 'draft-1', revision: 3, file: serverFile('b', 'B.pdf', 'ATTACHMENT_ONLY') })
    ocrA.resolve({ draftId: 'draft-1', revision: 3, file: recognizedFile('a', 'A.pdf') })
    await flushPromises()
    expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(2)
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(expense.items).toHaveLength(0)
    expect(drafts.files).toEqual([])
    expect(drafts.currentDraft!.id).toBe('draft-2')
    expect(drafts.processingFiles).toBe(false)
    wrapper.unmount()
  })

  it('does not start a batch when the file picker is cancelled', async () => {
    useReimbursementDraftStore().currentDraft = draft()
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await selectFiles(wrapper, 'durable-expense-input', [])
    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="batch-progress"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('normalizes legacy recognition errors without exposing OCR terminology (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const failed = recognizedFile('legacy-error', '待处理票据.pdf', '10.00')
    failed.ocrStatus = 'FAILED'
    failed.ocrResult = {
      ...failed.ocrResult,
      status: 'failed',
      error: { code: 'OCR_DISABLED', message: '本地 OCR 尚未配置，请手工填写' },
    }
    drafts.files = [failed]
    expense.upsertDraftOcrItem(failed)

    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('自动识别')
    expect(wrapper.text()).toContain('暂不可用，请手工填写')
    expect(wrapper.text()).not.toContain('本地 OCR')
    wrapper.unmount()
  })

  it.each([false, true])('keeps manual taxi and ride-hailing requirements distinct (mobile=%s)', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    expense.upsertManualItem({ category: 'local_transport', date: '2026-09-01', displayDate: '2026-09-01', description: '市内交通', amount: '20.00', receiptCount: 3 })
    useReimbursementDraftStore().currentDraft = draft()
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    for (const transportType of ['taxi', 'ride_hailing'] as const) {
      await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
      await flushPromises()
      const selector = wrapper.findAllComponents({ name: 'ElFormItem' }).find((item) => item.props('label') === '市内交通类型')!
        .findComponent({ name: 'ElSelect' })
      selector.vm.$emit('update:modelValue', transportType)
      await flushPromises()
      expect(wrapper.findAllComponents({ name: 'ElFormItem' }).some((item) => String(item.props('label')).includes('对应行程单'))).toBe(transportType === 'ride_hailing')
      await wrapper.findAllComponents({ name: 'ElButton' }).find((button) => button.text() === '保存')!.trigger('click')
      expect(expense.items[0]).toMatchObject({ transportType, requiresItinerary: transportType === 'ride_hailing', receiptCount: 3 })
    }
    wrapper.unmount()
  })

  it('allows durable upload, OCR retry, and deletion while the draft is review ready', async () => {
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
    ]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = { ...draft(8), status: 'REVIEW_READY' }
    const failed = recognizedFile('file-1', '待重试发票.pdf', '10.00')
    failed.ocrStatus = 'FAILED'
    failed.ocrResult = {
      ...failed.ocrResult!,
      status: 'failed',
      error: { code: 'OCR_FAILED', message: '识别失败，请重试' },
    }
    drafts.files = [failed]
    expense.upsertDraftOcrItem(failed)
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1',
      revision: 9,
      file: recognizedFile('file-1', '待重试发票.pdf', '20.00'),
    })
    vi.mocked(uploadReimbursementDraftFile).mockImplementation(
      async (draftId, revision, file, options) => ({
        draftId,
        revision: revision + 1,
        file: serverFile('file-2', file.name, options?.role ?? 'EXPENSE_SOURCE'),
      }),
    )
    vi.mocked(deleteReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1',
      revision: 11,
      deletedFileId: 'file-1',
    })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const wrapper = mount(ExpenseItemsCard, {
      global: { plugins: [pinia, ElementPlus] },
    })

    const retry = wrapper.findAll('button').find((button) =>
      button.text().trim() === '重试识别',
    )
    expect(retry?.attributes('disabled')).toBeUndefined()
    await retry!.trigger('click')
    await flushPromises()
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledWith(
      'draft-1',
      'file-1',
      expect.objectContaining({ expectedRevision: 8 }),
      expect.any(Object),
    )

    drafts.currentDraft!.status = 'REVIEW_READY'
    await selectFiles(wrapper, 'durable-attachment-input', [
      new File(['a'], '行程单.pdf', { type: 'application/pdf' }),
    ])
    await flushPromises()
    expect(uploadReimbursementDraftFile).toHaveBeenCalledWith(
      'draft-1',
      9,
      expect.objectContaining({ name: '行程单.pdf' }),
      expect.objectContaining({ role: 'ATTACHMENT_ONLY' }),
    )

    drafts.currentDraft!.status = 'REVIEW_READY'
    const sourceRow = wrapper.findAll('.el-table__row').find((row) =>
      row.text().includes('待重试发票.pdf'),
    )
    const remove = sourceRow!.findAll('button').find((button) =>
      button.text().trim() === '删除',
    )
    expect(remove?.attributes('disabled')).toBeUndefined()
    await remove!.trigger('click')
    await flushPromises()
    expect(deleteReimbursementDraftFile).toHaveBeenCalledWith(
      'draft-1',
      'file-1',
      10,
      expect.any(Object),
    )

    wrapper.unmount()
  })

  it.each([
    ['LOCKED', '当前报销已进入提交处理，不能再修改附件'],
    ['EXPIRED', '当前报销已过期，不能再修改附件'],
  ] as const)(
    'disables every durable file mutation when the draft is %s',
    async (status, reason) => {
      const expense = useExpenseStore()
      expense.categories = [
        { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
      ]
      const drafts = useReimbursementDraftStore()
      drafts.currentDraft = { ...draft(8), status }
      const failed = recognizedFile('file-1', '只读发票.pdf', '10.00')
      failed.ocrStatus = 'FAILED'
      drafts.files = [failed]
      expense.upsertDraftOcrItem(failed)
      const wrapper = mount(ExpenseItemsCard, {
        global: { plugins: [pinia, ElementPlus] },
      })

      const uploadButtons = wrapper.findAll('button').filter((button) =>
        ['上传报销材料'].includes(button.text().trim()),
      )
      expect(uploadButtons).toHaveLength(1)
      for (const button of uploadButtons) {
        expect(button.attributes('disabled')).toBeDefined()
        expect(button.attributes('title')).toBe(reason)
      }
      expect(wrapper.get('[data-testid="durable-expense-input"]').attributes('disabled')).toBeDefined()
      expect(wrapper.get('[data-testid="durable-attachment-input"]').attributes('disabled')).toBeDefined()

      await flushPromises()
      const sourceRow = wrapper.findAll('.el-table__row').find((row) =>
        row.text().includes('只读发票.pdf'),
      )!
      const mutationButtons = sourceRow.findAll('button').filter((button) => ['重试识别', '删除'].includes(button.text().trim()))
      expect(mutationButtons.map((button) => button.text().trim())).toEqual([
        '删除',
        '重试识别',
      ])
      for (const button of mutationButtons) {
        expect(button.attributes('disabled')).toBeDefined()
        expect(button.attributes('title')).toBe(reason)
      }

      await selectFiles(wrapper, 'durable-expense-input', [
        new File(['a'], '禁止上传.pdf', { type: 'application/pdf' }),
      ])
      await mutationButtons[0]!.trigger('click')
      await mutationButtons[1]!.trigger('click')
      await flushPromises()
      expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
      expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
      expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()

      wrapper.unmount()
    },
  )

  it('blocks every durable item and file mutation while the parent operation is read only', async () => {
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
    ]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const failed = recognizedFile('file-1', '操作中只读发票.pdf', '10.00')
    failed.ocrStatus = 'FAILED'
    failed.ocrResult = {
      ...failed.ocrResult!,
      status: 'failed',
      error: { code: 'OCR_FAILED', message: '识别失败，请重试' },
    }
    drafts.files = [failed]
    expense.upsertDraftOcrItem(failed)
    const wrapper = mount(ExpenseItemsCard, {
      props: { readonly: true },
      global: { plugins: [pinia, ElementPlus] },
    })

    const mutationLabels = new Set([
      '手动添加',
      '上传报销材料',
      '修改用途',
      '重新识别',
      '删除文件',
      '编辑',
      '删除',
    ])
    const mutationButtons = wrapper.findAll('button').filter((button) =>
      mutationLabels.has(button.text().trim()),
    )
    expect(mutationButtons.length).toBeGreaterThanOrEqual(5)
    for (const button of mutationButtons) {
      expect(button.attributes()).toHaveProperty('disabled')
    }
    expect(wrapper.get('[data-testid="durable-expense-input"]').attributes())
      .toHaveProperty('disabled')
    expect(wrapper.get('[data-testid="durable-attachment-input"]').attributes())
      .toHaveProperty('disabled')

    await selectFiles(wrapper, 'durable-expense-input', [
      new File(['a'], '禁止上传.pdf', { type: 'application/pdf' }),
    ])
    for (const button of mutationButtons) await button.trigger('click')
    await flushPromises()

    expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    expect(expense.items).toEqual([
      expect.objectContaining({ id: 'ocr-file-1', amount: '10.00' }),
    ])

    wrapper.unmount()
  })

  it('stops the previous upload before OCR or remaining files when another draft is opened', async () => {
    const pending = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
    ]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    vi.mocked(uploadReimbursementDraftFile).mockReturnValueOnce(pending.promise)
    const wrapper = mount(ExpenseItemsCard, {
      global: { plugins: [pinia, ElementPlus] },
    })

    const operation = selectFiles(wrapper, 'durable-expense-input', [
      new File(['a'], '前一笔一.pdf', { type: 'application/pdf' }),
      new File(['b'], '前一笔二.pdf', { type: 'application/pdf' }),
    ])
    await vi.waitFor(() => expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce())
    drafts.currentDraft = draft(1, 'draft-2')
    drafts.files = []
    pending.resolve({
      draftId: 'draft-1',
      revision: 2,
      file: serverFile('file-previous', '前一笔一.pdf', 'EXPENSE_SOURCE'),
    })
    await operation
    await flushPromises()

    expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
    expect(expense.items).toEqual([])
    expect(drafts.currentDraft?.id).toBe('draft-2')

    wrapper.unmount()
  })

  it('does not insert a previous OCR result or continue its batch after switching drafts', async () => {
    const pending = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
    ]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    vi.mocked(uploadReimbursementDraftFile).mockImplementation(
      async (draftId, revision, file, options) => ({
        draftId,
        revision: revision + 1,
        file: serverFile(`file-${revision}`, file.name, options?.role ?? 'EXPENSE_SOURCE'),
      }),
    )
    vi.mocked(recognizeReimbursementDraftFile)
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(async (draftId, fileId, input) => ({
        draftId,
        revision: input.expectedRevision + 1,
        file: recognizedFile(fileId, '不应上传.pdf'),
      }))
    const wrapper = mount(ExpenseItemsCard, {
      global: { plugins: [pinia, ElementPlus] },
    })

    const operation = selectFiles(wrapper, 'durable-expense-input', [
      new File(['a'], '前一笔一.pdf', { type: 'application/pdf' }),
      new File(['b'], '前一笔二.pdf', { type: 'application/pdf' }),
    ])
    await vi.waitFor(() => expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce())
    const current = draft(1, 'draft-2')
    current.input.items = [{
      category: 'rail_fare',
      date: '2026-09-02',
      displayDate: '2026-09-02',
      description: '新草稿已有明细',
      amount: '1.00',
      receiptCount: 1,
    }]
    drafts.currentDraft = current
    drafts.files = []
    expense.hydrateFromDraft(current, [])
    pending.resolve({
      draftId: 'draft-1',
      revision: 3,
      file: recognizedFile('file-1', '前一笔一.pdf'),
    })
    await operation
    await flushPromises()

    expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(2)
    expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(expense.items).toEqual([
      expect.objectContaining({ description: '新草稿已有明细', amount: '1.00' }),
    ])
    expect(expense.items.some((item) => item.id === 'ocr-file-1')).toBe(false)

    wrapper.unmount()
  })

  it.each(['reset', 'logout'] as const)(
    'silently stops an in-flight batch after %s clears the draft scope',
    async (ending) => {
      const pending = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
      const drafts = useReimbursementDraftStore()
      drafts.currentDraft = draft()
      vi.mocked(uploadReimbursementDraftFile).mockReturnValueOnce(pending.promise)
      const message = vi.spyOn(shortNotice, 'error')
      const wrapper = mount(ExpenseItemsCard, {
        global: { plugins: [pinia, ElementPlus] },
      })

      const operation = selectFiles(wrapper, 'durable-expense-input', [
        new File(['a'], '旧会话一.pdf', { type: 'application/pdf' }),
        new File(['b'], '旧会话二.pdf', { type: 'application/pdf' }),
      ])
      await vi.waitFor(() => expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce())
      if (ending === 'logout') await useAuthStore().logout()
      else drafts.reset()
      pending.resolve({
        draftId: 'draft-1',
        revision: 2,
        file: serverFile('file-old', '旧会话一.pdf', 'EXPENSE_SOURCE'),
      })
      await operation
      await flushPromises()

      expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
      expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
      expect(message).not.toHaveBeenCalled()

      wrapper.unmount()
    },
  )

  it('does not continue an in-flight batch after the component is unmounted', async () => {
    const pending = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    vi.mocked(uploadReimbursementDraftFile).mockReturnValueOnce(pending.promise)
    const wrapper = mount(ExpenseItemsCard, {
      global: { plugins: [pinia, ElementPlus] },
    })

    const operation = selectFiles(wrapper, 'durable-expense-input', [
      new File(['a'], '卸载前一.pdf', { type: 'application/pdf' }),
      new File(['b'], '卸载前二.pdf', { type: 'application/pdf' }),
    ])
    await vi.waitFor(() => expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce())
    wrapper.unmount()
    pending.resolve({
      draftId: 'draft-1',
      revision: 2,
      file: serverFile('file-old', '卸载前一.pdf', 'EXPENSE_SOURCE'),
    })
    await operation
    await flushPromises()

    expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
    expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
  })

  it('clears uploaded materials after one confirmation and preserves manual expenses and form data', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-1', '发票.pdf', '10.00')
    const itinerary = recognizedItinerary('file-2')
    const payment = serverFile('file-3', '付款凭证.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    drafts.files = [source, itinerary, payment]
    expense.upsertDraftOcrItem(source)
    expense.upsertManualItem({ category: 'rail_fare', description: '手工费用', date: '2026-09-01', displayDate: '2026-09-01', amount: '20.00', receiptCount: 1, itineraryFileIds: [itinerary.id], paymentProofFileIds: [payment.id] })
    const formBefore = JSON.stringify(drafts.currentDraft)
    const recalculate = vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    vi.mocked(clearReimbursementDraftFiles).mockResolvedValue({ draftId: 'draft-1', deletedFileIds: ['file-1', 'file-2', 'file-3'], revision: 9 })
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await wrapper.findAll('button').find((button) => button.text().trim() === '清空文件')!.trigger('click')
    await flushPromises()
    expect(ElMessageBox.confirm).toHaveBeenCalledOnce()
    expect(ElMessageBox.confirm).toHaveBeenCalledWith(expect.stringContaining('3 个已上传文件'), '清空已上传文件', expect.any(Object))
    expect(clearReimbursementDraftFiles).toHaveBeenCalledOnce()
    expect(clearReimbursementDraftFiles).toHaveBeenCalledWith('draft-1', 8, expect.any(Object))
    expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    expect(drafts.files).toEqual([])
    expect(expense.items).toHaveLength(1)
    expect(expense.items[0]).toMatchObject({ description: '手工费用', amount: '20.00', itineraryFileIds: [], paymentProofFileIds: [] })
    expect({ ...drafts.currentDraft, revision: 8 }).toEqual(JSON.parse(formBefore))
    expect(drafts.processingFiles).toBe(false)
    expect(recalculate).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each(['cancel', 'switch'] as const)('does not clear uploaded files when confirmation is cancelled or scope changes: %s', async (scenario) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = [recognizedFile('file-1', '发票.pdf', '10.00')]
    const pending = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    vi.spyOn(ElMessageBox, 'confirm').mockReturnValue(pending.promise)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await wrapper.findAll('button').find((button) => button.text().trim() === '清空文件')!.trigger('click')
    await flushPromises()
    if (scenario === 'switch') {
      drafts.currentDraft = draft(1, 'draft-2')
      pending.resolve({} as never)
    } else pending.reject('cancel')
    await flushPromises()
    expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    expect(drafts.files).toHaveLength(1)
    expect(drafts.processingFiles).toBe(false)
    wrapper.unmount()
  })

  it('stops clearing after a deletion failure and preserves the remaining files and expenses', async () => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const files = [1, 2, 3].map((index) => recognizedFile(`file-${index}`, `发票${index}.pdf`, '10.00'))
    drafts.files = files
    files.forEach((file) => expense.upsertDraftOcrItem(file))
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const errorMessage = vi.spyOn(shortNotice, 'error')
    const remove = vi.spyOn(drafts, 'clearFiles').mockImplementation(async () => {
      drafts.files = drafts.files.filter((file) => file.id !== 'file-1')
      throw new Error('连接中断')
    })
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await wrapper.findAll('button').find((button) => button.text().trim() === '清空文件')!.trigger('click')
    await flushPromises()
    expect(remove).toHaveBeenCalledOnce()
    expect(drafts.files.map((file) => file.id)).toEqual(['file-2', 'file-3'])
    expect(expense.items.map((item) => item.sourceFileId)).toEqual(['file-2', 'file-3'])
    expect(errorMessage).not.toHaveBeenCalled()
    expect(wrapper.get('.receipt-alert.actionable-alert').text()).toContain('连接中断')
    expect(drafts.processingFiles).toBe(false)
    wrapper.unmount()
  })

  it('stops sending clear requests after the current reimbursement changes during deletion', async () => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = [recognizedFile('file-1', '发票1.pdf', '10.00'), recognizedFile('file-2', '发票2.pdf', '20.00')]
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const pending = deferred<Awaited<ReturnType<typeof drafts.clearFiles>>>()
    const remove = vi.spyOn(drafts, 'clearFiles').mockReturnValue(pending.promise)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await wrapper.findAll('button').find((button) => button.text().trim() === '清空文件')!.trigger('click')
    await flushPromises()
    expect(drafts.processingFiles).toBe(true)
    drafts.currentDraft = draft(1, 'draft-2')
    const newFile = recognizedFile('new-file', '新的报销.pdf', '30.00')
    drafts.files = [newFile]
    pending.resolve({ draftId: 'draft-1', deletedFileIds: ['file-1', 'file-2'], revision: 2 })
    await flushPromises()
    expect(remove).toHaveBeenCalledOnce()
    expect(drafts.files).toEqual([newFile])
    expect(drafts.processingFiles).toBe(false)
    wrapper.unmount()
  })

  it('disables clearing for empty, busy or submitted reimbursements', async () => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    const button = wrapper.findAll('button').find((entry) => entry.text().trim() === '清空文件')!
    expect(button.attributes('disabled')).toBeDefined()
    drafts.files = [recognizedFile('file-1', '发票.pdf', '10.00')]
    await flushPromises()
    expect(button.attributes('disabled')).toBeUndefined()
    drafts.processingFiles = true
    await flushPromises()
    expect(button.attributes('disabled')).toBeDefined()
    drafts.processingFiles = false
    drafts.currentDraft.status = 'LOCKED'
    await flushPromises()
    expect(button.attributes('disabled')).toBeDefined()
    expect(wrapper.get('.action-help').text()).toContain('已进入提交处理')
    wrapper.unmount()
  })

  it.each([false, true])('keeps destructive actions scoped to confirmed server work, mobile=%s', async mobile => {
    const drafts = useReimbursementDraftStore()
    const expense = useExpenseStore()
    drafts.currentDraft = draft()
    const source = recognizedFile('running-source', '合成来源票据.pdf', '10.00')
    const proof = recognizedItinerary('running-proof')
    const other = serverFile('other', '其他附件.pdf', 'ATTACHMENT_ONLY')
    expense.upsertDraftOcrItem(source)
    drafts.files = [source, proof, other]
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const clear = wrapper.get('.clear-files-button')
      const sourceDelete = wrapper.get(mobile ? '.expense-item-card__actions' : '.expense-desktop-actions')
        .findAll('button').find(button => button.text() === '删除')!
      const materialDelete = (id: string) => wrapper.get(`[data-material-file-id="${id}"] .receipt-action--delete`)
      expect(clear.attributes('disabled')).toBeUndefined()

      drafts.files = [{ ...source, ocrStatus: 'RUNNING', ocrResult: null }, { ...proof, ocrStatus: 'RUNNING', ocrResult: null }, other]
      await flushPromises()
      expect(clear.attributes('disabled')).toBeDefined()
      expect(clear.attributes('title')).toContain('识别')
      expect(wrapper.get(`#${clear.attributes('aria-describedby')}`).text()).toBe('还有材料在识别，完成后可清空')
      expect(sourceDelete.attributes('disabled')).toBeDefined()
      expect(materialDelete(proof.id).attributes('disabled')).toBeDefined()
      expect(materialDelete(other.id).attributes('disabled')).toBeUndefined()
      await clear.trigger('click')
      await sourceDelete.trigger('click')
      await materialDelete(proof.id).trigger('click')
      expect(clearReimbursementDraftFiles).not.toHaveBeenCalled()
      expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()

      drafts.files = [source, proof, other]
      drafts.pendingUploads = [{ id: 'writing', name: '另一个在途文件.pdf', status: 'WRITING' }]
      await flushPromises()
      expect(clear.attributes('disabled')).toBeDefined()
      expect(clear.attributes('title')).toContain('上传')
      expect(wrapper.get(`#${clear.attributes('aria-describedby')}`).text()).toBe('还有材料在上传，完成后可清空')
      expect(sourceDelete.attributes('disabled')).toBeUndefined()
      expect(materialDelete(proof.id).attributes('disabled')).toBeUndefined()
      drafts.pendingUploads = []
      await flushPromises()
      expect(clear.attributes('disabled')).toBeUndefined()
      expect(clear.attributes('aria-describedby')).toBeUndefined()
      expect(wrapper.find('.action-help').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it('does not insert a header help row while linked deletion awaits confirmation', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = recognizedFile('file-1', '发票.pdf', '10.00')
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    const pending = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    vi.spyOn(ElMessageBox, 'confirm').mockReturnValue(pending.promise)
    const wrapper = mount(ExpenseItemsCard, {
      global: { plugins: [pinia, ElementPlus] },
    })
    try {
      expect(wrapper.find('.action-help').exists()).toBe(false)
      await wrapper.findAll('button').find((button) => button.text().trim() === '删除')!.trigger('click')
      await flushPromises()
      expect(ElMessageBox.confirm).toHaveBeenCalledOnce()
      const upload = wrapper.findAll('button').find((button) => button.text().trim() === '上传报销材料')!
      expect(upload.attributes('disabled')).toBeDefined()
      expect(upload.attributes('title')).toBe('请等待当前文件操作完成')
      expect(wrapper.find('.action-help').exists()).toBe(false)
      expect(wrapper.get('.receipt-operation-status').text()).toBe('请等待当前文件操作完成')
      expect(wrapper.get('.receipt-operation-status').classes()).toContain('visually-hidden')
    } finally {
      pending.reject('cancel')
      await flushPromises()
      expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
      wrapper.unmount()
    }
  })

  it('retries persistent OCR without duplication and confirms linked deletion', async () => {
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
    ]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const failed = recognizedFile('file-1', '待重试发票.pdf', '10.00')
    failed.ocrStatus = 'FAILED'
    failed.ocrResult = {
      ...failed.ocrResult!,
      status: 'failed',
      error: { code: 'OCR_FAILED', message: '识别失败，请重试' },
    }
    drafts.files = [failed]
    expense.upsertDraftOcrItem(failed)
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1',
      revision: 9,
      file: recognizedFile('file-1', '待重试发票.pdf', '20.00'),
    })
    vi.mocked(deleteReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1',
      revision: 10,
      deletedFileId: 'file-1',
    })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const wrapper = mount(ExpenseItemsCard, {
      global: { plugins: [pinia, ElementPlus] },
    })

    const retry = wrapper.findAll('button').find((button) =>
      button.text().trim() === '重试识别',
    )
    expect(retry).toBeDefined()
    await retry!.trigger('click')
    await flushPromises()

    expect(expense.items).toEqual([
      expect.objectContaining({ id: 'ocr-file-1', amount: '20.00' }),
    ])
    const remove = wrapper.findAll('button').find((button) =>
      ['删除', '删除文件'].includes(button.text().trim()),
    )
    expect(remove).toBeDefined()
    await remove!.trigger('click')
    await flushPromises()

    expect(ElMessageBox.confirm).toHaveBeenCalledWith(
      expect.stringContaining('费用明细'),
      expect.any(String),
      expect.any(Object),
    )
    expect(deleteReimbursementDraftFile).toHaveBeenCalledWith(
      'draft-1',
      'file-1',
      9,
      expect.any(Object),
    )
    expect(expense.items).toEqual([])
    expect(expense.dismissedOcrFileIds).toEqual([])
    expect(drafts.files).toEqual([])

    wrapper.unmount()
  })

  it.each([
    { presentation: 'desktop', mobile: false },
    { presentation: 'mobile', mobile: true },
  ])('shows persistent file-specific feedback during OCR retry on $presentation', async ({ mobile }) => {
    const pending = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
    ]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const failed = recognizedFile('file-1', '待重试发票.pdf', '10.00')
    failed.ocrStatus = 'FAILED'
    failed.ocrResult = {
      ...failed.ocrResult!,
      status: 'failed',
      error: { code: 'OCR_FAILED', message: '识别失败，请重试' },
    }
    drafts.files = [failed]
    expense.upsertDraftOcrItem(failed)
    vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(pending.promise)
    const success = vi.spyOn(shortNotice, 'success')
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      attachTo: document.body,
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const itemList = wrapper.get(mobile ? '.expense-mobile-list' : '.expense-table')
    const actions = itemList.get(mobile ? '.mobile-actions' : '.expense-desktop-actions')
    const buttons = actions.findAll('button')
    expect(buttons.map(button => button.text())).toEqual(['编辑', '删除', '重试识别'])
    expect(buttons.every(button => button.attributes('disabled') === undefined)).toBe(true)
    const edit = actions.get('[data-testid="edit-expense-item"]')
    const remove = actions.get('button.el-button--danger')
    const retry = actions.get<HTMLButtonElement>('button.recognition-retry-button')
    retry.element.focus()
    await retry.trigger('click')
    await vi.waitFor(() => expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce())

    expect(wrapper.find('[data-testid="material-operation-status"]').exists()).toBe(false)
    expect(itemList.text()).toContain('重新识别中')
    const recognitionStatus = itemList.get('.recognition-status-tag')
    expect(recognitionStatus.text()).toBe('重新识别中')
    expect(recognitionStatus.find('.el-tag--primary').exists()).toBe(true)
    expect(wrapper.get('.receipt-operation-status').text()).toBe('正在重新识别“待重试发票.pdf”')
    expect(retry.classes()).toContain('is-loading')
    expect(retry.attributes('aria-busy')).toBe('true')
    expect(retry.attributes('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(retry.element)
    expect(retry.attributes('title')).toBe('正在重新识别“待重试发票.pdf”')
    expect(remove.attributes('disabled')).toBeDefined()
    expect(remove.attributes('title')).toBe(retry.attributes('title'))
    expect(edit.attributes('disabled')).toBeUndefined()
    const upload = wrapper.findAll('button').find((button) =>
      button.text().trim() === '上传报销材料',
    )!
    expect(upload.attributes('disabled')).toBeDefined()
    expect(upload.classes()).not.toContain('is-loading')

    pending.resolve({
      draftId: 'draft-1',
      revision: 9,
      file: recognizedFile('file-1', '待重试发票.pdf', '20.00'),
    })
    await flushPromises()

    expect(wrapper.find('[data-testid="material-operation-status"]').exists()).toBe(false)
    expect(success).toHaveBeenCalledWith('已用新的自动识别结果更新明细')
    expect(itemList.find('.recognition-status-tag').exists()).toBe(false)
    expect(document.activeElement).toBe(edit.element)
    wrapper.unmount()
  })

  it.each([false, true])('shows a failed recognition readback once with the draft recovery action (mobile=%s)', async mobile => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const itinerary = serverFile('retry-itinerary', '待关联行程单.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary' })
    const second = serverFile('retry-itinerary-2', '另一份待关联行程单.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary' })
    drafts.files = [itinerary, second]
    const failure = new ReportedApiError('OCR_UNAVAILABLE', '材料识别服务不可用', 'synthetic-retry')
    vi.spyOn(drafts, 'recognizeFile').mockImplementation(async () => {
      drafts.mutationError = '材料识别服务不可用（请求编号 synthetic-retry）；最新状态同步失败，请手动重新加载'
      throw failure
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, attachTo: document.body, global: { plugins: [pinia, ElementPlus] } })
    try {
      const row = wrapper.get('[data-material-file-id="retry-itinerary"]')
      const retry = row.get<HTMLButtonElement>('.recognition-retry-button')
      retry.element.focus()
      await retry.trigger('click')
      await flushPromises()
      const recover = row.get('[data-testid="reconcile-material-state"]')
      expect(recover.text()).toContain('核对最新报销内容')
      expect(document.activeElement).toBe(recover.element)
      expect(wrapper.findAll('[data-testid="reconcile-material-state"]')).toHaveLength(1)
      expect(wrapper.text().match(/synthetic-retry/gu)).toHaveLength(1)
      expect(wrapper.find('.receipt-error').exists()).toBe(false)
      const secondRow = wrapper.get('[data-material-file-id="retry-itinerary-2"]')
      const secondRetry = secondRow.get<HTMLButtonElement>('.recognition-retry-button')
      secondRetry.element.focus()
      await secondRetry.trigger('click')
      await flushPromises()
      const secondRecover = secondRow.get('[data-testid="reconcile-material-state"]')
      expect(row.find('[data-testid="reconcile-material-state"]').exists()).toBe(false)
      expect(document.activeElement).toBe(secondRecover.element)
      expect(wrapper.text().match(/synthetic-retry/gu)).toHaveLength(1)
      await secondRecover.trigger('click')
      expect(wrapper.emitted('refresh-draft')).toHaveLength(1)

      vi.spyOn(drafts, 'removeFile').mockImplementationOnce(async () => {
        const message = drafts.mutationError
        drafts.mutationError = ''
        drafts.mutationError = message
        throw failure
      })
      await row.findAll('button').find(button => button.text() === '删除')!.trigger('click')
      await flushPromises()
      expect(secondRow.find('[data-testid="reconcile-material-state"]').exists()).toBe(false)
      expect(row.find('[data-testid="reconcile-material-state"]').exists()).toBe(true)
      expect(wrapper.text().match(/synthetic-retry/gu)).toHaveLength(1)
      drafts.mutationError = ''
      await flushPromises()
      expect(wrapper.find('.receipt-error, .material-state-recovery').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('keeps linked recognition recovery with the expense that requested it, mobile=%s', async mobile => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const file = serverFile('shared-itinerary', '合成共用行程单.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary' })
    drafts.files = [file]
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    for (const amount of ['10.00', '12.00']) {
      expense.upsertManualItem({
        category: 'local_transport', date: '2026-09-01', displayDate: '2026-09-01',
        description: `合成交通费 ${amount}`, amount, receiptCount: 1,
        transportType: 'ride_hailing', itineraryFileIds: [file.id],
      })
    }
    const failure = new ReportedApiError('OCR_UNAVAILABLE', '材料识别服务不可用', 'linked-readback')
    vi.spyOn(drafts, 'recognizeFile').mockImplementationOnce(async () => {
      drafts.mutationError = '材料识别服务不可用（请求编号 linked-readback）；最新状态同步失败，请手动重新加载'
      throw failure
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, attachTo: document.body, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const rows = wrapper.findAll(mobile ? '.expense-mobile-card' : '.el-table__row')
        .filter(row => row.find('.expense-material-file').exists())
      expect(rows).toHaveLength(2)
      const fileRow = rows[1]!.get('.expense-material-file')
      const retry = fileRow.get<HTMLButtonElement>('.material-recognition-retry')
      retry.element.focus()
      await retry.trigger('click')
      await flushPromises()
      const recover = fileRow.get('[data-testid="reconcile-material-state"]')
      expect(fileRow.text()).toContain('linked-readback')
      expect(rows[0]!.find('.material-state-recovery').exists()).toBe(false)
      expect(wrapper.find('.receipt-alert.material-state-recovery').exists()).toBe(false)
      expect(document.activeElement).toBe(recover.element)
      await recover.trigger('click')
      expect(wrapper.emitted('refresh-draft')).toHaveLength(1)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('associates an invalid expense amount with the focused field (mobile=%s)', async mobile => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    expense.upsertManualItem({
      category: 'local_transport', date: '2026-09-01', displayDate: '2026-09-01',
      description: '合成交通费', amount: '12.34', receiptCount: 1,
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, attachTo: document.body, global: { plugins: [pinia, ElementPlus] } })
    try {
      await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
      await flushPromises()
      const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find(item => item.props('title') === '编辑费用明细')!
      const amount = dialog.get<HTMLInputElement>('input[placeholder="0.00"]')
      await amount.setValue('12.345')
      await dialog.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()

      expect(document.activeElement).toBe(amount.element)
      expect(amount.attributes('aria-invalid')).toBe('true')
      expect(dialog.get(`[id="${amount.attributes('aria-describedby')}"]`).text()).toContain('最多两位小数')
      expect(expense.items[0]?.amount).toBe('12.34')
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true].flatMap(mobile => [false, true].map(inBatch => ({ mobile, inBatch }))))(
    'keeps the pending itinerary retry and tag in place (mobile=$mobile, in batch=$inBatch)', async ({ mobile, inBatch }) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const file = recognizedItinerary()
    const result = file.ocrResult as ItineraryOcrResult
    result.complete = false
    result.warnings = ['ITINERARY_ROWS_INCOMPLETE']
    const response = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    if (inBatch) {
      vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({
        draftId: 'draft-1', revision: 2, file: { ...file, ocrStatus: 'NOT_REQUESTED', ocrResult: null },
      })
      vi.mocked(recognizeReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file })
    } else drafts.files = [file]
    vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(response.promise)
    const wrapper = mount(ExpenseItemsCard, { attachTo: document.body, props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      if (inBatch) {
        await selectFiles(wrapper, 'durable-expense-input', [new File(['pdf'], file.name, { type: 'application/pdf' })])
        await flushPromises()
        const batch = wrapper.get('[data-testid="batch-progress"]')
        expect(batch.text()).toContain('1 份待处理')
        expect(batch.get('[data-testid="batch-file"]').text()).toContain('待核对')
        expect(batch.get('[data-stage="recognition"] strong').text()).toBe('0 份')
      }
      const card = wrapper.get('.receipt-row--association')
      expect(card.get('.receipt-tags').text()).toBe('行程单待关联')
      const retry = card.get<HTMLButtonElement>('.recognition-retry-button')
      retry.element.focus()
      await retry.trigger('click')
      expect(retry.attributes('aria-busy')).toBe('true')
      expect(card.get('.receipt-tags').text()).toBe('行程单待关联')
      expect(card.text()).toContain('识别不完整或存在疑问')
      expect(wrapper.get('.receipt-operation-status').text()).toContain('正在重新识别')
      response.resolve({
        draftId: 'draft-1', revision: 2, file: { ...file, ocrStatus: 'RUNNING', ocrResult: null },
      })
      await flushPromises()
      expect(wrapper.get('.receipt-row--association').element).toBe(card.element)
      expect(card.get('.receipt-tags').text()).toBe('行程单待关联')
      expect(card.text()).toContain('识别不完整或存在疑问')
      expect(retry.attributes('aria-busy')).toBe('true')
      expect(document.activeElement).toBe(retry.element)

      vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({
        draftId: 'draft-1', revision: 2, items: [{
          ...file, ocrStatus: 'FAILED', ocrResult: { ...result, status: 'failed',
            error: { code: 'OCR_FAILED', message: '合成行程单再次识别失败' } },
        }],
      })
      await drafts.refreshCurrentFiles()
      await flushPromises()
      expect(document.activeElement).toBe(retry.element)
      expect(card.text()).toContain('合成行程单再次识别失败')
      expect(wrapper.find('[data-testid="batch-progress"] [data-batch-retry]').exists()).toBe(false)
      if (inBatch) {
        vi.mocked(recognizeReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, file: recognizedItinerary(file.id) })
        await retry.trigger('click')
        await flushPromises()
        const batch = wrapper.get('[data-testid="batch-progress"]')
        expect(batch.get('[data-testid="batch-file"] .el-tag').text()).toBe('已完成')
        expect(batch.find('[data-batch-review]').exists()).toBe(false)
        expect(batch.get('[data-stage="recognition"] strong').text()).toBe('1 份')
      }
    } finally {
      response.resolve({ draftId: 'draft-1', revision: 2, file })
      await flushPromises()
      wrapper.unmount()
    }
  })

  it.each([false, true])('keeps the pending itinerary error above the sticky navigation (mobile=%s)', async mobile => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const file = serverFile('retry-itinerary', '待关联行程单.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary' })
    drafts.files = [file]
    vi.spyOn(drafts, 'recognizeFile').mockRejectedValueOnce(new Error('行程单读取失败'))
    const shell = document.createElement('div')
    shell.classList.toggle('page-shell--mobile', mobile)
    const nav = document.createElement('nav')
    nav.className = 'mobile-step-nav'
    shell.appendChild(nav)
    document.body.appendChild(shell)
    const measure = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === nav) return new DOMRect(0, 0, 320, 73)
      if (this.matches('.receipt-error')) return new DOMRect(12, 82, 296, 58)
      if (this.matches('.recognition-retry-button, [data-testid="edit-reimbursement-material"]')) {
        const row = this.closest('.receipt-row--association')
        if (row) return new DOMRect(120, row.querySelector('.receipt-error') ? 206 : 141, 60, 34)
      }
      return measure.call(this)
    })
    const scroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {})
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, attachTo: shell, global: { plugins: [pinia, ElementPlus] } })
    try {
      const row = wrapper.get('.receipt-row--association')
      const retry = row.get<HTMLButtonElement>('.recognition-retry-button')
      retry.element.focus()
      await retry.trigger('click')
      await flushPromises()

      expect(row.get('.receipt-error').text()).toContain('行程单读取失败')
      expect(document.activeElement).toBe(retry.element)
      expect(scroll).toHaveBeenCalledExactlyOnceWith(0, mobile ? 9 : 65)
    } finally {
      wrapper.unmount()
      shell.remove()
    }
  })

  it.each([false, true])('focuses the linked itinerary after pending OCR finds a match (mobile=%s)', async mobile => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const invoice = taxiInvoice()
    const complete = recognizedItinerary()
    const incomplete = { ...complete, ocrResult: { ...complete.ocrResult as ItineraryOcrResult, complete: false } }
    drafts.files = [invoice, incomplete]
    expense.upsertDraftOcrItem(invoice)
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: complete })
    const presentation = mobile ? '.expense-mobile-list' : '.expense-table'
    const measure = HTMLElement.prototype.getClientRects
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (this: HTMLElement) {
      if (this.matches('[data-itinerary-edit-id]') && this.closest(presentation)) {
        const rect = new DOMRect(0, 40, 60, 34)
        return Object.assign([rect], { item: (index: number) => index === 0 ? rect : null })
      }
      return measure.call(this)
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, attachTo: document.body, global: { plugins: [pinia, ElementPlus] } })
    try {
      const retry = wrapper.get<HTMLButtonElement>('.receipt-row--association .recognition-retry-button')
      retry.element.focus()
      await retry.trigger('click')
      await flushPromises()

      expect(expense.items[0]?.itineraryFileIds).toEqual([complete.id])
      expect(retry.element.isConnected).toBe(false)
      expect(document.activeElement).toBe(wrapper.get(`${presentation} [data-itinerary-edit-id="${complete.id}"]`).element)
    } finally {
      wrapper.unmount()
    }
  })

  it.each([
    { presentation: 'desktop', mobile: false },
    { presentation: 'mobile', mobile: true },
  ])('does not add transient header help while expense categories load on $presentation', async ({ mobile }) => {
    const expense = useExpenseStore()
    expense.categoriesLoading = true
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    expect(wrapper.find('.action-help').exists()).toBe(false)
    expect(wrapper.findAll('button').find((button) => button.text().trim() === '手动添加')?.classes())
      .toContain('is-loading')
    wrapper.unmount()
  })

  it.each([
    { presentation: 'desktop', mobile: false },
    { presentation: 'mobile', mobile: true },
  ])('shows a category load failure once with its recovery action on $presentation', ({ mobile }) => {
    const expense = useExpenseStore()
    expense.categoryLoadError = '费用类别加载失败，请重试后再添加费用明细'
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus] },
    })

    expect(wrapper.find('.action-help').exists()).toBe(false)
    expect(wrapper.findAll('.category-load-error')).toHaveLength(1)
    expect(wrapper.get('.category-load-error').text()).toContain('重新加载费用类别')
    wrapper.unmount()
  })

  it.each([
    { presentation: 'desktop', mobile: false },
    { presentation: 'mobile', mobile: true },
  ])('does not add a shifting header message for transient readonly state on $presentation', async ({ mobile }) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile, readonly: true },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    expect(wrapper.find('.action-help').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([
    { presentation: 'desktop', mobile: false },
    { presentation: 'mobile', mobile: true },
  ])('omits redundant editing guidance in the travel expense header on $presentation', ({ mobile }) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus] },
    })

    expect(wrapper.find('.section-note').exists()).toBe(false)
    wrapper.unmount()
  })

  it('previews server-held invoices in the desktop page and shows linked itinerary only with the expense row', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-1', '发票.pdf', '10.00')
    const itinerary = serverFile('file-2', '行程单.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary' })
    drafts.files = [source, itinerary]
    expense.upsertDraftOcrItem(source)
    expense.items[0]!.itineraryFileIds = ['file-2']
    expense.items[0]!.requiresItinerary = true
    const directPdf = new Blob(['pdf'], { type: 'application/pdf' })
    const directPdfRequest = deferred<Blob>()
    vi.mocked(getReimbursementFileContent).mockReturnValue(directPdfRequest.promise)
    const firstPage = new Blob(['page-1'], { type: 'image/png' })
    const secondPage = new Blob(['page-2'], { type: 'image/png' })
    vi.mocked(getReimbursementPdfPreviewPage)
      .mockResolvedValueOnce({ blob: firstPage, pageNumber: 1, pageCount: 2 })
      .mockResolvedValueOnce({ blob: secondPage, pageNumber: 2, pageCount: 2 })
    const createUrl = vi.fn()
      .mockReturnValueOnce('blob:server-preview-page-1')
      .mockReturnValueOnce('blob:server-preview-page-2')
    const revokeUrl = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createUrl
      static revokeObjectURL = revokeUrl
    })
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus], stubs: { ClientPdfPreview: true } } })
    await flushPromises()

    expect(wrapper.findAll('.receipt-row')).toHaveLength(0)
    const desktopRow = wrapper.find('.el-table__row')
    expect(desktopRow.text()).toContain('发票.pdf')
    expect(desktopRow.text()).toContain('行程单.pdf')
    expect(desktopRow.text()).not.toContain('缺少行程单')
    expect(desktopRow.findAll('button').filter((button) => button.text().trim() === '删除')).toHaveLength(1)
    await wrapper.get('[aria-label="预览票据 发票.pdf"]').trigger('click')
    expect(wrapper.text()).toContain('票据预览：发票.pdf')
    expect(wrapper.findComponent({ name: 'ClientPdfPreview' }).exists()).toBe(false)
    expect(getReimbursementFileContent).toHaveBeenCalledWith(
      'draft-1',
      'file-1',
      { signal: expect.any(AbortSignal) },
    )
    directPdfRequest.resolve(directPdf)
    await flushPromises()
    expect(createUrl).not.toHaveBeenCalled()
    expect(wrapper.getComponent({ name: 'ClientPdfPreview' }).props('source')).toBe(directPdf)
    expect(wrapper.text()).toContain('用图片预览')
    expect(getReimbursementPdfPreviewPage).not.toHaveBeenCalled()

    await wrapper.get('[data-testid="use-compatible-pdf-preview"]').trigger('click')
    await flushPromises()
    expect(getReimbursementPdfPreviewPage).toHaveBeenCalledWith(
      'draft-1',
      'file-1',
      1,
      { signal: expect.any(AbortSignal) },
    )
    expect(createUrl).toHaveBeenCalledWith(firstPage)
    expect(wrapper.get('[data-testid="receipt-preview-page"]').attributes('src')).toBe('blob:server-preview-page-1')
    expect(wrapper.get('[data-testid="pdf-preview-page-status"]').text()).toContain('第 1 / 2 页')
    expect(wrapper.find('iframe').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('在新标签页打开 PDF')
    const toolbar = wrapper.get('.material-preview-toolbar')
    await toolbar.get('[aria-label="放大票据"]').trigger('click')
    expect(toolbar.text()).toContain('125%')
    expect(getReimbursementPdfPreviewPage).toHaveBeenCalledOnce()
    const resetZoom = toolbar.findAll('button').find(button => button.text() === '恢复 100%')!
    await resetZoom.trigger('click')
    expect(toolbar.text()).toContain('100%')
    expect(resetZoom.attributes()).toHaveProperty('disabled')
    await wrapper.get('[aria-label="下一页"]').trigger('click')
    await flushPromises()
    expect(getReimbursementPdfPreviewPage).toHaveBeenLastCalledWith(
      'draft-1',
      'file-1',
      2,
      { signal: expect.any(AbortSignal) },
    )
    expect(wrapper.get('[data-testid="receipt-preview-page"]').attributes('src')).toBe('blob:server-preview-page-2')
    expect(wrapper.get('[data-testid="pdf-preview-page-status"]').text()).toContain('第 2 / 2 页')
    expect(revokeUrl).toHaveBeenCalledWith('blob:server-preview-page-1')
    wrapper.unmount()
    expect(revokeUrl).toHaveBeenCalledWith('blob:server-preview-page-2')
  })

  it('renders mobile PDFs with the in-page client renderer without opening a PDF iframe', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-1', '发票.pdf', '10.00')
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    const directPdf = new Blob(['pdf'], { type: 'application/pdf' })
    vi.mocked(getReimbursementFileContent).mockResolvedValue(directPdf)
    const createUrl = vi.fn()
    const revokeUrl = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createUrl
      static revokeObjectURL = revokeUrl
    })
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile: true },
      global: {
        plugins: [pinia, ElementPlus],
        stubs: {
          ClientPdfPreview: {
            props: ['source'],
            template: '<div data-testid="client-pdf-preview" />',
          },
        },
      },
    })
    await flushPromises()

    const preview = wrapper.findAll('.expense-mobile-card button').find((button) =>
      button.text() === '发票.pdf',
    )!
    await preview.trigger('click')
    expect(wrapper.text()).toContain('票据预览：发票.pdf')
    expect(getReimbursementFileContent).toHaveBeenCalledWith(
      'draft-1',
      'file-1',
      { signal: expect.any(AbortSignal) },
    )
    await flushPromises()
    expect(wrapper.find('[data-testid="client-pdf-preview"]').exists()).toBe(true)
    expect(wrapper.find('iframe').exists()).toBe(false)
    expect(getReimbursementPdfPreviewPage).not.toHaveBeenCalled()
    expect(createUrl).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('用图片预览')
    expect(wrapper.text()).not.toContain('在新标签页打开 PDF')
    wrapper.unmount()
    expect(revokeUrl).not.toHaveBeenCalled()
  })

  it.each([false, true])('falls back to the compatible page preview if client rendering fails, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-1', '发票.pdf', '10.00')
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    vi.mocked(getReimbursementFileContent).mockResolvedValue(
      new Blob(['pdf'], { type: 'application/pdf' }),
    )
    const compatiblePage = new Blob(['page'], { type: 'image/png' })
    vi.mocked(getReimbursementPdfPreviewPage).mockResolvedValue({
      blob: compatiblePage,
      pageNumber: 1,
      pageCount: 1,
    })
    const createUrl = vi.fn().mockReturnValue('blob:compatible-mobile-page')
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createUrl
      static revokeObjectURL = vi.fn()
    })
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: {
        plugins: [pinia, ElementPlus],
        stubs: {
          ClientPdfPreview: {
            emits: ['failed'],
            template: '<button data-testid="client-pdf-preview" @click="$emit(\'failed\', \'unsupported\')" />',
          },
        },
      },
    })
    await flushPromises()

    const row = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
    await row.get('[aria-label="预览票据 发票.pdf"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-testid="client-pdf-preview"]').trigger('click')
    await flushPromises()

    expect(getReimbursementPdfPreviewPage).toHaveBeenCalledWith(
      'draft-1',
      'file-1',
      1,
      { signal: expect.any(AbortSignal) },
    )
    expect(wrapper.get('[data-testid="receipt-preview-page"]').attributes('src')).toBe(
      'blob:compatible-mobile-page',
    )
    expect(wrapper.find('iframe').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).map(kind => ({ mobile, kind })) ))(
    'keeps proof display and editable references aligned after file changes, kind=$kind, mobile=$mobile', async ({ mobile, kind }) => {
      const drafts = useReimbursementDraftStore()
      drafts.reimbursementKind = kind
      drafts.currentDraft = { ...draft(), kind }
      drafts.files = [
        serverFile('payment-2', '合成付款二.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' }),
        serverFile('payment-1', '合成付款一.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' }),
        serverFile('hotel', '合成住宿.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'hotel_bill' }),
        serverFile('waybill', '合成运单.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'waybill' }),
        serverFile('photo', '合成手工照片.jpg', 'ATTACHMENT_ONLY'),
      ]
      const expense = useExpenseStore()
      expense.items = [{ id: 'synthetic-lodging', category: 'lodging', source: 'manual',
        date: '2026-09-01', displayDate: '2026-09-01', description: '合成住宿', amount: '600.00', receiptCount: 1,
        paymentProofFileIds: ['payment-1', 'payment-2'], hotelBillFileIds: ['hotel'],
        waybillFileIds: ['waybill'], receiptAttachmentFileIds: ['photo'] },
      { id: 'synthetic-shared', category: 'other', source: 'manual', date: '2026-09-01', displayDate: '2026-09-01',
        description: '合成共享费用', amount: '20.00', receiptCount: 1, paymentProofFileIds: ['payment-2'] }]
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      try {
        await flushPromises()
        const materials = () => wrapper.get('[data-expense-material-id="synthetic-lodging"]')
        expect(materials().findAll('[data-testid="payment-proof-attached"]').map(file => file.text()))
          .toEqual([expect.stringContaining('合成付款二.pdf'), expect.stringContaining('合成付款一.pdf')])
        expect(materials().find('[data-testid="hotel-bill-needed"]').exists()).toBe(false)
        drafts.files = drafts.files.map(file => file.id === 'payment-1' ? { ...file, status: 'PURGED' }
          : file.id === 'hotel' ? { ...file, attachmentKind: 'other' }
            : file.id === 'waybill' ? { ...file, status: 'DELETING' } : file)
        await flushPromises()
        expect(expense.items[0]).toMatchObject({ amount: '600.00', receiptCount: 1,
          paymentProofFileIds: ['payment-2'], hotelBillFileIds: [], waybillFileIds: [], receiptAttachmentFileIds: ['photo'] })
        expect(expense.items[1]!.paymentProofFileIds).toEqual(['payment-2'])
        expect(materials().get('[data-testid="payment-proof-attached"]').text()).toContain('合成付款二.pdf')
        expect(materials().get('[data-testid="hotel-bill-needed"]').text()).toContain('待补住宿明细')
        expect(materials().text()).toContain('合成手工照片.jpg')
        expect(materials().text()).not.toContain('合成付款一.pdf')
        expect(materials().text()).not.toContain('合成运单.pdf')
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).flatMap(kind =>
    (['ACTIVE', 'PURGED'] as const).map(status => ({ mobile, status, kind })))))(
    'shows submitted source and proof names without original preview actions, kind=$kind, mobile=$mobile, files=$status', async ({ mobile, status, kind }) => {
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = kind
    drafts.currentDraft = { ...draft(8), kind, status: 'LOCKED' }
    const source = recognizedFile('file-1', '已提交发票.pdf', '10.00')
    const hotelSource = recognizedFile('file-2', '已提交住宿发票.pdf', '600.00')
    source.ocrResult.categoryId = 'local_transport'
    hotelSource.ocrResult.categoryId = 'lodging'
    const proofs = [
      serverFile('itinerary', '已提交行程单.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary' }),
      serverFile('hotel', '已提交住宿明细.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'hotel_bill' }),
      serverFile('payment', '已提交付款凭证.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' }),
      serverFile('manual', '已提交手工票据.jpg', 'ATTACHMENT_ONLY'),
      serverFile('extra', '已提交的附加材料.pdf', 'ATTACHMENT_ONLY'),
    ]
    drafts.files = [source, hotelSource, ...proofs].map((file) => ({ ...file, status }))
    const expense = useExpenseStore()
    expense.upsertDraftOcrItem(source)
    expense.upsertDraftOcrItem(hotelSource)
    expense.items[0]!.transportType = 'ride_hailing'
    expense.items[0]!.itineraryFileIds = ['itinerary']
    expense.items[1]!.hotelBillFileIds = ['hotel']
    expense.items[1]!.paymentProofFileIds = ['payment']
    expense.items.push({ id: 'manual-expense', source: 'manual', category: 'office', date: '2026-09-01',
      displayDate: '2026-09-01', amount: '20.00', receiptCount: 1, description: '资料打印',
      receiptAttachmentFileIds: ['manual'] })
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile, readonly: true, submitted: true },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('已提交发票.pdf')
    const materials = wrapper.get('[data-testid="material-workbench"]')
    expect(materials.text()).toContain('随报销提交的材料')
    expect(materials.text()).not.toContain('待处理材料')
    expect(wrapper.text()).toContain('已提交的附加材料.pdf')
    const extra = wrapper.get('[data-material-file-id="extra"]')
    expect(extra.get('.receipt-tags').text()).toContain('其他材料')
    expect(extra.get('.receipt-name-line strong').text()).toBe('已提交的附加材料.pdf')
    expect(extra.attributes('aria-label')).toContain('已提交的附加材料.pdf')
    expect(extra.find('button').exists()).toBe(false)
    expect(wrapper.text()).toContain('10.00')
    expect(wrapper.get(mobile ? '.expense-mobile-card .expense-date' : '.expense-table .expense-date').text())
      .toBe(source.ocrResult?.date)
    expect(wrapper.text()).not.toContain('手动添加')
    expect(wrapper.text()).not.toContain('上传报销材料')
    expect(wrapper.findAll('button').some((button) => ['编辑', '删除'].includes(button.text()))).toBe(false)
    for (const file of drafts.files) expect(wrapper.text()).toContain(file.name)
    expect(wrapper.find('.receipt-file-preview-link, .material-preview').exists()).toBe(false)
    for (const file of drafts.files) file.status = status === 'ACTIVE' ? 'PURGED' : 'ACTIVE'
    await flushPromises()
    for (const file of drafts.files) expect(wrapper.text()).toContain(file.name)
    expect(wrapper.find('.receipt-file-preview-link, .material-preview').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('请预览原件核对')
    expect(getReimbursementFileContent).not.toHaveBeenCalled()
    expect(getReimbursementPdfPreviewPage).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('cancels an in-flight original preview when the receipt becomes submitted, mobile=%s', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    drafts.files = [serverFile('file-1', '发票.png', 'ATTACHMENT_ONLY', { mediaType: 'image/png' })]
    const pending = deferred<Blob>()
    vi.mocked(getReimbursementFileContent).mockReturnValueOnce(pending.promise)
    const createUrl = vi.fn().mockReturnValue('blob:late-original')
    vi.stubGlobal('URL', class extends URL { static createObjectURL = createUrl; static revokeObjectURL = vi.fn() })
    const submitted = ref(false)
    const wrapper = mount({ render: () => h(ExpenseItemsCard, { mobile, readonly: true, submitted: submitted.value }) },
      { global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get('[aria-label="预览材料 发票.png"]').trigger('click')
    expect(getReimbursementFileContent).toHaveBeenCalledOnce()
    submitted.value = true
    await flushPromises()
    const signal = vi.mocked(getReimbursementFileContent).mock.calls[0]![2]?.signal
    expect(signal?.aborted).toBe(true)
    pending.resolve(new Blob(['original'], { type: 'image/png' }))
    await flushPromises()
    expect(createUrl).not.toHaveBeenCalled()
    expect(wrapper.findAllComponents({ name: 'ElDialog' }).every((dialog) => !dialog.props('modelValue'))).toBe(true)
    expect(wrapper.find('.receipt-file-preview-link, .material-preview').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => ([
    { attachmentKind: 'hotel_bill', field: 'hotelBillFileIds' },
    { attachmentKind: 'payment_proof', field: 'paymentProofFileIds' },
    { attachmentKind: 'waybill', field: 'waybillFileIds' },
    { attachmentKind: 'other', field: 'receiptAttachmentFileIds' },
  ] as const).map(proof => ({ mobile, ...proof }))))(
    'previews linked $attachmentKind from its expense row, mobile=$mobile', async ({ mobile, attachmentKind, field }) => {
      const drafts = useReimbursementDraftStore()
      drafts.currentDraft = draft(8)
      drafts.files = [serverFile('proof-1', '合成证明.png', 'ATTACHMENT_ONLY', { mediaType: 'image/png', attachmentKind })]
      const expense = useExpenseStore()
      expense.items = [{ id: 'manual-item', source: 'manual', category: 'lodging', amount: '680.00',
        date: '2026-09-01', displayDate: '2026-09-01', description: '合成费用', receiptCount: 1, [field]: ['proof-1'] }]
      vi.mocked(getReimbursementFileContent).mockResolvedValueOnce(new Blob(['image'], { type: 'image/png' }))
      vi.stubGlobal('URL', class extends URL {
        static createObjectURL = vi.fn().mockReturnValue('blob:linked-proof')
        static revokeObjectURL = vi.fn()
      })
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      await wrapper.get('[data-expense-material-id="manual-item"] .material-preview').trigger('click')
      await flushPromises()
      expect(getReimbursementFileContent).toHaveBeenLastCalledWith('draft-1', 'proof-1', { signal: expect.any(AbortSignal) })
      expect(wrapper.get('[data-testid="receipt-preview-page"]').attributes('src')).toBe('blob:linked-proof')
      wrapper.unmount()
    },
  )

  it.each([false, true])('cancels a preview as soon as the dialog closes and can immediately reopen it, mobile=%s', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    drafts.files = [serverFile('file-1', '发票.png', 'ATTACHMENT_ONLY', { mediaType: 'image/png' })]
    const pending = deferred<Blob>()
    vi.mocked(getReimbursementFileContent).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(new Blob(['new-image'], { type: 'image/png' }))
    const createUrl = vi.fn().mockReturnValue('blob:reopened')
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createUrl
      static revokeObjectURL = vi.fn()
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get('[aria-label="预览材料 发票.png"]').trigger('click')
    const dialog = wrapper.findAllComponents({ name: 'ElDialog' })
      .find((entry) => entry.props('title') === '票据预览：发票.png')!
    dialog.vm.$emit('close')
    expect(vi.mocked(getReimbursementFileContent).mock.calls[0]![2]!.signal!.aborted).toBe(true)
    await flushPromises()
    await wrapper.get('[aria-label="预览材料 发票.png"]').trigger('click')
    await flushPromises()
    // The earlier close animation can complete after a new preview is already open.
    dialog.vm.$emit('closed')
    dialog.vm.$emit('update:modelValue', false)
    pending.reject(new Error('旧预览失败'))
    await flushPromises()
    expect(wrapper.get('[data-testid="receipt-preview-page"]').attributes('src')).toBe('blob:reopened')
    expect(createUrl).toHaveBeenCalledOnce()
    expect(wrapper.get('.receipt-preview-surface').text()).not.toContain('旧预览失败')
    wrapper.unmount()
  })

  it.each([false, true])('closes an already loaded preview when its material is removed, mobile=%s', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    drafts.files = [serverFile('file-1', '发票.png', 'ATTACHMENT_ONLY', { mediaType: 'image/png' })]
    vi.mocked(getReimbursementFileContent).mockResolvedValueOnce(new Blob(['image'], { type: 'image/png' }))
    const revokeUrl = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn().mockReturnValue('blob:removed-file')
      static revokeObjectURL = revokeUrl
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get('[aria-label="预览材料 发票.png"]').trigger('click')
    await flushPromises()
    drafts.files = []
    await flushPromises()
    expect(wrapper.findAllComponents({ name: 'ElDialog' }).every((dialog) => !dialog.props('modelValue'))).toBe(true)
    expect(revokeUrl).toHaveBeenCalledWith('blob:removed-file')
    wrapper.unmount()
  })

  it.each([false, true])('can retry failed material preview in the dialog, mobile=%s', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    drafts.files = [serverFile('file-1', '发票.png', 'ATTACHMENT_ONLY', { mediaType: 'image/png' })]
    vi.mocked(getReimbursementFileContent)
      .mockRejectedValueOnce({ isAxiosError: true, response: { data: {
        error: { message: '材料暂时无法读取，请重试' }, requestId: 'synthetic-preview-id',
      } } })
      .mockResolvedValueOnce(new Blob(['fixture'], { type: 'image/png' }))
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn().mockReturnValue('blob:retry-preview')
      static revokeObjectURL = vi.fn()
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await wrapper.get('[aria-label="预览材料 发票.png"]').trigger('click')
    await flushPromises()
    const alert = wrapper.get('.receipt-preview-error')
    expect(alert.text()).toContain('材料暂时无法读取')
    expect(alert.text()).not.toContain('请重试')
    expect(alert.get('.request-reference').text()).toContain('synthetic-preview-id')
    expect(alert.find('button[aria-label="复制请求编号"]').exists()).toBe(true)
    expect(wrapper.find('.receipt-preview-surface').exists()).toBe(false)
    expect(wrapper.find('.receipt-preview-help').exists()).toBe(false)
    await alert.get('.el-alert__description button').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid="receipt-preview-page"]').attributes('src')).toBe('blob:retry-preview')
    expect(wrapper.find('.receipt-preview-error').exists()).toBe(false)
    expect(wrapper.find('.receipt-preview-help').exists()).toBe(true)
    expect(getReimbursementFileContent).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it.each([false, true])('shows upload reservations as progress without material actions, mobile=%s', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(2)
    drafts.pendingUploads = [{ id: 'reserved-1', name: '其他页面的材料.png', status: 'WRITING' }]
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    const progress = wrapper.get('[data-pending-uploads]')
    expect(progress.element.nextElementSibling?.classList.contains('upload-guidance')).toBe(true)
    expect(progress.text()).toContain('还有 1 份材料尚未完成上传')
    expect(progress.text()).toContain('其他页面的材料.png · 正在上传')
    expect(progress.get('button').text()).toBe('刷新材料状态')
    expect(wrapper.find('.receipt-row').exists()).toBe(false)
    await progress.get('button').trigger('click')
    expect(wrapper.emitted('refresh-material-status')).toHaveLength(1)
    wrapper.unmount()
  })

  it('retries one transient compatible PDF render failure without leaving a blank preview', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-1', '发票.pdf', '10.00')
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    const directPdfRequest = deferred<Blob>()
    vi.mocked(getReimbursementFileContent).mockReturnValue(directPdfRequest.promise)
    const resourceFailure = Object.assign(new Error('preview worker exited'), {
      isAxiosError: true,
      response: {
        status: 422,
        data: {
          error: {
            code: 'PDF_PREVIEW_RESOURCE_LIMIT',
            message: 'PDF 预览进程暂时失败',
          },
        },
      },
    })
    const page = new Blob(['page-1'], { type: 'image/png' })
    vi.mocked(getReimbursementPdfPreviewPage)
      .mockRejectedValueOnce(resourceFailure)
      .mockResolvedValueOnce({ blob: page, pageNumber: 1, pageCount: 1 })
    const createUrl = vi.fn().mockReturnValue('blob:compatible-preview')
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createUrl
      static revokeObjectURL = vi.fn()
    })
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile: true },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const preview = wrapper.findAll('.expense-mobile-card button').find((button) =>
      button.text() === '发票.pdf',
    )!
    await preview.trigger('click')
    const directSignal = vi.mocked(getReimbursementFileContent).mock.calls[0]![2]!.signal!
    const surface = wrapper.get('.receipt-preview-surface').element
    await wrapper.get('[data-testid="use-compatible-pdf-preview"]').trigger('click')
    await flushPromises()

    expect(directSignal.aborted).toBe(true)
    expect(getReimbursementPdfPreviewPage).toHaveBeenCalledTimes(2)
    expect(wrapper.get('[data-testid="receipt-preview-page"]').attributes('src')).toBe(
      'blob:compatible-preview',
    )
    expect(wrapper.get('.receipt-preview-surface').element).toBe(surface)
    expect(wrapper.find('[data-testid="pdf-preview-page-status"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([
    { presentation: 'desktop', mobile: false, selector: '.el-table__row' },
    { presentation: 'mobile', mobile: true, selector: '.expense-mobile-card' },
  ])('shows an explicit empty description and button-like material actions on $presentation', async ({ mobile, selector }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-1', '发票.pdf', '10.00')
    const paymentProof = serverFile('payment-1', '付款凭证.pdf', 'ATTACHMENT_ONLY', {
      attachmentKind: 'payment_proof',
    })
    drafts.files = [source, paymentProof]
    expense.upsertDraftOcrItem(source)
    expense.items[0]!.description = ''
    expense.items[0]!.paymentProofFileIds = [paymentProof.id]
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const item = wrapper.get(selector)
    expect(item.get('.expense-item-card__description--empty').text()).toBe('暂无说明')
    const materialActions = item.findAll('button').filter((button) =>
      button.attributes('data-testid') === 'edit-reimbursement-material' || button.text().trim() === '关联付款凭证',
    )
    expect(materialActions).toHaveLength(3)
    expect(item.findAll('summary')).toHaveLength(0)
    for (const action of materialActions) {
      expect(action.isVisible()).toBe(true)
      expect(action.classes()).not.toContain('is-link')
      expect(action.classes()).toContain('is-plain')
    }
    const rowAction = item.get('[data-testid="edit-expense-item"]')
    expect(rowAction.classes()).not.toContain('is-link')
    wrapper.unmount()
  })

  it.each([
    { mobile: false, width: 840 },
    { mobile: false, width: 500 },
    { mobile: true, width: 320 },
  ])('opens the original without a duplicate heading at $width px, mobile=$mobile', async ({ mobile, width }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.categories = [{ id: 'office', name: '办公费', order: 1, manualSelectable: true }]
    const source = { ...recognizedFile('combined-source', '合成来源票据.png'), mediaType: 'image/png' }
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    expense.upsertManualItem({ category: 'office', description: '无来源的合成费用', date: '2026-09-01', displayDate: '9月1日', amount: '28.00', receiptCount: 1 })
    vi.mocked(getReimbursementFileContent).mockResolvedValue(new Blob(['image'], { type: 'image/png' }))
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width)
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn().mockReturnValue('blob:combined-review')
      static revokeObjectURL = revokeObjectURL
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const rows = wrapper.findAll(mobile ? '.expense-mobile-card' : '.el-table__row')
      const sourceRow = rows.find(row => row.text().includes('合成来源票据.png'))!
      await sourceRow.get('[data-testid="edit-expense-item"]').trigger('click')
      await flushPromises()
      expect(wrapper.get('.expense-item-editor').classes('is-align-center')).toBe(!mobile)
      if (!mobile && width === 840) {
        const originalPane = wrapper.get('section[aria-label="原票"]')
        expect(originalPane.find('h3').exists()).toBe(false)
        expect(originalPane.get('[data-testid="receipt-preview-page"]').attributes('src')).toBe('blob:combined-review')
      } else {
        const details = wrapper.findAll('[role="tab"]').find(item => item.text() === '费用明细')!
        expect(details.attributes('aria-selected')).toBe('true')
        const receipt = wrapper.findAll('[role="tab"]').find(item => item.text() === '原票')!
        await receipt.trigger('click')
        expect(wrapper.get('[data-testid="receipt-preview-page"]').attributes('src')).toBe('blob:combined-review')
        await details.trigger('click')
        expect(details.attributes('aria-selected')).toBe('true')
      }
      await wrapper.findAll('button').find(button => button.text() === '取消')!.trigger('click')
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:combined-review')
      const noSourceEditor = rows.find(row => row.text().includes('无来源的合成费用'))!.get('[data-testid="edit-expense-item"]')
      await noSourceEditor.trigger('click')
      expect(wrapper.find('[aria-label="原票及费用明细"]').exists()).toBe(false)
      expect(wrapper.findComponent({ name: 'ElSplitter' }).exists()).toBe(false)
      expect(getReimbursementFileContent).toHaveBeenCalledOnce()
    } finally { wrapper.unmount(); vi.unstubAllGlobals() }
  })

  it.each([false, true].flatMap(mobile => ['express', 'other'].map(welfareType => ({ mobile, welfareType }))))(
    'shows only the welfare category while retaining its subtype behavior, mobile=$mobile subtype=$welfareType', async ({ mobile, welfareType }) => {
      const expense = useExpenseStore()
      expense.categories = [{ id: 'employee_welfare', name: '福利费', order: 1, manualSelectable: true }]
      useReimbursementDraftStore().currentDraft = draft(8)
      expense.upsertManualItem({ category: 'employee_welfare', welfareType: welfareType as 'express' | 'other',
        description: '合成福利费用', date: '2026-11-10', displayDate: '11月10日', amount: '30.00', receiptCount: 1 })
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      try {
        await flushPromises()
        const row = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
        expect(row.get('.expense-category-select .el-select__placeholder').text()).toBe('福利费')
        expect(row.text()).not.toContain('福利费 · 快递')
        expect(expense.items[0]?.welfareType).toBe(welfareType)
        await row.get('[data-testid="edit-expense-item"]').trigger('click')
        const radio = wrapper.get('[aria-label="福利费细分"]')
        expect(radio.findAll('input[type="radio"]')).toHaveLength(2)
        expect(radio.get<HTMLInputElement>(`input[value="${welfareType}"]`).element.checked).toBe(true)
        expect(row.find('[aria-label="运单明细"]').exists()).toBe(welfareType === 'express')
        if (welfareType === 'express') expect(row.get('[aria-label="运单明细"]').text()).toContain('关联运单明细')
      } finally { wrapper.unmount() }
    })

  it.each([
    { kind: 'travel', mobile: false, selector: '.el-table__row' },
    { kind: 'travel', mobile: true, selector: '.expense-mobile-card' },
    { kind: 'general', mobile: false, selector: '.el-table__row' },
    { kind: 'general', mobile: true, selector: '.expense-mobile-card' },
  ] as const)('lets $kind courier expenses reuse and unlink optional waybills, mobile=$mobile', async ({ mobile, selector, kind }) => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.reimbursementKind = kind
    drafts.currentDraft = { ...draft(8), kind }
    const waybill = serverFile('waybill-1', '合成运单.pdf', 'ATTACHMENT_ONLY', {
      attachmentKind: 'waybill',
      waybillDetails: { shipments: [{ number: 'SYNTHETIC-1', amount: '30.50' }] },
    })
    drafts.files = [waybill]
    const courier = kind === 'travel'
      ? { category: 'employee_welfare', welfareType: 'express' } as const
      : { category: 'express', subjectValue: 'express-option' } as const
    expense.items = [{ ...courier, id: 'express-1', source: 'manual', date: '2026-11-10',
      displayDate: '11月10日', description: '寄送资料', amount: '30.00', receiptCount: 1,
      waybillFileIds: [waybill.id] }]
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      const group = () => wrapper.get(selector).get('[aria-label="运单明细"]')
      const preview = group().get('.material-preview')
      expect(preview.isVisible()).toBe(true)
      expect(preview.text()).toContain('合成运单.pdf')
      await openProofPicker(wrapper, '运单明细')
      await confirmProofSelection(wrapper, [], '运单明细')
      expect(expense.items[0]?.waybillFileIds).toEqual([])
      expect(drafts.files.map(file => file.id)).toEqual([waybill.id])
      const picker = await openProofPicker(wrapper, '运单明细')
      const search = picker.get('input[data-testid="proof-material-search"]')
      await search.setValue('30.60')
      expect(picker.text()).toContain('未找到匹配的运单明细')
      await search.setValue('30.50')
      const match = picker.get('[data-testid="proof-material-list"] .el-checkbox')
      expect(match.text()).toContain(waybill.name)
      await match.get('input').setValue(true)
      await picker.findAll('button').find(button => button.text() === '确认关联')!.trigger('click')
      await flushPromises()
      expect(expense.items[0]?.waybillFileIds).toEqual([waybill.id])
      const replacement = serverFile('waybill-2', '合成新运单.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'waybill' })
      vi.mocked(uploadReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 9, file: replacement })
      vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({
        draftId: 'draft-1', revision: 10, file: { ...replacement, ocrStatus: 'COMPLETE' },
      })
      await openProofPicker(wrapper, '运单明细')
      await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
      await selectFiles(wrapper, 'durable-waybill-input', [new File(['synthetic'], replacement.name, { type: 'application/pdf' })])
      await flushPromises()
      expect(uploadReimbursementDraftFile).toHaveBeenCalledWith('draft-1', 8, expect.any(File),
        expect.objectContaining({ role: 'ATTACHMENT_ONLY', attachmentKind: 'waybill' }))
      expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
      expect(expense.items[0]?.waybillFileIds).toEqual([waybill.id])
      await confirmProofSelection(wrapper, [replacement.id], '运单明细')
      expect(expense.items[0]?.waybillFileIds).toEqual([replacement.id])
    } finally { wrapper.unmount() }
  })

  it.each([
    { mobile: false, selector: '.el-table__row' },
    { mobile: true, selector: '.expense-mobile-card' },
  ])('groups hotel and payment files with their own visible actions, mobile=$mobile', async ({ mobile, selector }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'lodging', name: '住宿费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('invoice-1', '住宿发票.pdf', '920.00')
    Object.assign(source.ocrResult, { type: 'invoice', categoryId: 'lodging', categoryName: '住宿费' })
    const hotel = serverFile('hotel-1', '住宿明细.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'hotel_bill' })
    const payment = serverFile('payment-1', '付款凭证.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    drafts.files = [source, hotel, payment]
    expense.upsertDraftOcrItem(source)
    expense.items[0]!.hotelBillFileIds = [hotel.id]
    expense.items[0]!.paymentProofFileIds = [payment.id]
    const readonly = ref(false)
    const submitted = ref(false)
    const wrapper = mount({ render: () => h(ExpenseItemsCard, { mobile, readonly: readonly.value, submitted: submitted.value }) }, {
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const item = wrapper.get(selector)
    const hotelGroup = item.get('[data-testid="hotel-bill-group"]')
    const paymentGroup = item.get('[data-testid="payment-proof-group"]')
    expect(hotelGroup.get('.expense-material-group__heading').text()).toContain('关联住宿明细')
    expect(paymentGroup.get('.expense-material-group__heading').text()).toContain('关联付款凭证')
    expect(hotelGroup.text()).not.toContain(payment.name)
    expect(paymentGroup.text()).not.toContain(hotel.name)
    for (const [group, file] of [[hotelGroup, hotel], [paymentGroup, payment]] as const) {
      const fileRow = group.get('.expense-material-file')
      expect(fileRow.get('.material-preview').text()).toContain(file.name)
      const actions = fileRow.findAll('.material-actions button')
      expect(actions.map(button => button.text())).toEqual(file === hotel ? ['重新识别', '编辑'] : ['编辑'])
      expect(actions.every(button => button.isVisible())).toBe(true)
      await fileRow.get('[data-testid="edit-reimbursement-material"]').trigger('click')
      await flushPromises()
      const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find(entry => entry.props('title') === '编辑')!
      expect(dialog.get('[data-testid="material-edit-filename"]').text()).toBe(file.name)
      expect(dialog.find('input[aria-label="文件名"]').exists()).toBe(false)
      await dialog.findAll('button').find(button => button.text() === '取消')!.trigger('click')
      await flushPromises()
    }
    expect(hotelGroup.get('.linked-proof-summary').text()).toBe('请预览核对住宿信息。')
    readonly.value = true
    await flushPromises()
    expect(item.findAll('.material-actions button').every(button => button.attributes('disabled') !== undefined)).toBe(true)
    submitted.value = true
    await flushPromises()
    expect(item.findAll('.material-actions button, .expense-material-group__actions button, .material-preview')).toHaveLength(0)
    expect(item.text()).toContain(hotel.name)
    expect(item.text()).toContain(payment.name)
    wrapper.unmount()
  })

  it.each([
    { presentation: 'desktop', mobile: false, selector: '.el-table__row' },
    { presentation: 'mobile', mobile: true, selector: '.expense-mobile-card' },
  ])('shows the category fallback when OCR has no more specific description on $presentation', async ({ mobile, selector }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = taxiInvoice()
    source.ocrResult.description = null
    source.ocrResult.categoryName = '市内交通费'
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)

    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const item = wrapper.get(selector)
    expect(item.get('.expense-item-card__description').text()).toBe('市内交通费')
    expect(item.find('.expense-item-card__description--empty').exists()).toBe(false)
    expect(item.text()).not.toContain('缺少说明')
    await item.get('[data-testid="edit-expense-item"]').trigger('click')
    const description = wrapper.findAllComponents({ name: 'ElFormItem' })
      .find((field) => field.props('label') === '说明')!
      .findComponent({ name: 'ElInput' })
    expect(description.props('modelValue')).toBe('市内交通费')
    wrapper.unmount()
  })

  it('groups the mobile expense summary, description, materials and actions into distinct regions', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    const source = taxiInvoice()
    const itinerary = recognizedItinerary('file-2')
    drafts.currentDraft = draft(8)
    drafts.files = [source, itinerary]
    expense.upsertDraftOcrItem(source)
    expense.items[0]!.itineraryFileIds = [itinerary.id]

    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile: true },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const list = wrapper.get('[data-presentation="mobile"]')
    const card = list.get('.expense-item-card')
    expect(card.get('.expense-item-card__description').text()).toContain('打车发票.pdf 的行程')
    const materials = card.get('.expense-item-card__materials')
    expect(materials.text()).toContain('来源票据')
    expect(materials.text()).toContain('行程单')
    expect(card.get('.expense-item-card__actions').text()).not.toContain('重试识别')
    expect(wrapper.get('.expense-table').classes()).toContain('expense-table--hidden')
    wrapper.unmount()
  })

  it('keeps the desktop table while separating summary and material details from the group heading', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    const source = taxiInvoice()
    const itinerary = recognizedItinerary('file-2')
    drafts.currentDraft = draft(8)
    drafts.files = [source, itinerary]
    expense.upsertDraftOcrItem(source)
    expense.items[0]!.itineraryFileIds = [itinerary.id]

    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()

    const heading = wrapper.get('[data-testid="expense-items-group"]')
    expect(heading.text()).toContain('已计入费用明细')
    const row = wrapper.get('.el-table__row')
    expect(row.get('.expense-summary-cell').text()).toContain('¥60.00')
    expect(row.get('.expense-summary-cell').text()).toContain('1 张')
    const operationColumn = wrapper.findAllComponents({ name: 'ElTableColumn' })
      .find((column) => column.props('label') === '操作')
    expect(operationColumn?.props('fixed')).toBe('right')
    expect(operationColumn?.props('width')).toBe(145)
    const columns = wrapper.findAllComponents({ name: 'ElTableColumn' })
    expect(columns.find((column) => column.props('label') === '类型')?.props('width')).toBe(180)
    expect(columns.find((column) => column.props('label') === '日期')?.props('width')).toBe(120)
    expect(columns.find((column) => column.props('label') === '说明')?.props('minWidth')).toBe(200)
    expect(columns.find((column) => column.props('label') === '金额 / 张数')?.props('width')).toBe(120)
    expect(wrapper.getComponent({ name: 'ElTable' }).props('tableLayout')).toBe('fixed')
    expect(row.get('.expense-desktop-actions').text()).not.toContain('重试识别')
    expect(row.get('.expense-item-card__description').text()).toContain('打车发票.pdf 的行程')
    const materials = row.get('.expense-item-card__materials--desktop')
    expect(materials.text()).toContain('来源票据')
    expect(materials.text()).toContain('行程单')
    expect(heading.element.nextElementSibling).toBe(wrapper.get('.expense-table').element)
    wrapper.unmount()
  })

  it.each([
    { mobile: false, selector: '.el-table__row' },
    { mobile: true, selector: '.expense-mobile-card' },
  ])('shows an incomplete linked-itinerary warning in the $mobile presentation', async ({ mobile, selector }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = taxiInvoice()
    const itinerary = recognizedItinerary('file-2')
    const itineraryResult = itinerary.ocrResult as ItineraryOcrResult
    itineraryResult.complete = false
    itineraryResult.warnings = ['ITINERARY_ROWS_INCOMPLETE']
    const secondItinerary = recognizedItinerary('file-3')
    drafts.files = [source, itinerary, secondItinerary]
    expense.upsertDraftOcrItem(source)
    expense.items[0]!.itineraryFileIds = [itinerary.id, secondItinerary.id]

    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const item = wrapper.get(selector)
    expect(item.text()).toContain('2026-09-01 · 1 次行程 · ¥60.00')
    expect(item.text()).toContain('识别不完整或存在疑问，请手动核对关联')
    expect(item.text()).toContain('关联行程单')
    expect(item.findAll('button').filter(button => button.text() === '关联行程单')).toHaveLength(1)
    const itineraryGroup = item.get('section[aria-label="行程单"]')
    const manage = itineraryGroup.get('.expense-material-group__heading button')
    expect(manage.text()).toBe('关联行程单')
    expect(manage.classes()).toContain('is-plain')
    expect(itineraryGroup.findAll('.expense-material-file')).toHaveLength(2)
    expect(item.findAll('summary')).toHaveLength(0)
    expect(item.findAll('[data-testid="edit-reimbursement-material"]')).toHaveLength(3)
    expect(itineraryGroup.findAll('[data-testid="edit-reimbursement-material"]')).toHaveLength(2)
    wrapper.unmount()
  })

  it('allows explicit reuse of a multi-trip itinerary for another expense', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const first = recognizedFile('file-1', '发票一.pdf')
    const second = recognizedFile('file-2', '发票二.pdf')
    for (const source of [first, second]) {
      source.ocrResult = {
        ...source.ocrResult!,
        categoryId: 'local_transport',
        categoryName: '市内交通费',
        transportType: 'ride_hailing',
        requiresItinerary: true,
      }
    }
    const itinerary = serverFile('file-3', '多次行程.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary' })
    drafts.files = [first, second, itinerary]
    expense.upsertDraftOcrItem(first)
    expense.upsertDraftOcrItem(second)
    expense.items[0]!.itineraryFileIds = ['file-3']
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    const secondRow = wrapper.findAll('.el-table__row').find((row) => row.text().includes('发票二.pdf'))!
    await secondRow.get('[data-testid="edit-expense-item"]').trigger('click')
    await flushPromises()
    const selector = wrapper.get('.expense-item-editor [data-testid="proof-material-list"]')
    const choice = selector.get('label[aria-label="多次行程.pdf"] input')
    expect(choice.attributes('disabled')).toBeUndefined()
    expect(selector.get('.proof-list-file-meta').text()).toBe('已关联 1 笔费用')
    await choice.setValue(true)
    await flushPromises()
    expect(wrapper.find('.expense-item-editor button[aria-label="自动匹配行程单"]').exists()).toBe(true)
    await wrapper.findAll('button').find((button) => button.text().trim() === '保存')!.trigger('click')
    expect(expense.items.map((item) => item.itineraryFileIds)).toEqual([['file-3'], ['file-3']])
    expect(expense.items[1]?.itineraryAutoMatchDisabled).toBe(true)
    expect(wrapper.text()).not.toContain('一个文件可包含多次行程')
    wrapper.unmount()
  })

  it('uses the normal amount field for a legacy invoice', async () => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-foreign', '海外发票.jpg')
    source.ocrResult = {
      ...source.ocrResult!, type: 'foreign_receipt', amount: null, originalCurrency: null,
      warnings: ['FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT'],
    }
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('金额（元）')
    const amountInput = wrapper.findAllComponents({ name: 'ElInput' }).find((input) => input.props('placeholder') === '0.00')!
    amountInput.vm.$emit('update:modelValue', '700.00')
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text().trim() === '保存')!.trigger('click')
    expect(expense.items[0]).toMatchObject({ amount: '700.00', cnyAmountConfirmed: false })
    expect(wrapper.text()).not.toContain('已核对报销金额')
    expect(expense.items[0]?.originalCurrency).toBeUndefined()
    wrapper.unmount()
  })

  it.each([
    { presentation: 'desktop', mobile: false },
    { presentation: 'mobile', mobile: true },
  ])('preserves legacy evidence without displaying original-currency controls on $presentation', async ({ mobile }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-foreign-edit', '海外发票.pdf')
    source.ocrResult = {
      ...source.ocrResult!, type: 'foreign_receipt', amount: null,
      originalCurrency: 'VND', originalAmount: '97600000.00',
      warnings: ['FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT'],
    }
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    expense.items[0]!.amount = '700.00'
    expense.items[0]!.cnyAmountConfirmed = true
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const itemList = wrapper.get(mobile ? '.expense-mobile-list' : '.expense-table')
    await itemList.get('[data-testid="edit-expense-item"]').trigger('click')
    await flushPromises()
    expect(itemList.text()).not.toMatch(/原币|VND|97600000/)
    expect(wrapper.text()).not.toMatch(/原票币种|原币金额/)
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text().trim() === '保存')!.trigger('click')

    expect(expense.items[0]).toMatchObject({
      originalCurrency: 'VND',
      originalAmount: '97600000.00',
      cnyAmountConfirmed: true,
    })
    wrapper.unmount()
  })

  it.each([false, true])('shows an unresolved OCR blocker and requires confirmation before ignoring it, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
    ]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    drafts.files = [recognizedFile('file-1', '待确认票据.pdf', '10.00')]
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus] },
    })

    expect(wrapper.text()).toContain('1 张票据的自动识别结果待确认')
    const row = wrapper.get('[data-material-file-id="file-1"]')
    expect(row.text()).toContain('添加到费用明细')
    expect(row.get('.receipt-file-actions').findAll('button').map(button => button.text())).toEqual(['编辑', '删除'])
    const ignore = row.findAll('button').find(button => button.text() === '仅作为材料保留')
    expect(ignore).toBeDefined()

    await ignore!.trigger('click')
    await flushPromises()

    expect(ElMessageBox.confirm).toHaveBeenCalledWith(
      expect.stringContaining('不计入费用金额'),
      '忽略此票据',
      expect.any(Object),
    )
    expect(expense.items).toEqual([])
    expect(expense.dismissedOcrFileIds).toEqual(['file-1'])
    expect(wrapper.text()).not.toContain('自动识别结果待确认')

    wrapper.unmount()
  })

  it.each(['switch', 'department', 'clear', 'unmount'] as const)(
    'keeps a department-only change and drops a late confirmation after other scope changes: %s',
    async (ending) => {
      const expense = useExpenseStore()
      expense.categories = [
        { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
      ]
      const drafts = useReimbursementDraftStore()
      const auth = useAuthStore()
      auth.status = 'authenticated'
      auth.session = {
        user: { userId: 'synthetic-user', name: '测试用户' },
        departments: [
          { id: '100', name: '测试部门' },
          { id: '200', name: '另一部门' },
        ],
        selectedDepartment: { id: '100', name: '测试部门' },
        isAdmin: false,
        csrfToken: 'synthetic-csrf',
      }
      drafts.currentDraft = draft(8)
      drafts.files = [recognizedFile('file-1', '前一笔票据.pdf', '10.00')]
      const pending = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
      vi.spyOn(ElMessageBox, 'confirm').mockReturnValue(pending.promise)
      const wrapper = mount(ExpenseItemsCard, {
        global: { plugins: [pinia, ElementPlus] },
      })
      const ignore = wrapper.findAll('button').find((button) =>
        button.text().trim() === '仅作为材料保留',
      )

      const operation = ignore!.trigger('click')
      await vi.waitFor(() => expect(ElMessageBox.confirm).toHaveBeenCalledOnce())
      if (ending === 'switch') {
        drafts.currentDraft = draft(1, 'draft-2')
        drafts.files = []
        expense.hydrateFromDraft(drafts.currentDraft, [])
      } else if (ending === 'department') {
        auth.session = {
          ...auth.session!,
          selectedDepartment: { id: '200', name: '另一部门' },
        }
      } else if (ending === 'clear') {
        drafts.currentDraft = null
        drafts.files = []
        expense.reset()
      } else {
        wrapper.unmount()
      }
      pending.resolve({} as Awaited<ReturnType<typeof ElMessageBox.confirm>>)
      await operation
      await flushPromises()

      expect(expense.dismissedOcrFileIds).toEqual(ending === 'department' ? ['file-1'] : [])
      if (ending !== 'unmount') wrapper.unmount()
    },
  )

  it('keeps a linked item changed by the user while an OCR retry is in flight', async () => {
    const pending = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
    ]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-1', '人工修改中的票据.pdf', '10.00')
    source.ocrStatus = 'FAILED'
    source.ocrResult = {
      ...source.ocrResult!,
      status: 'failed',
      error: { code: 'OCR_FAILED', message: '识别失败，请重试' },
    }
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(pending.promise)
    const warning = vi.spyOn(shortNotice, 'warning')
    const wrapper = mount(ExpenseItemsCard, {
      global: { plugins: [pinia, ElementPlus] },
    })

    const retry = wrapper.findAll('button').find((button) =>
      button.text().trim() === '重试识别',
    )
    await retry!.trigger('click')
    await vi.waitFor(() => expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce())

    expense.upsertManualItem({
      id: 'ocr-file-1',
      category: 'rail_fare',
      date: '2026-09-02',
      displayDate: '2026-09-02',
      description: '用户在重试期间人工修改',
      amount: '99.00',
      receiptCount: 2,
      warnings: [],
    })
    pending.resolve({
      draftId: 'draft-1',
      revision: 9,
      file: recognizedFile('file-1', '人工修改中的票据.pdf', '20.00'),
    })
    await flushPromises()

    expect(expense.items).toEqual([
      expect.objectContaining({
        id: 'ocr-file-1',
        date: '2026-09-02',
        description: '用户在重试期间人工修改',
        amount: '99.00',
        receiptCount: 1,
      }),
    ])
    expect(receiptOcrResult(drafts.files[0])?.amount).toBe('20.00')
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('未自动新增或覆盖'))

    wrapper.unmount()
  })

  it.each([
    { requiresItinerary: true },
    { transportType: 'ride_hailing' as const },
    { itineraryFileIds: ['itinerary-1'] },
    { originalCurrency: 'VND' },
    { originalAmount: '97600000.00' },
    { cnyAmountConfirmed: true },
    { requiresCnyConfirmation: true },
    { paymentProofFileIds: ['payment-1'] },
    { railType: 'high_speed' as const },
    { itineraryAutoMatchDisabled: true },
  ])('preserves metadata-only edits during an OCR retry (%j)', async (changedFields) => {
    const pending = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-1', '待核对票据.pdf', '10.00')
    source.ocrStatus = 'FAILED'
    source.ocrResult = {
      ...source.ocrResult,
      status: 'failed',
      error: { code: 'OCR_FAILED', message: '识别失败，请重试' },
    }
    drafts.files = [source,
      serverFile('itinerary-1', '行程单.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary' }),
      serverFile('payment-1', '付款.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' }),
    ]
    expense.upsertDraftOcrItem(source)
    vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(pending.promise)
    const warning = vi.spyOn(shortNotice, 'warning')
    const wrapper = mount(ExpenseItemsCard, {
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()
    const retry = wrapper.find('.el-table__row').findAll('button').find((button) => button.text().trim() === '重试识别')
    await retry!.trigger('click')
    await vi.waitFor(() => expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce())
    Object.assign(expense.items[0]!, changedFields)
    pending.resolve({
      draftId: 'draft-1', revision: 9,
      file: recognizedFile('file-1', '待核对票据.pdf', '20.00'),
    })
    await flushPromises()
    expect(expense.items[0]).toEqual(expect.objectContaining({ ...changedFields, amount: '10.00' }))
    expect(receiptOcrResult(drafts.files[0])?.amount).toBe('20.00')
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('未自动新增或覆盖'))
    wrapper.unmount()
  })

  it.each([
    { presentation: 'desktop', mobile: false },
    { presentation: 'mobile', mobile: true },
  ])('preserves employee edits saved before an OCR retry starts on $presentation', async ({ mobile }) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-1', '人工已核对票据.pdf', '10.00')
    source.ocrStatus = 'FAILED'
    source.ocrResult = {
      ...source.ocrResult!,
      status: 'failed',
      error: { code: 'OCR_FAILED', message: 'OCR 超时，请重试', requestId: 'audit-ocr-attempt-001' },
    }
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    expense.upsertManualItem({
      id: 'ocr-file-1',
      category: 'rail_fare',
      date: '2026-09-02',
      displayDate: '2026-09-02',
      description: '员工已经核对并修改',
      amount: '99.00',
      receiptCount: 1,
      warnings: [],
    })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: 9,
      file: recognizedFile('file-1', '人工已核对票据.pdf', '20.00'),
    })
    const warning = vi.spyOn(shortNotice, 'warning')
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const itemList = wrapper.get(mobile ? '.expense-mobile-list' : '.expense-table')
    const sourceError = itemList.get('[aria-label="来源票据"] .expense-source-error')
    expect(sourceError.text()).toContain('自动识别 超时')
    expect(sourceError.text()).not.toContain('请重试')
    expect(sourceError.get('.request-reference').text()).toContain('audit-ocr-attempt-001')
    await itemList.findAll('button').find((button) => button.text().trim() === '重试识别')!.trigger('click')
    await flushPromises()

    expect(expense.items[0]).toMatchObject({
      date: '2026-09-02',
      description: '员工已经核对并修改',
      amount: '99.00',
    })
    expect(receiptOcrResult(drafts.files[0])?.amount).toBe('20.00')
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('保留'))
    wrapper.unmount()
  })

  it('removes the linked item when a lost delete response reloads an absent file', async () => {
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
    ]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-1', '已在服务端删除.pdf', '10.00')
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    vi.mocked(deleteReimbursementDraftFile).mockRejectedValue(new Error('response lost'))
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft(9))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-1',
      revision: 9,
      items: [],
    })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const wrapper = mount(ExpenseItemsCard, {
      global: { plugins: [pinia, ElementPlus] },
    })

    const remove = wrapper.findAll('button').find((button) =>
      ['删除', '删除文件'].includes(button.text().trim()),
    )
    await remove!.trigger('click')
    await flushPromises()

    expect(drafts.currentDraft?.revision).toBe(9)
    expect(drafts.files).toEqual([])
    expect(expense.items).toEqual([])
    expect(expense.dismissedOcrFileIds).toEqual([])

    wrapper.unmount()
  })

  it('keeps the linked item when a lost delete response reloads the existing file', async () => {
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
    ]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft(8)
    const source = recognizedFile('file-1', '仍在服务端.pdf', '10.00')
    drafts.files = [source]
    expense.upsertDraftOcrItem(source)
    vi.mocked(deleteReimbursementDraftFile).mockRejectedValue(new Error('response lost'))
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft(8))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({
      draftId: 'draft-1',
      revision: 8,
      items: [source],
    })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const wrapper = mount(ExpenseItemsCard, {
      global: { plugins: [pinia, ElementPlus] },
    })

    const remove = wrapper.findAll('button').find((button) =>
      ['删除', '删除文件'].includes(button.text().trim()),
    )
    await remove!.trigger('click')
    await flushPromises()

    expect(drafts.files).toEqual([source])
    expect(expense.items).toEqual([
      expect.objectContaining({ id: 'ocr-file-1', amount: '10.00' }),
    ])
    expect(wrapper.text()).toContain('已同步报销内容最新状态')

    wrapper.unmount()
  })

  it('does not recreate a dismissed OCR item during retry without explicit adoption', async () => {
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true },
    ]
    const current = draft(8)
    current.input.items = [{
      category: 'rail_fare',
      date: '2026-09-02',
      displayDate: '2026-09-02',
      description: '用户保存的人工修改',
      amount: '10.00',
      receiptCount: 1,
    }]
    current.input.dismissedOcrFileIds = ['file-1']
    const source = recognizedFile('file-1', '人工修改票据.pdf', '10.00')
    source.ocrStatus = 'FAILED'
    source.ocrResult = {
      ...source.ocrResult!,
      date: '2026-09-01',
      description: '旧 OCR 内容',
      status: 'failed',
      error: { code: 'OCR_FAILED', message: '识别失败，请重试' },
    }
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = current
    drafts.files = [source]
    expense.hydrateFromDraft(current, [source])
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1',
      revision: 9,
      file: recognizedFile('file-1', '人工修改票据.pdf', '20.00'),
    })
    const warning = vi.spyOn(shortNotice, 'warning')
    const wrapper = mount(ExpenseItemsCard, {
      global: { plugins: [pinia, ElementPlus] },
    })

    const retry = wrapper.findAll('button').find((button) =>
      button.text().trim() === '重新识别',
    )
    await retry!.trigger('click')
    await flushPromises()

    expect(expense.items).toEqual([
      expect.objectContaining({
        id: 'draft-draft-1-item-0',
        description: '用户保存的人工修改',
        amount: '10.00',
      }),
    ])
    expect(expense.items.some((item) => item.id === 'ocr-file-1')).toBe(false)
    expect(expense.dismissedOcrFileIds).toEqual(['file-1'])
    expect(receiptOcrResult(drafts.files[0])?.amount).toBe('20.00')
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('未自动新增或覆盖'))
    expect(wrapper.findAll('button').some((button) =>
      button.text().trim() === '添加到费用明细',
    )).toBe(true)

    wrapper.unmount()
  })
})
