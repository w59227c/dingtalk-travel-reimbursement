import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { diagnoseReceipt, type ReceiptDiagnostic } from '@/api/receiptDiagnostics'
import { useAuthStore } from '@/stores/auth'
import { useExpenseStore } from '@/stores/expense'
import ReceiptDiagnosticsCard from './ReceiptDiagnosticsCard.vue'

vi.mock('@/api/receiptDiagnostics', () => ({ diagnoseReceipt: vi.fn() }))
enableAutoUnmount(afterEach)

const report: ReceiptDiagnostic = {
  requestId: 'test-request', keywordRuleCount: 10,
  recognition: {
    categoryName: '办公费', amount: '12.30', date: '2026-09-03',
    _materialClassification: { kind: 'expense', reason: '识别到发票结构', pageCount: 1 },
    diagnostic: {
      recognizedText: '<script>合成文具</script>', recognizedTextTruncated: false,
      sources: ['paddle'], complete: true, parser: 'GenericInvoiceParser', policy: 'keyword_match',
      matchedRules: [{ keyword: '合成文具', category: 'office', categoryName: '办公费', transportType: null }],
      classificationText: '合成文具', parserScores: [{ parser: 'GenericInvoiceParser', score: 0.8 }],
    },
  },
}

describe.each([false, true])('receipt diagnostic card mobile=%s', (mobile) => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.mocked(diagnoseReceipt).mockResolvedValue(report)
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() }))
  })
  afterEach(() => vi.unstubAllGlobals())
  function card() { return mount(ReceiptDiagnosticsCard, { props: { mobile }, global: { plugins: [ElementPlus] } }) }
  async function choose(wrapper: ReturnType<typeof card>, name = 'synthetic.png', content = 'test') {
    const picker = wrapper.get<HTMLInputElement>('input[type=file]')
    Object.defineProperty(picker.element, 'files', { value: [new File([content], name)], configurable: true })
    await picker.trigger('change')
  }

  it('rejects oversized images before preview or diagnosis and accepts files at the configured limit', async () => {
    const expense = useExpenseStore()
    expense.setReceiptUploadLimits({ ...expense.receiptUploadLimits, maxFileBytes: 4 })
    const wrapper = card()
    await choose(wrapper, '过大.png', 'large')
    expect(wrapper.get('[role="alert"]').text()).toContain('超过 4 B，请选择较小的文件')
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    await wrapper.get('form').trigger('submit')
    expect(diagnoseReceipt).not.toHaveBeenCalled()
    await choose(wrapper)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(URL.createObjectURL).toHaveBeenCalledOnce()
    await wrapper.get('form').trigger('submit')
    expect(diagnoseReceipt).toHaveBeenCalledOnce()
  })

  it('opens the native file picker from the styled button and displays the selected filename', async () => {
    const wrapper = card()
    const picker = wrapper.get<HTMLInputElement>('input[type=file]')
    const open = vi.spyOn(picker.element, 'click')
    const button = wrapper.get('[aria-label="选择诊断票据"]')
    const upload = wrapper.get('.receipt-diagnostic-upload')
    const help = '支持 JPG、PNG 或单页 PDF，每次一张。'
    expect(picker.element.hidden).toBe(true)
    expect(button.element.tagName).toBe('BUTTON')
    expect(button.attributes('type')).toBe('button')
    expect(button.text()).toBe('选择票据')
    expect(upload.get('[role="status"]').text()).toBe(help)
    expect(upload.classes().includes('receipt-diagnostic-upload--mobile')).toBe(mobile)
    await button.trigger('click')
    expect(open).toHaveBeenCalledOnce()
    expect(diagnoseReceipt).not.toHaveBeenCalled()
    const filename = 'synthetic-receipt-with-a-long-filename.png'
    await choose(wrapper, filename)
    expect(upload.get('[role="status"]').text()).toBe(filename)
    expect(button.text()).toBe('更换票据')
    await wrapper.findAll('button').find((item) => item.text() === '清空')!.trigger('click')
    expect(upload.get('[role="status"]').text()).toBe(help)
    expect(button.text()).toBe('选择票据')
  })

  it('shows escaped OCR text, matching evidence and actual classification on explicit request', async () => {
    const wrapper = card()
    await choose(wrapper)
    expect(wrapper.find('input[type="number"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('参考年份')
    expect(diagnoseReceipt).not.toHaveBeenCalled()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(diagnoseReceipt).toHaveBeenCalledWith(expect.any(File), expect.any(AbortSignal))
    const rawButton = wrapper.findAll('[aria-expanded]').find(item => item.text() === '识别原文')!
    expect(rawButton.attributes('aria-expanded')).toBe('false')
    await rawButton.trigger('click')
    expect(rawButton.attributes('aria-expanded')).toBe('true')
    expect(wrapper.get('[aria-label="诊断识别原文"]').text()).toBe('<script>合成文具</script>')
    expect(wrapper.find('script').exists()).toBe(false)
    expect(wrapper.text()).toContain('“合成文具” → 办公费')
    expect(wrapper.text()).toContain('通用发票匹配到一个费用类别')
    expect(wrapper.text()).not.toContain('专用规则决定的类别')
    expect(wrapper.text()).toContain('票据分类关键词')
    expect(wrapper.get('[aria-label="诊断分类输入文字"]').text()).toBe('合成文具')
    await wrapper.findAll('button').find((button) => button.text() === '清空')!.trigger('click')
    expect(wrapper.find('[aria-label="票据诊断结果"]').exists()).toBe(false)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test')
  })

  it('shows the recognized waybill purpose even without an expense category', async () => {
    vi.mocked(diagnoseReceipt).mockResolvedValueOnce({ ...report, recognition: {
      diagnostic: report.recognition.diagnostic,
      _materialClassification: { kind: 'waybill', reason: null, pageCount: 1 },
    } })
    const wrapper = card()
    await choose(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('识别用途：运单明细')
  })

  it('rejects invalid input and reports errors without a false empty result', async () => {
    const wrapper = card()
    await wrapper.get('form').trigger('submit')
    expect(wrapper.text()).toContain('请先选择一张票据')
    await choose(wrapper, 'test.txt')
    expect(wrapper.text()).toContain('请选择 JPG、PNG 或单页 PDF')
    await choose(wrapper)
    expect(diagnoseReceipt).not.toHaveBeenCalled()
    vi.mocked(diagnoseReceipt).mockRejectedValueOnce(Object.assign(new Error('合成诊断超时'), {
      isAxiosError: true, response: { status: 504, data: {
        requestId: 'synthetic-diagnostics-timeout',
        error: { message: '票据诊断读取超时，请重试' },
      } },
    }))
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    const alert = wrapper.get('[role="alert"]')
    expect(alert.find('.el-alert__icon').exists()).toBe(true)
    expect(alert.text()).toContain('票据诊断读取超时')
    expect(alert.text()).not.toContain('请重试')
    expect(alert.get('.request-reference').text()).toContain('synthetic-diagnostics-timeout')
    expect(alert.find('[aria-label="复制请求编号"]').exists()).toBe(true)
    expect(wrapper.find('[aria-label="票据诊断结果"]').exists()).toBe(false)
  })

  it.each(['clear', 'file', 'identity', 'unmount'])('invalidates a pending response after %s', async (action) => {
    let finish!: (data: ReceiptDiagnostic) => void
    vi.mocked(diagnoseReceipt).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const wrapper = card()
    await choose(wrapper)
    await wrapper.get('form').trigger('submit')
    const signal = vi.mocked(diagnoseReceipt).mock.calls[0]![1]!
    if (action === 'clear') await wrapper.findAll('button').find((button) => button.text() === '取消并清空')!.trigger('click')
    if (action === 'file') await choose(wrapper, 'other.png')
    if (action === 'identity') useAuthStore().$patch({ session: { user: { userId: 'changed' }, isAdmin: true } })
    if (action === 'unmount') wrapper.unmount()
    expect(signal.aborted).toBe(true)
    finish(report)
    await flushPromises()
    if (action !== 'unmount') expect(wrapper.find('[aria-label="票据诊断结果"]').exists()).toBe(false)
  })
  it('separates native PDF, image OCR and derived evidence in the report', async () => {
    vi.mocked(diagnoseReceipt).mockResolvedValueOnce({ ...report, recognition: {
      ...report.recognition, diagnostic: { ...report.recognition.diagnostic,
        sources: ['pdf_text', 'paddle'],
        extractions: [
          { page: 1, source: 'pdf_text', text: '价税合计12.30', truncated: false, usedForParsing: true },
          { page: 1, source: 'paddle', text: '合成路线', truncated: false, usedForParsing: true },
        ],
        derivedFields: [{ page: 1, text: '销售方名称：合成商户', truncated: false }],
      },
    } })
    const wrapper = card()
    await choose(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    const raw = wrapper.get('[aria-label="诊断识别原文"]')
    expect(raw.text()).toContain('PDF 原生文字')
    expect(raw.text()).toContain('图片 OCR')
    expect(raw.text()).not.toContain('销售方名称')
    expect(wrapper.text()).toContain('版面推导字段')
    expect(wrapper.text()).toContain('销售方名称：合成商户')
    expect(wrapper.text()).toContain('不是 OCR 原始输出')
  })

  it('labels accommodation and shows readable warnings with their original codes', async () => {
    vi.mocked(diagnoseReceipt).mockResolvedValueOnce({
      ...report,
      recognition: {
        ...report.recognition,
        categoryName: '住宿费',
        transportType: 'hotel',
        warnings: ['MISSING_AMOUNT', 'LOW_OCR_CONFIDENCE', 'SYNTHETIC_WARNING'],
      },
    })
    const wrapper = card()
    await choose(wrapper)
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    const result = wrapper.get('[aria-label="票据诊断结果"]').text()
    expect(result).toContain('识别细分类型：住宿')
    expect(result).toContain('未可靠识别金额，请核对原件（MISSING_AMOUNT）')
    expect(result).toContain('识别置信度较低，请对照原件核对（LOW_OCR_CONFIDENCE）')
    expect(result).toContain('识别结果需核对，请对照原件（SYNTHETIC_WARNING）')
    expect(result).toContain('请求编号 test-request')
  })

})
