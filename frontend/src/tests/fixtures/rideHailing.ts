import type { ExpenseItem } from '@/types/expenses'
import type { ItineraryOcrResult, OcrReceiptCandidate } from '@/types/receipts'
import type { ReimbursementDraftFile } from '@/types/reimbursements'

export function invoice(id: string, changes: Partial<OcrReceiptCandidate> = {}): ReimbursementDraftFile {
  return {
    id, name: `${id}.pdf`, role: 'EXPENSE_SOURCE', attachmentKind: 'other', status: 'ACTIVE',
    sortOrder: 0, mediaType: 'application/pdf', sizeBytes: 10, ocrStatus: 'COMPLETE',
    ocrResult: {
      fileId: id, type: 'ride_hailing', categoryId: 'local_transport', categoryName: '市内交通',
      date: '2026-09-01', description: '合肥机场至滨湖酒店', amount: '60.00', transportType: 'ride_hailing',
      receiptCount: 1, source: 'ocr', confidence: '0.95', warnings: [], status: 'recognized', error: null,
      invoiceNumbers: [], orderNumbers: [], ...changes,
    },
  }
}

export function item(sourceFileId: string, changes: Partial<ExpenseItem> = {}): ExpenseItem {
  return {
    id: `ocr-${sourceFileId}`, sourceFileId, source: 'ocr', category: 'local_transport',
    date: '2026-09-01', displayDate: '2026-09-01', description: '合肥机场至滨湖酒店', amount: '60.00',
    receiptCount: 1, transportType: 'ride_hailing', itineraryFileIds: [], ...changes,
  }
}

export function itinerary(id: string, changes: Partial<ItineraryOcrResult> = {}): ReimbursementDraftFile {
  return {
    id, name: `${id}.pdf`, role: 'ATTACHMENT_ONLY', attachmentKind: 'itinerary', status: 'ACTIVE',
    sortOrder: 1, mediaType: 'application/pdf', sizeBytes: 10, ocrStatus: 'COMPLETE',
    ocrResult: {
      fileId: id, version: 2, kind: 'itinerary', status: 'recognized', source: 'pdf_text', pageCount: 1,
      processedPageCount: 1, complete: true, warnings: [], error: null,
      summary: { currency: 'CNY', amount: '60.00', startDate: '2026-09-01', endDate: '2026-09-01', invoiceNumbers: ['INV-001'], orderNumbers: [] },
      trips: [{ page: 1, row: 1, date: '2026-09-01', amount: '60.00', origin: '合肥机场', destination: '滨湖酒店', invoiceNumbers: [], orderNumbers: [] }],
      ...changes,
    },
  }
}
