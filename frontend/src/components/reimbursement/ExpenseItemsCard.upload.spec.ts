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
} from './ExpenseItemsCard.test-support'
import { shortNotice } from '@/utils/shortNotice'
import ElementPlus, { ElMessageBox } from 'element-plus'
import { nextTick } from 'vue'
import { useMaterialOperations } from './materials/useMaterialOperations'
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import {
  deleteReimbursementDraftFile,
  clearReimbursementDraftFiles,
  getReimbursementDraft,
  getReimbursementFileContent,
  listReimbursementDraftFiles,
  recognizeReimbursementDraftFile,
  updateReimbursementDraftFile,
  uploadReimbursementDraftFile,
} from '@/api/reimbursements'
import { ReportedApiError } from '@/api/errors'
import ActionableAlert from '@/components/ActionableAlert.vue'
import { useExpenseStore } from '@/stores/expense'
import { useAuthStore } from '@/stores/auth'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { deferred } from '@/tests/deferred'
import type { ItineraryOcrResult } from '@/types/receipts'
import { receiptOcrResult } from '@/types/reimbursements'
import type { ReimbursementDraft, ReimbursementDraftFile } from '@/types/reimbursements'
import ExpenseItemsCard from './ExpenseItemsCard.vue'

describe('ExpenseItemsCard durable files', () => {
  setupExpenseItemsCardTest()

  it.each([false, true])('reads OCR evidence once after a batch (mobile=%s)', async (mobile) => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const match = vi.spyOn(useExpenseStore(), 'matchDraftItineraries').mockReturnValue(0)
    let operations!: ReturnType<typeof useMaterialOperations>
    const wrapper = mount({
      setup() {
        operations = useMaterialOperations({ mobile, readonly: false, submitted: false, saveError: '' })
        return () => null
      },
    }, { global: { plugins: [pinia] } })
    const scope = operations.beginDurableOperation()!
    operations.startBatch(scope)
    match.mockClear()
    const read = vi.fn(() => 'rail_fare')
    for (const id of ['first', 'second', 'third']) {
      const file = recognizedFile(id, id + '.png')
      Object.defineProperty(file.ocrResult, 'categoryId', { get: read, enumerable: true })
      drafts.files.push(file)
      await nextTick()
    }
    expect(read).not.toHaveBeenCalled()
    expect(match).not.toHaveBeenCalled()
    operations.finishBatch(scope)
    operations.finishDurableOperation(scope)
    await nextTick()
    expect(read).toHaveBeenCalledTimes(3)
    expect(match).toHaveBeenCalledExactlyOnceWith(drafts.files)
    wrapper.unmount()
  })

  const proofCases = [
    { kind: 'payment_proof', label: '付款凭证', field: 'paymentProofFileIds', category: 'other' },
    { kind: 'hotel_bill', label: '住宿明细', field: 'hotelBillFileIds', category: 'lodging' },
    { kind: 'waybill', label: '运单明细', field: 'waybillFileIds', category: 'employee_welfare' },
  ] as const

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

  it.each([
    { mobile: false, drop: false }, { mobile: false, drop: true }, { mobile: true, drop: false },
  ])('rejects oversized main uploads individually and processes the limit-sized file, mobile=$mobile drop=$drop', async ({ mobile, drop }) => {
    const expense = useExpenseStore()
    expense.setReceiptUploadLimits({ ...expense.receiptUploadLimits, maxFileBytes: 7 })
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const valid = serverFile('valid', '刚好达标.pdf', 'ATTACHMENT_ONLY')
    const files = [new File(['8 bytes!'], '过大.png'), new File(['7 bytes'], valid.name), new File(['9 bytes!!'], '过大.pdf')]
    const pending = deferred<Awaited<ReturnType<typeof uploadReimbursementDraftFile>>>()
    vi.mocked(uploadReimbursementDraftFile).mockReturnValueOnce(pending.promise)
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValueOnce({
      draftId: 'draft-1', revision: 2, file: { ...valid, ocrStatus: 'COMPLETE' },
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, attachTo: document.body, global: { plugins: [pinia, ElementPlus] } })
    try {
      if (drop) await wrapper.get('.reimbursement-card').trigger('drop', { dataTransfer: { types: ['Files'], files } })
      else await selectFiles(wrapper, 'durable-expense-input', files)
      await flushPromises()
      const batch = wrapper.get('[data-testid="batch-progress"]')
      expect(batch.get('[data-stage="upload"] strong').text()).toBe('0/1')
      expect(batch.get('[data-stage="recognition"] strong').text()).toBe('0/1')
      expect(wrapper.get('.receipt-operation-status').text()).toBe('正在上传本批 1 个文件')
      pending.resolve({ draftId: 'draft-1', revision: 2, file: valid })
      await flushPromises()
      expect(vi.mocked(uploadReimbursementDraftFile).mock.calls.map(([, , file]) => file.name)).toEqual([valid.name])
      expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
      expect(batch.get('[data-testid="batch-outcome"]').text()).toContain('1 份已完成 · 2 份待处理')
      const rejected = batch.findAll('.batch-file--upload-failed')
      expect(rejected.map(row => row.get('.batch-progress-name').text())).toEqual(['过大.png', '过大.pdf'])
      for (const row of rejected) {
        expect(row.text()).toContain('超过 7 B，请选择较小的文件')
        expect(row.get('.el-tag').text()).toBe('未上传')
        expect(row.find('[data-batch-retry]').exists()).toBe(false)
        const remove = row.get<HTMLButtonElement>('button')
        remove.element.focus()
        await remove.trigger('click')
        await flushPromises()
      }
      expect(document.activeElement).toBe(batch.get('[data-testid="batch-file"]').element)
      expect(drafts.files.map(file => file.id)).toEqual([valid.id])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps an entirely oversized batch local until removal, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.setReceiptUploadLimits({ ...expense.receiptUploadLimits, maxFileBytes: 3 })
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const start = vi.spyOn(drafts, 'beginFilePipeline')
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await selectFiles(wrapper, 'durable-expense-input', [new File(['long'], '超限.pdf')])
      await flushPromises()
      const batch = wrapper.get('[data-testid="batch-progress"]')
      expect(batch.get('[data-testid="batch-file"]').text()).toContain('超过 3 B')
      expect(batch.find('[data-testid="batch-lane-counts"]').exists()).toBe(false)
      expect(start).not.toHaveBeenCalled()
      expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
      expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
      expect(getReimbursementDraft).not.toHaveBeenCalled()
      expect(listReimbursementDraftFiles).not.toHaveBeenCalled()
      const state = wrapper.vm as unknown as { hasUnpersistedFailedUploads: boolean }
      expect(state.hasUnpersistedFailedUploads).toBe(true)
      await batch.get('.el-button--danger').trigger('click')
      expect(state.hasUnpersistedFailedUploads).toBe(false)
    } finally { wrapper.unmount() }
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
    const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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

  it.each([false, true].flatMap(mobile => ['classification', 'itinerary'].map(evidence => ({ mobile, evidence }))))(
    'keeps a multi-page PDF usable as proof but disables expense generation, mobile=$mobile evidence=$evidence', async ({ mobile, evidence }) => {
      const drafts = useReimbursementDraftStore()
      drafts.currentDraft = draft()
      const file = evidence === 'classification'
        ? serverFile('proof', '多页付款证明.pdf', 'ATTACHMENT_ONLY', {
            attachmentKind: 'payment_proof',
            materialClassification: { status: 'confirmed', kind: 'payment_proof', reason: null, pageCount: 3 },
          })
        : recognizedItinerary('proof')
      if (file.ocrResult) Object.assign(file.ocrResult, { pageCount: 2, processedPageCount: 2 })
      drafts.files = [file]
      const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
      try {
        const row = wrapper.get('[data-material-file-id="proof"]')
        expect(row.text()).toContain('关联费用')
        expect(row.text()).not.toContain('需拆分')
        await row.get('[data-testid="edit-reimbursement-material"]').trigger('click')
        const dialog = materialEditor(wrapper)
        const select = dialog.getComponent({ name: 'ElSelect' })
        expect(select.props('modelValue')).toBe(file.attachmentKind)
        const options = select.findAllComponents({ name: 'ElOption' })
        expect(options.filter(option => option.props('disabled')).map(option => option.props('value'))).toEqual(['expense'])
        const input = select.get('input[role="combobox"]')
        expect(dialog.get(`[id="${input.attributes('aria-describedby')}"]`).text()).toContain('单页')
        expect(input.attributes('aria-invalid')).not.toBe('true')
        select.vm.$emit('update:modelValue', 'expense')
        await dialog.get('form').trigger('submit')
        expect(updateReimbursementDraftFile).not.toHaveBeenCalled()
        select.vm.$emit('update:modelValue', 'other')
        vi.mocked(updateReimbursementDraftFile).mockResolvedValueOnce({
          draftId: 'draft-1', revision: 2, file: { ...file, attachmentKind: 'other', ocrResult: null,
            materialClassification: { status: 'confirmed', kind: 'other', reason: null, pageCount: 2 } },
        })
        await dialog.get('form').trigger('submit')
        await flushPromises()
        expect(drafts.files[0]?.attachmentKind).toBe('other')
        expect(recognizeReimbursementDraftFile).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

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
    await wrapper.find('.expense-table-row').get('[data-testid="edit-reimbursement-material"]').trigger('click')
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
      const headerUpload = wrapper.get(mobile ? '.mobile-upload-button' : '.receipt-upload-button')
      expect(headerUpload.attributes()).toHaveProperty('disabled')
      expect(headerUpload.attributes('aria-describedby')).toBe(wrapper.get('.action-help').attributes('id'))
      expect(wrapper.get('.action-help').text()).toBe('本次报销已达到 1 个附件上限')
      expectDisabledReason('proof-picker-upload')
      expect(picker.text()).not.toContain('请先上传')
      await picker.findAll('button').find(button => button.text() === '取消')!.trigger('click')
      await wrapper.get('[data-testid="edit-expense-item"]').trigger('click')
      expectDisabledReason('manual-receipt-upload')
      expectDisabledReason('editor-itinerary-upload')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('uses the last manual receipt slot for a valid file in a mixed batch, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'office', name: '办公费', order: 1, manualSelectable: true }]
    expense.setReceiptUploadLimits({ ...expense.receiptUploadLimits, maxFileBytes: 7 })
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    drafts.files = Array.from({ length: 99 }, (_, i) => serverFile(`receipt-${i}`, `票据${i}.png`, 'ATTACHMENT_ONLY'))
    const ids = drafts.files.map(file => file.id)
    const receipt = serverFile('valid', '合规.png', 'ATTACHMENT_ONLY')
    vi.mocked(uploadReimbursementDraftFile).mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file: receipt })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      await wrapper.findAll('button').find(button => button.text() === '手动添加')!.trigger('click')
      const selector = wrapper.findComponent({ name: 'ExpenseFileSelect' })
      selector.vm.$emit('update:modelValue', ids)
      await flushPromises()
      await wrapper.get('[data-testid="manual-receipt-upload"]').trigger('click')
      await selectFiles(wrapper, 'manual-receipt-input', [
        new File(['12345678'], '过大.png'), new File(['1234567'], receipt.name), new File(['123'], '超额.png'),
      ])
      await flushPromises()
      expect(vi.mocked(uploadReimbursementDraftFile).mock.calls.map(([, , file]) => file.name)).toEqual([receipt.name])
      expect(selector.props('modelValue')).toEqual([...ids, receipt.id])
      expect(wrapper.get('.editor-upload-rejection').text()).toContain('过大.png')
      expect(wrapper.get('[aria-label="本批票据上传结果"]').text()).toContain('超出关联上限 1 份')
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
      const nextUpload = deferred<void>()
      const retryUpload = deferred<void>()
      const upload = vi.spyOn(drafts, 'uploadFile').mockRejectedValueOnce(new Error('合成网络中断'))
        .mockImplementationOnce(async () => {
          await nextUpload.promise
          drafts.files.push(added)
          return { draftId: 'draft-1', revision: 2, file: added }
        })
        .mockImplementationOnce(async () => {
          await retryUpload.promise
          drafts.files.push(retried)
          return { draftId: 'draft-1', revision: 3, file: retried }
        })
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
        } else await selectFiles(wrapper, 'durable-expense-input', [new File(['second'], added.name, { type: 'application/pdf' })])
        await flushPromises()
        const batch = wrapper.get('[data-testid="batch-progress"]')
        expect(batch.get('.batch-progress-summary').text()).toBe('共 1 份')
        expect(batch.get('[data-stage="upload"] strong').text()).toBe('0/1')
        expect(wrapper.get('.receipt-operation-status').text()).toBe('正在上传本批 1 个文件')
        nextUpload.resolve()
        await flushPromises()
        if (next === 'proof') await proofPicker(wrapper).findAll('button').find(button => button.text() === '取消')!.trigger('click')
        const state = wrapper.vm as unknown as { hasUnpersistedFailedUploads: boolean }
        expect(state.hasUnpersistedFailedUploads).toBe(true)
        const failedRow = wrapper.findAll('[data-testid="batch-file"]').find(row => row.text().includes(failed.name))!
        expect(failedRow.text()).toContain('合成网络中断')
        expect(failedRow.get('.el-button--danger').attributes('disabled')).toBeUndefined()
        expect(drafts.files.map(file => file.id)).toEqual([added.id])
        await failedRow.findAll('button').find(button => button.text() === '重试上传')!.trigger('click'); await flushPromises()
        expect(batch.get('[data-stage="upload"] strong').text()).toBe('0/1')
        expect(batch.find('[data-stage="recognition"]').exists()).toBe(false)
        expect(wrapper.get('.receipt-operation-status').text()).toBe('正在上传本批 1 个文件')
        retryUpload.resolve()
        await flushPromises()
        expect(batch.get('[data-stage="upload"] strong').text()).toBe('2 份')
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

  it.each([false, true])('keeps a server storage limit failure actionable and retryable, mobile=%s', async mobile => {
    const expense = useExpenseStore()
    expense.setReceiptUploadLimits({ ...expense.receiptUploadLimits, maxSessionBytes: 30 * 1024 * 1024 })
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const file = serverFile('proof', '材料.pdf', 'ATTACHMENT_ONLY')
    vi.mocked(getReimbursementDraft).mockResolvedValue(draft())
    vi.mocked(uploadReimbursementDraftFile)
      .mockRejectedValueOnce(new ReportedApiError('REIMBURSEMENT_DRAFT_STORAGE_LIMIT', '当前报销的文件总量超过限制', 'synthetic-limit'))
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, file })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValueOnce({
      draftId: 'draft-1', revision: 2, file: { ...file, ocrStatus: 'COMPLETE' },
    })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      const local = new File(['7 bytes'], file.name)
      await selectFiles(wrapper, 'durable-expense-input', [local])
      await flushPromises()
      const row = wrapper.get('[data-testid="batch-file"]')
      expect(row.text()).toContain('30 MiB')
      expect(row.text()).toContain('删除')
      expect(row.text()).toContain('移除')
      expect(wrapper.text()).not.toContain('synthetic-limit')
      expect(wrapper.text()).not.toContain('当前报销的文件总量超过限制')
      await row.get('[data-batch-retry]').trigger('click')
      await flushPromises()
      expect(vi.mocked(uploadReimbursementDraftFile).mock.calls.map(([, , source]) => source)).toEqual([local, local])
      expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
      expect(row.get('.el-tag').text()).toBe('已完成')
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
      .mockRejectedValueOnce(new ReportedApiError('UNSUPPORTED_FILE', '文件格式不支持', 'synthetic-unsupported-format'))
      .mockRejectedValueOnce(new ReportedApiError('FILE_UPLOAD_TIMEOUT', '合成网络超时', 'synthetic-upload-timeout'))
      .mockRejectedValueOnce(new ReportedApiError('INVALID_IMAGE', '图片解码失败', 'synthetic-rejected-last'))
    vi.spyOn(drafts, 'finishFilePipeline').mockResolvedValue(true)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, attachTo: document.body, global: { plugins: [pinia, ElementPlus] } })
    try {
      await selectFiles(wrapper, 'durable-expense-input', [
        new File(['fixture'], '合成材料.zip', { type: 'application/zip' }),
        ...['超时.png', '末张损坏.png'].map(name => new File(['fixture'], name, { type: 'image/png' })),
      ])
      await flushPromises()
      const rows = () => wrapper.findAll('[data-testid="batch-file"]')
      const [unsupported, timedOut, invalid] = rows()
      expect(unsupported!.get('.el-tag').text()).toBe('未上传')
      expect(unsupported!.text()).toContain('格式不支持，请选择 JPG、PNG 或 PDF 文件')
      expect(unsupported!.find('.request-reference').exists()).toBe(false)
      expect(unsupported!.find('[data-batch-retry]').exists()).toBe(false)
      expect(timedOut!.get('.request-reference').text()).toContain('synthetic-upload-timeout')
      expect(timedOut!.find('[aria-label="复制请求编号"]').exists()).toBe(true)
      expect(invalid!.get('.request-reference').text()).toContain('synthetic-rejected-last')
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
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
      const attached = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row').get('.expense-material-file')
      expect(attached.text()).toContain(reason)
      expect(attached.findAll('button').filter(button => button.text() === '重新识别')).toHaveLength(1)
      // The batch can only return to pending after the final link is removed.
      expense.items.push({ ...expense.items[0]!, id: 'second-stay', hotelBillFileIds: [file.id] })
      expense.items[0]!.hotelBillFileIds = []
      await flushPromises()
      expect(batch.text()).toContain('已关联费用')
      expect(wrapper.find('[data-material-file-id="hotel-1"].receipt-row').exists()).toBe(false)
      expense.items[1]!.hotelBillFileIds = []
      await flushPromises()
      expect(batch.get('[data-batch-review]').text()).toBe('去处理')
      expect(batch.text()).toContain('1 份待处理')
      expect(wrapper.get('[data-material-file-id="hotel-1"]').text()).toContain('关联费用')
      expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
      expect(recognizeReimbursementDraftFile).toHaveBeenCalledOnce()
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
      const linked = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row').get('[data-testid="hotel-bill-attached"]')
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
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
    await wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row').findAll('button')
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
    await wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row').findAll('button')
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
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
      await preview.get('.el-dialog__headerbtn').trigger('click')
      preview.vm.$emit('close')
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
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({
      draftId: 'draft-1', revision: order === 'invoice_first' ? 3 : 2, file: fileToUpload,
    })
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
      const sourceRow = wrapper.findAll(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
      const container = wrapper.findAll(mobile ? '.expense-mobile-card' : '.expense-table-row')[0]!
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
        : wrapper.findAll(mobile ? '.expense-mobile-card' : '.expense-table-row').find(row => row.text().includes(source.name))!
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

  it.each([false, true])('does not mistake a prior successful deletion for a concurrent edit, mobile=%s', async mobile => {
    const drafts = useReimbursementDraftStore()
    const expense = useExpenseStore()
    const source = recognizedFile('source', '合成原票.pdf')
    const other = serverFile('other', '附件.pdf', 'ATTACHMENT_ONLY')
    drafts.files = [source, other]
    drafts.currentDraft = draft()
    expense.upsertDraftOcrItem(source)
    drafts.currentDraft.input.items = expense.buildDraftExpenseItems()
    vi.mocked(deleteReimbursementDraftFile)
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 2, deletedFileId: source.id })
      .mockRejectedValueOnce(new Error('合成连接中断'))
    vi.mocked(getReimbursementDraft).mockResolvedValueOnce(draft(2))
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({ draftId: 'draft-1', revision: 2, items: [other] })
    vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
    try {
      const row = wrapper.get(mobile ? '.expense-mobile-card' : '.expense-table-row')
      await row.findAll('button').find(button => button.text() === '删除')!.trigger('click')
      await flushPromises()
      await wrapper.get('[data-material-file-id="other"] .receipt-action--delete').trigger('click')
      await flushPromises()
      expect(deleteReimbursementDraftFile).toHaveBeenCalledTimes(2)
      expect(getReimbursementDraft).toHaveBeenCalledOnce()
      expect(drafts.files).toEqual([other])
      expect(drafts.revisionConflict).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('changes an existing material purpose, clears incompatible proof links and recognizes without reupload, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const source = taxiInvoice()
    const proof = recognizedItinerary()
    drafts.files = [source, { ...proof, attachmentKind: 'payment_proof', ocrResult: null }]
    expense.upsertDraftOcrItem(source)
    expense.items[0]!.paymentProofFileIds = [proof.id]
    drafts.currentDraft.input.items = expense.buildDraftExpenseItems()
    vi.mocked(updateReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 2, file: { ...proof, ocrResult: null } })
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValue({ draftId: 'draft-1', revision: 3, file: proof })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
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
    expect(drafts.currentDraft.input.items[0]?.paymentProofFileIds).toEqual([])
    expect(expense.items).toHaveLength(1)
    wrapper.unmount()
  })

  it('pipelines automatic classification while explicit payment proofs upload without OCR', async () => {
    const expense = useExpenseStore()
    expense.categories = [
      { id: 'local_transport', name: '市内交通', order: 1, manualSelectable: true },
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
          { attachmentKind: options?.attachmentKind ?? 'other' },
        ),
      }),
    )
    vi.mocked(recognizeReimbursementDraftFile).mockImplementation(
      async (_draftId, fileId, input) => {
        const uploaded = drafts.files.find((file) => file.id === fileId)!
        const file = recognizedFile(fileId, uploaded.name, '600.00')
        Object.assign(file.ocrResult, { categoryId: 'local_transport', categoryName: '市内交通', type: 'ride_hailing' })
        return { draftId: 'draft-1', revision: input.expectedRevision, file }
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
    await openProofPicker(wrapper)
    await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
    await selectFiles(wrapper, 'durable-payment-proof-input', [
      new File(['c'], '付款凭证.pdf', { type: 'application/pdf' }),
    ])
    await flushPromises()

    expect(vi.mocked(uploadReimbursementDraftFile).mock.calls.map((call) => [
      call[1], call[2].name, call[3]?.role,
    ])).toEqual([
      [1, '发票一.pdf', 'ATTACHMENT_ONLY'],
      [2, '发票二.jpg', 'ATTACHMENT_ONLY'],
      [3, '付款凭证.pdf', 'ATTACHMENT_ONLY'],
    ])
    expect(vi.mocked(recognizeReimbursementDraftFile).mock.calls.map((call) => [
      call[1], call[2].expectedRevision,
    ])).toEqual([
      ['file-1', 2],
      ['file-2', 3],
    ])
    expect(expense.items.map((item) => item.id)).toEqual(['ocr-file-1', 'ocr-file-2'])
    expect(drafts.currentDraft?.revision).toBe(4)
    expect(wrapper.text()).toContain('付款凭证.pdf')
    expect(drafts.files.find(file => file.id === 'file-3')?.attachmentKind).toBe('payment_proof')
    expect(wrapper.text()).toContain('发票一.pdf 的行程')
    expect(wrapper.find('[aria-label="预览票据 发票一.pdf"]').exists()).toBe(true)
    expect(wrapper.findAll('.receipt-row').some((row) => row.text().includes('发票一.pdf'))).toBe(false)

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
      .mockResolvedValueOnce({ draftId: 'draft-1', revision: 3, file: recognizedFile('file-1', '第一张.pdf') })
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
    recognition.resolve({ draftId: 'draft-1', revision: 3, file: recognizedFile('file-2', '第二张.pdf') })
    await flushPromises()
    expect(expense.items).toHaveLength(2)
    expect(wrapper.get('[data-testid="batch-progress"]').text()).toContain('2 份已完成')
    expect(wrapper.findAll('[data-testid="batch-file"]').map(row => row.element)).toEqual(placeholders)
    expect(wrapper.get('[data-testid="batch-progress"]').text()).toContain('第一张.pdf')
    expect(calculate).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('hides subsidy-only guidance during a first upload and after failure, mobile=%s', async mobile => {
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    const upload = deferred<never>()
    vi.mocked(uploadReimbursementDraftFile).mockReturnValueOnce(upload.promise)
    const wrapper = mount(ExpenseItemsCard, { props: { mobile, hasValidSubsidy: true }, global: { plugins: [pinia, ElementPlus] } })
    try {
      expect(wrapper.text()).toContain('仅报补助')
      await selectFiles(wrapper, 'durable-expense-input', [new File(['pdf'], '合成材料.pdf', { type: 'application/pdf' })])
      await flushPromises()
      expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
      expect(wrapper.text()).not.toContain('仅报补助')
      upload.reject(new Error('本次上传失败'))
      await flushPromises()
      expect(wrapper.get('[data-testid="batch-progress"]').text()).toContain('本次上传失败')
      expect(wrapper.text()).not.toContain('仅报补助')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('continues the batch after individual upload and OCR failures without replaying either request, mobile=%s', async (mobile) => {
    const expense = useExpenseStore()
    expense.categories = [{ id: 'rail_fare', name: '火车票', order: 1, manualSelectable: true }]
    const drafts = useReimbursementDraftStore()
    drafts.currentDraft = draft()
    let revision = 1
    let failedUploadAttempts = 0
    const lastRecognition = deferred<void>()
    const retryRecognition = deferred<void>()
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
      if (uploaded.name === '成功二.pdf') await lastRecognition.promise
      if (uploaded.name === '上传失败.pdf') await retryRecognition.promise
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
    const batch = wrapper.get('[data-testid="batch-progress"]')
    expect(batch.get('[data-stage="upload"] strong').text()).toBe('3/4')
    expect(batch.get('[data-stage="recognition"] strong').text()).toBe('1/3')
    lastRecognition.resolve()
    await flushPromises()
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
    expect(batch.get('[data-stage="upload"] strong').text()).toBe('1/1')
    expect(batch.get('[data-stage="recognition"] strong').text()).toBe('0/1')
    retryRecognition.resolve()
    await flushPromises()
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
      expect(wrapper.find('[data-stage="recognition"]').exists()).toBe(false)

      const row = wrapper.get('[data-material-file-id="payment-1"]')
      await row.findAll('button').find(button => button.text() === '编辑')!.trigger('click')
      const editor = materialEditor(wrapper)
      editor.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', 'itinerary')
      const recognition = deferred<Awaited<ReturnType<typeof recognizeReimbursementDraftFile>>>()
      vi.mocked(recognizeReimbursementDraftFile).mockReturnValueOnce(recognition.promise)
      await editor.findAll('button').find(button => button.text() === '保存')!.trigger('click')
      await flushPromises()
      expect(progress()).toBe('0/1')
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
    const expenseRow = mobile ? '.expense-mobile-card' : '.expense-table-row'
    const layout = action === 'retryRunning' ? vi.spyOn(HTMLElement.prototype, 'getClientRects')
      .mockImplementation(function (this: HTMLElement) {
        if (this.matches(`${expenseRow} [data-expense-focus-id]`)) return { length: 1 } as DOMRectList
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
          const edit = wrapper.get(`${expenseRow} [data-testid="edit-expense-item"]`)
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
    expect(wrapper.findAll('.expense-table-row')).toHaveLength(3)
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
    vi.mocked(recognizeReimbursementDraftFile).mockResolvedValueOnce({
      draftId: 'draft-1', revision: 10,
      file: serverFile('file-2', '补充材料.pdf', 'ATTACHMENT_ONLY', { ocrStatus: 'COMPLETE' }),
    })
    await selectFiles(wrapper, 'durable-expense-input', [
      new File(['a'], '补充材料.pdf', { type: 'application/pdf' }),
    ])
    await flushPromises()
    expect(uploadReimbursementDraftFile).toHaveBeenCalledWith(
      'draft-1',
      9,
      expect.objectContaining({ name: '补充材料.pdf' }),
      expect.objectContaining({ role: 'ATTACHMENT_ONLY', autoClassify: true }),
    )
    expect(wrapper.text()).toContain('其他材料')

    drafts.currentDraft!.status = 'REVIEW_READY'
    const sourceRow = wrapper.findAll('.expense-table-row').find((row) =>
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
      for (const input of wrapper.findAll('input[type="file"]')) expect(input.attributes('disabled')).toBeDefined()

      await flushPromises()
      const sourceRow = wrapper.findAll('.expense-table-row').find((row) =>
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
    for (const input of wrapper.findAll('input[type="file"]')) expect(input.attributes('disabled')).toBeDefined()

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

  it.each([false, true])('clears uploaded materials after one confirmation and preserves manual expenses and form data, mobile=%s', async (mobile) => {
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
    drafts.currentDraft.input.items = expense.buildDraftExpenseItems()
    const expected = JSON.parse(JSON.stringify(drafts.currentDraft)) as ReimbursementDraft
    expected.revision = 9
    expected.input.items = expected.input.items.filter(item => !item.sourceFileId)
      .map(item => ({ ...item, itineraryFileIds: [], paymentProofFileIds: [] }))
    const recalculate = vi.spyOn(expense, 'refreshCalculations').mockResolvedValue()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    vi.mocked(clearReimbursementDraftFiles).mockResolvedValue({ draftId: 'draft-1', deletedFileIds: ['file-1', 'file-2', 'file-3'], revision: 9 })
    const wrapper = mount(ExpenseItemsCard, { props: { mobile }, global: { plugins: [pinia, ElementPlus] } })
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
    expect(drafts.currentDraft).toEqual(expected)
    expect(drafts.processingFiles).toBe(false)
    expect(recalculate).not.toHaveBeenCalled() // The workspace schedules one calculation after removal.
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
      const rows = wrapper.findAll(mobile ? '.expense-mobile-card' : '.expense-table-row')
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
    const retry = wrapper.find('.expense-table-row').findAll('button').find((button) => button.text().trim() === '重试识别')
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
