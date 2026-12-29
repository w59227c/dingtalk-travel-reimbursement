import {
  confirmProofSelection,
  draft,
  editorItineraryLabel,
  materialEditor,
  openProofPicker,
  pinia,
  proofPicker,
  recognizedFile,
  recognizedItinerary,
  selectFiles,
  serverFile,
  setupExpenseItemsCardTest,
  taxiInvoice,
  unlinkMaterial,
} from './ExpenseItemsCard.test-support'
import { shortNotice } from '@/utils/shortNotice'
import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { h, ref } from 'vue'
import {
  deleteReimbursementDraftFile,
  getReimbursementFileContent,
  getReimbursementPdfPreviewLayout,
  getReimbursementPdfPreviewPage,
  recognizeReimbursementDraftFile,
  updateReimbursementDraft,
  updateReimbursementDraftFile,
  uploadReimbursementDraftFile,
} from '@/api/reimbursements'
import ActionableAlert from '@/components/ActionableAlert.vue'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { deferred } from '@/tests/deferred'
import type { ItineraryOcrResult } from '@/types/receipts'
import type { ReimbursementDraft } from '@/types/reimbursements'
import ExpenseItemsCard from './ExpenseItemsCard.vue'

describe('ExpenseItemsCard durable files', () => {
  setupExpenseItemsCardTest()

  it.each([false, true])('explains subsidy-only claims only for empty subsidy claims, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.items = []
    expense.includeSubsidy = false
    const hasValidSubsidy = ref(false)
    const wrapper = mount({ render: () => h(ExpenseItemsCard, { mobile, hasValidSubsidy: hasValidSubsidy.value }) },
      { global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(wrapper.text()).toContain('还没有费用明细')
    expense.includeSubsidy = true
    await flushPromises()
    expect(wrapper.text()).not.toContain('仅报补助')
    hasValidSubsidy.value = true
    await flushPromises()
    expect(wrapper.text()).toContain('仅报补助，无需填写费用或上传材料。')
    const drafts = useReimbursementDraftStore()
    drafts.pendingUploads = [{ id: 'writing', name: '待上传.pdf', status: 'WRITING' }]
    await flushPromises()
    expect(wrapper.text()).not.toContain('仅报补助')
    drafts.pendingUploads = []
    expense.items = [{ id: 'single', source: 'manual', category: 'office', date: '2026-09-01',
      displayDate: '2026-09-01', description: '合成耗材', amount: '12.00', receiptCount: 1 }]
    await flushPromises()
    expect(wrapper.text()).not.toContain('仅报补助')
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).map(kind => ({ mobile, kind }))))(
    'recovers OCR rows only into free draft slots and leaves overflow pending ($kind, mobile=$mobile)',
    async ({ mobile, kind }) => {
      const expense = useExpenseStore()
      const drafts = useReimbursementDraftStore()
      expense.setExpenseItemLimit(2)
      drafts.reimbursementKind = kind
      const saved = { ...draft(), kind }
      const row = { category: 'rail_fare', date: '2026-09-01', displayDate: '9月1日', description: '已更正行程',
        amount: '10.00', receiptCount: 1, sourceFileId: 'file-1' }
      saved.input.items = [row]
      saved.input.dismissedOcrFileIds = ['file-2']
      drafts.files = [1, 2, 4, 3].map(id => recognizedFile(`file-${id}`, `合成票据${id}.pdf`, '20.00'))
      drafts.currentDraft = saved
      expense.hydrateFromDraft(saved, drafts.files)
      expect(expense.buildDraftExpenseItems()).toMatchObject([row, { sourceFileId: 'file-3' }])
      expect(expense.totals).toBeNull()

      saved.input.items.push({ ...row, sourceFileId: 'file-3', description: '另一笔已存费用', amount: '20.00' })
      Object.assign(saved.totals, { expenseTotal: '30.00', totalAmount: '30.00', receiptCount: 2 })
      expense.hydrateFromDraft(saved, drafts.files)
      expect(expense.buildDraftExpenseItems()).toMatchObject(saved.input.items)
      expect(expense.dismissedOcrFileIds).toEqual(['file-2'])
      expect(expense.totals?.totalAmount).toBe('30.00')
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      try {
        const pending = wrapper.get('[data-material-file-id="file-4"]')
        expect(pending.text()).toContain('费用明细已达到 2 条上限')
        expect(pending.text()).toContain('仅作为材料保留')
        expect(wrapper.text()).toContain('1 张票据的自动识别结果待确认')
      } finally { wrapper.unmount() }
    },
  )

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
      const main = () => wrapper.findAll(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
    { mobile: false, selector: '.expense-table-row' },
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
      const row = () => wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
      expect(refresh).not.toHaveBeenCalled()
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
      const rows = () => wrapper.findAll(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
      const row = () => wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
      const select = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row').findComponent({ name: 'ElSelect' })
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

  it.each([false, true])('keeps invoice and itinerary metadata after file bodies are purged, submitted=%s', async submitted => {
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
      props: { readonly: true, submitted },
      global: { plugins: [pinia, ElementPlus] },
    })
    await flushPromises()

    const row = wrapper.find('.expense-table-row')
    expect(row.text()).toContain('打车发票.pdf')
    expect(row.text()).toContain('行程.pdf')
    expect(row.text()).not.toContain('待补行程单')
    expect(row.text()).not.toContain('已随 OA 提交')
    expect(wrapper.findAll('.expense-table thead th')).toHaveLength(submitted ? 4 : 5)
    expect(row.findAll('td')).toHaveLength(submitted ? 4 : 5)
    expect(wrapper.find('.expense-actions-cell').exists()).toBe(!submitted)
    wrapper.unmount()
  })

  it.each([false, true])('warns about zero amounts and clears the hint after correction, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.items = [{ id: 'zero', source: 'manual', category: 'local_transport',
      date: '2026-09-01', displayDate: '2026-09-01', description: '出租车车费',
      amount: '0.00', receiptCount: 1 }]
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    for (const amount of ['0.00', '0', '0.0']) {
      expense.items[0]!.amount = amount
      await flushPromises()
      expect(wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row').text()).toContain('金额为 0，请核实原票据')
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

    expect(wrapper.find('.expense-table').exists()).toBe(false)
    expect(wrapper.findAll('.expense-category-select')).toHaveLength(1)
    expect(wrapper.get('.expense-mobile-card').text()).toContain('市内交通费')
    const guidance = wrapper.get('.upload-guidance--mobile').text()
    expect(guidance).toContain('每份材料一个文件，支持批量上传并自动识别。')
    expect(guidance).toContain('住宿需附明细。除火车票外，单张票据超过 500 元需附付款凭证。')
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

    expect(wrapper.get('table.expense-table').attributes('aria-label')).toBe('费用明细')
    expect(wrapper.find('.expense-mobile-list').exists()).toBe(false)
    expect(wrapper.findAll('.expense-category-select')).toHaveLength(1)
    await wrapper.get('.expense-table-row button').trigger('click')
    const editorDialog = wrapper.findAllComponents({ name: 'ElDialog' })
      .find((dialog) => dialog.props('modelValue'))
    expect(editorDialog?.props('fullscreen')).toBe(false)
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
      ['已计入费用', '1 笔', false],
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
    expect(items.text()).toContain('已计入费用')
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
    expect(items.text()).toContain('已计入费用')
    expect(items.classes()).toContain('expense-section-heading')
    expect(pending.element.compareDocumentPosition(items.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(wrapper.get('.receipt-guidance').text()).toBe('请确认用途')
    expect(wrapper.find('.receipt-submit-impact--error').exists()).toBe(false)
    wrapper.unmount()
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
      const amountInput = amount.get<HTMLInputElement>('input')
      expect(amountInput.attributes('maxlength')).toBeUndefined()
      await amountInput.setValue('123456789012.345')
      payment.vm.$emit('update:modelValue', [proof.id])
      const save = dialog.findAll('button').find(button => button.text() === '保存')!
      const error = vi.spyOn(shortNotice, 'error')
      await save.trigger('click')
      await vi.waitFor(() => expect(form('金额（元）').get('.el-form-item__error').text()).toContain('最多两位小数'))
      expect(amountInput.element.value).toBe('123456789012.345')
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

  it.each([false, true])('keeps the leave guard and selection through a nested preview, then focuses the linked expense, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    expense.categories = [{ id: 'other', name: '其他', order: 1, manualSelectable: true }]
    expense.upsertManualItem({ category: 'other', date: '2026-09-01', displayDate: '9月1日',
      description: '合成费用', amount: '650.00', receiptCount: 1 })
    const proof = serverFile('proof-guard', '合成付款凭证.png', 'ATTACHMENT_ONLY', { attachmentKind: 'payment_proof' })
    drafts.files = [proof]
    const pending = deferred<Blob>()
    vi.mocked(getReimbursementFileContent).mockReturnValueOnce(pending.promise)
    const card = ref<{ hasOpenMaterialEditor: boolean; focusMaterial(target: { itemId: string }): void }>()
    const wrapper = mount({ setup: () => () => h(ExpenseItemsCard, { mobile, ref: card }) },
      { attachTo: document.body, global: { plugins: [pinia, ElementPlus] } })
    try {
      await flushPromises()
      expect(card.value?.hasOpenMaterialEditor).toBe(false)
      const picker = await openProofPicker(wrapper)
      const selected = picker.getComponent({ name: 'ElCheckboxGroup' })
      selected.vm.$emit('update:modelValue', [proof.id])
      await picker.get('.material-selection-row__preview').trigger('click')
      const preview = wrapper.findAllComponents({ name: 'ElDialog' })
        .find(dialog => dialog.props('title') === `票据预览：${proof.name}`)!
      expect(card.value?.hasOpenMaterialEditor).toBe(true)
      preview.vm.$emit('close')
      preview.vm.$emit('closed')
      pending.resolve(new Blob(['synthetic']))
      await flushPromises()
      expect(vi.mocked(getReimbursementFileContent).mock.calls[0]![2]!.signal!.aborted).toBe(true)
      expect(card.value?.hasOpenMaterialEditor).toBe(true)
      expect(selected.props('modelValue')).toEqual([proof.id])
      expect(expense.items[0]!.paymentProofFileIds ?? []).toEqual([])
      await picker.findAll('button').find(button => button.text() === '确认关联')!.trigger('click')
      await flushPromises()
      expect(card.value?.hasOpenMaterialEditor).toBe(false)
      expect(expense.items[0]!.paymentProofFileIds).toEqual([proof.id])

      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
      const linked = row.get<HTMLElement>('[data-expense-material-id]').element
      vi.spyOn(linked, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
      linked.scrollIntoView = vi.fn()
      card.value?.focusMaterial({ itemId: expense.items[0]!.id })
      expect(document.activeElement).toBe(linked)
      expect(linked.scrollIntoView).toHaveBeenCalledOnce()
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
      const rowSelector = mobile ? '.expense-mobile-card' : '.expense-table-row'
      const edit = wrapper.get<HTMLButtonElement>(`${rowSelector} [data-testid="edit-reimbursement-material"]`)
      const description = wrapper.get<HTMLElement>(`${rowSelector} [data-expense-focus-id]`).element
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
      const edit = wrapper.get(`${mobile ? '.expense-mobile-card' : '.expense-table-row'} [aria-label="运单明细"] [data-testid="edit-reimbursement-material"]`)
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
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
      const rowSelector = mobile ? '.expense-mobile-card' : '.expense-table-row'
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
        expect(wrapper.vm.hasOpenMaterialEditor).toBe(true)
        await dialog.get('input[aria-label="搜索费用"]').setValue('不存在')
        expect(dialog.text()).toContain('未找到匹配的费用')
        await dialog.get('input[aria-label="搜索费用"]').setValue('验收 32')
        expect(dialog.findAll('.expense-association-option')).toHaveLength(1)
        await dialog.get('.expense-association-option').trigger('click')
      } else {
        await file.getComponent({ name: 'ElDropdown' }).vm.$emit('command', first)
      }
      expect(wrapper.vm.hasOpenMaterialEditor).toBe(false)
      expect(expense.items.find(item => item.id === first)?.paymentProofFileIds).toEqual([proof.id])
      expect(expense.items.find(item => item.id === second)?.paymentProofFileIds ?? []).toEqual([])
      expect(wrapper.find('[data-material-file-id="loose-proof"]').exists()).toBe(false)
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
    const wrapper = mount(ExpenseItemsCard, {
      attachTo: document.body, props: { mobile }, global: { plugins: [pinia, ElementPlus] },
    })
    try {
      await flushPromises()
      const item = expense.items[0]!
      const rows = wrapper.findAll(mobile ? '.expense-mobile-card' : '.expense-table-row')
      const materials = rows[0]!.get(`[data-expense-material-id="${item.id}"]`)
      const unlink = materials.get('[data-testid="edit-reimbursement-material"]')
      expect(unlink.classes()).toContain('is-plain')
      expect(unlink.classes()).not.toContain('el-button--danger')
      // Activation without moving focus must not take the user back to a different expense.
      const previous = rows[1]!.get<HTMLButtonElement>('[data-testid="edit-reimbursement-material"]').element
      const description = rows[0]!.get<HTMLElement>('[data-expense-focus-id]').element
      for (const target of [previous, description]) {
        vi.spyOn(target, 'getClientRects').mockReturnValue([new DOMRect()] as unknown as DOMRectList)
      }
      previous.focus()
      await unlinkMaterial(wrapper, unlink)
      materialEditor(wrapper).vm.$emit('closed')
      await flushPromises()
      expect(document.activeElement === description).toBe(true)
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
      const rows = wrapper.findAll(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
    { mobile: false, selector: '.expense-table-row' },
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
    { mobile: false, selector: '.expense-table-row' },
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

  it.each(
    [false, true].flatMap(mobile => [false, true].map(edited => ({ mobile, edited }))),
  )('confirms an amount-only proposal and preserves edits (edited=$edited, mobile=$mobile)', async ({ mobile, edited }) => {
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
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    await flushPromises()
    expect(JSON.stringify(expense.items)).toBe(before)
    expect(wrapper.findAll('.itinerary-suggestion')).toHaveLength(1)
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
    const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
    const row = () => wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
    const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
    const open = () => wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
      const selector = mobile ? '.expense-mobile-card' : '.expense-table-row'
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
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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

  it.each([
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

  it.each([false, true])('links editor errors to native controls until corrected (mobile=%s)', async mobile => {
    useReimbursementDraftStore().currentDraft = draft()
    const expense = useExpenseStore()
    expense.categories = [{ id: 'employee_welfare', name: '福利费', order: 1, manualSelectable: true }]
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, attachTo: document.body, global: { plugins: [pinia, ElementPlus] } })
    try {
      await wrapper.get('.manual-item-button').trigger('click')
      await flushPromises()
      const field = (label: string) => wrapper.findAllComponents({ name: 'ElFormItem' }).find(item => item.props('label') === label)!
      const category = field('费用类别').findComponent({ name: 'ElSelect' })
      const count = field('票据张数').findComponent({ name: 'ElInputNumber' })
      category.vm.$emit('update:modelValue', '')
      count.vm.$emit('update:modelValue', undefined)
      await wrapper.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      const expectError = (label: string) => {
        const control = field(label).get('input')
        expect(control.attributes('aria-invalid')).toBe('true')
        expect(control.attributes('aria-describedby')).toBe(field(label).get('.el-form-item__error').attributes('id'))
      }
      expectError('费用类别')
      expectError('发生日期')
      expectError('票据张数')
      expect(document.activeElement).toBe(field('费用类别').get('input').element)
      category.vm.$emit('update:modelValue', 'employee_welfare')
      count.vm.$emit('update:modelValue', 1)
      field('发生日期').findComponent({ name: 'ElDatePicker' }).vm.$emit('update:modelValue', '2026-09-01')
      await flushPromises()
      for (const label of ['费用类别', '发生日期', '票据张数']) {
        expect(field(label).get('input').attributes('aria-invalid')).toBeUndefined()
        expect(field(label).get('input').attributes('aria-describedby')).toBeUndefined()
      }
      field('福利费细分').findComponent({ name: 'ElRadioGroup' }).vm.$emit('update:modelValue', '')
      await flushPromises()
      expectError('福利费细分')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('links missing material errors to the corresponding editor groups (mobile=%s)', async mobile => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = [serverFile('missing-receipt', '合成票据.jpg', 'ATTACHMENT_ONLY'), recognizedItinerary('missing-itinerary')]
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    expense.upsertManualItem({
      category: 'local_transport', transportType: 'ride_hailing', date: '2026-09-01', displayDate: '2026-09-01',
      description: '合成交通费', amount: '12.34', receiptCount: 1,
      receiptAttachmentFileIds: ['missing-receipt'],
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
      await flushPromises()
      await wrapper.get('.expense-item-editor [data-testid="proof-material-list"] input[type="checkbox"]').setValue(true)
      drafts.files = []
      await flushPromises()
      await wrapper.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      for (const label of ['票据材料', '对应行程单']) {
        const group = wrapper.get(`[role="group"][aria-label="${label}"]`)
        expect(group.attributes('aria-invalid'), label).toBe('true')
        expect(wrapper.get(`[id="${group.attributes('aria-describedby')}"]`).text()).toContain('已删除')
      }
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
    const pages = [{ width: 420, height: 300 }, { width: 300, height: 500 }]
    vi.mocked(getReimbursementPdfPreviewLayout).mockResolvedValue(pages)
    const wrapper = mount(ExpenseItemsCard, { global: { plugins: [pinia, ElementPlus], stubs: { ClientPdfPreview: true } } })
    await flushPromises()

    expect(wrapper.findAll('.receipt-row')).toHaveLength(0)
    const desktopRow = wrapper.find('.expense-table-row')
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
    const renderer = wrapper.getComponent({ name: 'ClientPdfPreview' })
    expect(renderer.props('source')).toBe(directPdf)
    expect(wrapper.text()).toContain('切换为图片预览')
    expect(getReimbursementPdfPreviewPage).not.toHaveBeenCalled()

    const surface = wrapper.get('.document-preview-surface').element
    await wrapper.get('[data-testid="use-compatible-pdf-preview"]').trigger('click')
    expect(renderer.props('bitmap')).toBe(true)
    expect(renderer.props('source')).toBe(directPdf)
    const readLayout = renderer.props('readPageSizes') as (signal: AbortSignal) => Promise<typeof pages>
    const signal = new AbortController().signal
    await expect(readLayout(signal)).resolves.toEqual(pages)
    expect(getReimbursementPdfPreviewLayout).toHaveBeenCalledWith('draft-1', 'file-1', signal)
    expect(wrapper.find('[aria-label="下一页"]').exists()).toBe(false)
    expect(wrapper.find('iframe').exists()).toBe(false)
    await wrapper.get('[aria-label="切换为 PDF 预览"]').trigger('click')
    expect(renderer.props('bitmap')).toBe(false)
    expect(wrapper.get('.document-preview-surface').element).toBe(surface)
    wrapper.unmount()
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
    expect(wrapper.text()).toContain('切换为图片预览')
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
    const wrapper = mount(ExpenseItemsCard, {
      props: { mobile },
      global: {
        plugins: [pinia, ElementPlus],
        stubs: {
          ClientPdfPreview: {
            props: ['bitmap'],
            emits: ['failed'],
            template: '<button data-testid="client-pdf-preview" @click="$emit(\'failed\', \'unsupported\')" />',
          },
        },
      },
    })
    await flushPromises()

    const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
    await row.get('[aria-label="预览票据 发票.pdf"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-testid="client-pdf-preview"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[aria-label="切换为 PDF 预览"]').exists()).toBe(true)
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
    expect(wrapper.get('.document-preview-surface').text()).not.toContain('旧预览失败')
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
    const retry = deferred<Blob>()
    vi.mocked(getReimbursementFileContent)
      .mockRejectedValueOnce({ isAxiosError: true, response: { data: {
        error: { message: '材料暂时无法读取，请重试' }, requestId: 'synthetic-preview-id',
      } } })
      .mockReturnValueOnce(retry.promise)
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
    const surface = wrapper.get('.document-preview-surface').element
    const zoom = wrapper.get('button[aria-label="放大预览"]')
    expect(zoom.attributes('disabled')).toBeDefined()
    expect(wrapper.find('.receipt-preview-help').exists()).toBe(false)
    const retryButton = alert.get('.el-alert__description button')
    await retryButton.trigger('click')
    expect(retryButton.attributes('aria-busy')).toBe('true')
    expect(wrapper.get('.document-preview-surface').element).toBe(surface)
    retry.resolve(new Blob(['fixture'], { type: 'image/png' }))
    await flushPromises()
    expect(wrapper.get('[data-testid="receipt-preview-page"]').attributes('src')).toBe('blob:retry-preview')
    expect(wrapper.find('.receipt-preview-error').exists()).toBe(false)
    expect(wrapper.get('.document-preview-surface').element).toBe(surface)
    expect(zoom.attributes('disabled')).toBeUndefined()
    expect(getReimbursementFileContent).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it.each([
    { presentation: 'desktop', mobile: false, selector: '.expense-table-row' },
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
      const rows = wrapper.findAll(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
        const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
    { kind: 'travel', mobile: false, selector: '.expense-table-row' },
    { kind: 'travel', mobile: true, selector: '.expense-mobile-card' },
    { kind: 'general', mobile: false, selector: '.expense-table-row' },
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
    { mobile: false, selector: '.expense-table-row' },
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
    { presentation: 'desktop', mobile: false, selector: '.expense-table-row' },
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
    expect(wrapper.find('.expense-table').exists()).toBe(false)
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
    expect(heading.text()).toContain('已计入费用')
    const row = wrapper.get('.expense-table-row')
    expect(row.get('.expense-summary-cell').text()).toContain('¥60.00')
    expect(row.get('.expense-summary-cell').text()).toContain('1 张')
    const table = wrapper.get('table.expense-table')
    expect(table.findAll('thead th[scope="col"]').map(header => header.text()))
      .toEqual(['类型', '日期', '说明', '金额 / 张数', '操作'])
    expect(row.findAll('td')).toHaveLength(5)
    expect(row.get('td.expense-actions-cell').find('.expense-desktop-actions').exists()).toBe(true)
    expect(row.get('.expense-desktop-actions').text()).not.toContain('重试识别')
    expect(row.get('.expense-item-card__description').text()).toContain('打车发票.pdf 的行程')
    const materials = row.get('.expense-item-card__materials--desktop')
    expect(materials.text()).toContain('来源票据')
    expect(materials.text()).toContain('行程单')
    expect(heading.element.nextElementSibling).toBe(wrapper.get('.expense-table').element)
    wrapper.unmount()
  })

  it.each([
    { mobile: false, selector: '.expense-table-row' },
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
    const secondRow = wrapper.findAll('.expense-table-row').find((row) => row.text().includes('发票二.pdf'))!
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
})
