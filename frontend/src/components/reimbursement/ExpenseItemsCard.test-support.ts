import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, vi } from 'vitest'
import { listReimbursementDraftFiles } from '@/api/reimbursements'
import { logout as logoutRequest } from '@/api/auth'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { OcrReceiptCandidate, ItineraryOcrResult } from '@/types/receipts'
import type { ReimbursementDraft, ReimbursementDraftFile } from '@/types/reimbursements'

export const editorItineraryLabel = '对应行程单（必填）'

// Both specs import this module first so these mocks apply to their API imports.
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
    getReimbursementPdfPreviewLayout: vi.fn(),
    getReimbursementPdfPreviewPage: vi.fn(),
    listReimbursementDraftFiles: vi.fn(),
    recognizeReimbursementDraftFile: vi.fn(),
    updateReimbursementDraft: vi.fn(),
    updateReimbursementDraftFile: vi.fn(),
    uploadReimbursementDraftFile: vi.fn(),
  }
})

export function draft(revision = 1, id = 'draft-1'): ReimbursementDraft {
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

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

export function serverFile(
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

export function recognizedFile(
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

export function selectFiles(wrapper: ReturnType<typeof mount>, testId: string, files: File[]) {
  const input = wrapper.get<HTMLInputElement>(`[data-testid="${testId}"]`)
  Object.defineProperty(input.element, 'files', { configurable: true, value: files })
  return input.trigger('change')
}

export function materialEditor(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '编辑')!
}

export async function unlinkMaterial(wrapper: ReturnType<typeof mount>, button: ReturnType<ReturnType<typeof mount>['get']>) {
  await button.trigger('click')
  await flushPromises()
  await materialEditor(wrapper).findAll('button').find(action => action.text() === '解除本笔关联')!.trigger('click')
  await flushPromises()
}

export function proofPicker(wrapper: ReturnType<typeof mount>, label = '付款凭证') {
  return wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === `关联${label}`)!
}

export async function openProofPicker(wrapper: ReturnType<typeof mount>, label = '付款凭证', index = 0) {
  await wrapper.findAll('button').filter(button => button.text() === `关联${label}`)[index]!.trigger('click')
  return proofPicker(wrapper, label)
}

export async function confirmProofSelection(wrapper: ReturnType<typeof mount>, ids: string[], label = '付款凭证') {
  await flushPromises()
  const picker = proofPicker(wrapper, label)
  picker.findComponent({ name: 'ElCheckboxGroup' }).vm.$emit('update:modelValue', ids)
  await flushPromises()
  await picker.findAll('button').find(button => button.text() === '确认关联')!.trigger('click')
  await flushPromises()
}

export function recognizedItinerary(id = 'proof-1'): ReimbursementDraftFile {
  const ocrResult: ItineraryOcrResult = {
    fileId: id, version: 2, kind: 'itinerary', status: 'recognized', source: 'pdf_text',
    pageCount: 1, processedPageCount: 1, complete: true, warnings: [], error: null,
    summary: { currency: 'CNY', amount: '60.00', startDate: '2026-09-01', endDate: '2026-09-01', invoiceNumbers: ['INV-001'], orderNumbers: [] },
    trips: [{ page: 1, row: 1, date: '2026-09-01', amount: '60.00', origin: '合肥机场', destination: '滨湖酒店', invoiceNumbers: [], orderNumbers: [] }],
  }
  return serverFile(id, '行程.pdf', 'ATTACHMENT_ONLY', { attachmentKind: 'itinerary', ocrStatus: 'COMPLETE', ocrResult })
}

export function taxiInvoice(): ReimbursementDraftFile & { ocrResult: OcrReceiptCandidate } {
  const file = recognizedFile('invoice-1', '打车发票.pdf', '60.00')
  Object.assign(file.ocrResult, { categoryId: 'local_transport', type: 'ride_hailing', transportType: 'ride_hailing', invoiceNumbers: ['INV-001'], requiresItinerary: true })
  return file
}

export let pinia: ReturnType<typeof createPinia>

export function setupExpenseItemsCardTest(): void {
  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
    vi.resetAllMocks()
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
}
