import { type ProofKind } from '@/utils/materialKinds'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { effectScope, nextTick, reactive, ref, type EffectScope, type Ref } from 'vue'

import type { ExpenseItem } from '@/types/expenses'
import type { ReimbursementDraft, ReimbursementDraftFile } from '@/types/reimbursements'
import { matchItineraries } from '@/utils/itineraryMatching'
import { useExpenseMaterialPicker } from './useExpenseMaterialPicker'

function item(overrides: Partial<ExpenseItem> = {}): ExpenseItem {
  return { id: 'synthetic-expense', category: 'local_transport', description: '合成费用',
    amount: '86.50', receiptCount: 1, date: '2026-11-01', displayDate: '2026-11-01',
    source: 'manual', transportType: 'ride_hailing', requiresItinerary: true, warnings: [], ...overrides }
}
function file(id: string, kind: ReimbursementDraftFile['attachmentKind']): ReimbursementDraftFile {
  return { id, name: '合成证明.pdf', role: 'ATTACHMENT_ONLY', attachmentKind: kind,
    sortOrder: 0, status: 'ACTIVE', mediaType: 'application/pdf', sizeBytes: 100,
    ocrStatus: 'NOT_REQUESTED', ocrResult: null }
}
const fields = { payment_proof: 'paymentProofFileIds', hotel_bill: 'hotelBillFileIds', waybill: 'waybillFileIds' } as const

describe('expense material selection transactions', () => {
  let scope: EffectScope
  let draft: Ref<Pick<ReimbursementDraft, 'id' | 'status'> | null>
  let editable: Ref<boolean>
  let blocked: Ref<boolean>
  let items: Ref<ExpenseItem[]>
  let files: Ref<ReimbursementDraftFile[]>
  let editor: { state: { id: string; transportType: string; itineraryFileIds: string[]; itineraryAutoMatchDisabled: boolean };
    visible: Ref<boolean>; pickerOnly: Ref<boolean>; revision: Ref<number> }
  let picker: ReturnType<typeof useExpenseMaterialPicker>

  beforeEach(() => {
    scope = effectScope()
    draft = ref({ id: 'synthetic-draft', status: 'DRAFT' })
    editable = ref(true); blocked = ref(false)
    items = ref([item(), item({ id: 'synthetic-shared-expense' })])
    files = ref([file('synthetic-payment', 'payment_proof'), file('synthetic-hotel', 'hotel_bill'),
      file('synthetic-waybill', 'waybill'), file('synthetic-itinerary-1', 'itinerary'), file('synthetic-itinerary-2', 'itinerary')])
    editor = { state: reactive({ id: items.value[0]!.id, transportType: 'ride_hailing', itineraryFileIds: [], itineraryAutoMatchDisabled: false }),
      visible: ref(false), pickerOnly: ref(false), revision: ref(1) }
    picker = scope.run(() => useExpenseMaterialPicker({
      draft: () => draft.value, editable: () => editable.value, blocked: () => blocked.value,
      items: () => items.value, files: () => files.value, editor,
    }))!
  })
  afterEach(() => scope.stop())

  describe.each(['payment_proof', 'hotel_bill', 'waybill'] as ProofKind[])('%s', kind => {
    const selectedId = `synthetic-${kind === 'payment_proof' ? 'payment' : kind === 'hotel_bill' ? 'hotel' : 'waybill'}`
    it('keeps selections local until confirmation and preserves shared files and other fields', () => {
      items.value[0]![fields[kind]] = [selectedId]
      items.value[1]![fields[kind]] = [selectedId]
      const originalFiles = [...files.value]
      picker.proof.open(items.value[0]!, kind)
      picker.proof.selection.value = []
      expect(items.value[0]![fields[kind]]).toEqual([selectedId])
      picker.proof.confirm()
      expect(items.value[0]![fields[kind]]).toEqual([])
      expect(items.value[1]![fields[kind]]).toEqual([selectedId])
      expect(items.value[0]!.amount).toBe('86.50')
      expect(files.value).toEqual(originalFiles)
      expect(picker.proof.visible.value).toBe(false)
    })
    it('cancels without changing associations, then opens the current saved selection', () => {
      picker.proof.open(items.value[0]!, kind)
      picker.proof.selection.value = [selectedId]
      picker.proof.visible.value = false
      picker.proof.confirm()
      expect(items.value[0]![fields[kind]]).toBeUndefined()
      picker.proof.open(items.value[0]!, kind)
      expect(picker.proof.selection.value).toEqual([])
      expect(picker.proof.changed.value).toBe(false)
    })
    it('keeps the picker open when more than 100 files are selected', () => {
      files.value = Array.from({ length: 101 }, (_, index) => file(`proof-${index}`, kind))
      const expense = items.value[0]!
      picker.proof.open(expense, kind)
      picker.proof.selection.value = files.value.map(entry => entry.id)
      picker.proof.confirm()
      expect(picker.proof.error.value).toContain('最多关联 100 份')
      expect(picker.proof.visible.value).toBe(true)
      expect(expense[fields[kind]]).toBeUndefined()
      picker.proof.selection.value.pop()
      picker.proof.confirm()
      expect(expense[fields[kind]]).toHaveLength(100)
    })
    it('requires reopening if that association changed while the picker was open', () => {
      picker.proof.open(items.value[0]!, kind)
      picker.proof.selection.value = [selectedId]
      items.value[0]![fields[kind]] = ['synthetic-concurrent-relation']
      picker.proof.confirm()
      expect(picker.proof.error.value).toContain('材料关联已变化')
      expect(items.value[0]![fields[kind]]).toEqual(['synthetic-concurrent-relation'])
      expect(picker.proof.visible.value).toBe(true)
    })
    it.each(['deleted', 'purpose', 'status'] as const)('rejects selected materials after %s changes', reason => {
      picker.proof.open(items.value[0]!, kind)
      picker.proof.selection.value = [selectedId]
      const selected = files.value.find(candidate => candidate.id === selectedId)!
      if (reason === 'deleted') files.value = files.value.filter(candidate => candidate !== selected)
      if (reason === 'purpose') selected.attachmentKind = 'other'
      if (reason === 'status') selected.status = 'PURGED'
      picker.proof.confirm()
      expect(picker.proof.error.value).toContain('所选材料已删除或用途已变化')
      expect(items.value[0]![fields[kind]]).toBeUndefined()
    })
    it('binds native file selection to the open picker and rejects a late callback after reopening', () => {
      picker.proof.open(items.value[0]!, kind)
      expect(picker.proof.armUpload()).toBe(true)
      const target = picker.proof.consumeUpload(kind)!
      expect(target.itemId).toBe(items.value[0]!.id)
      expect(picker.proof.acceptsUploadTarget(target)).toBe(true)
      expect(picker.proof.isCurrentTarget(target)).toBe(true)
      picker.proof.armUpload()
      picker.proof.close()
      picker.proof.open(items.value[0]!, kind)
      expect(picker.proof.consumeUpload(kind)).toBeNull()
      expect(picker.proof.isCurrentTarget(target)).toBe(false)
      // A failed file from the former picker can still be retried as a material,
      // without changing either the new selection or any expense association.
      expect(picker.proof.acceptsUploadTarget(target)).toBe(true)
      expect(picker.proof.selection.value).toEqual([])
      expect(items.value[0]![fields[kind]]).toBeUndefined()
    })
    it('does not transfer an upload target to another expense or reimbursement', () => {
      picker.proof.open(items.value[0]!, kind)
      picker.proof.armUpload()
      const target = picker.proof.consumeUpload(kind)!
      items.value.shift()
      expect(picker.proof.acceptsUploadTarget(target)).toBe(false)
      draft.value = { id: 'synthetic-other-draft', status: 'DRAFT' }
      expect(picker.proof.visible.value).toBe(false)
      expect(picker.proof.acceptsUploadTarget(target)).toBe(false)
    })
  })

  it.each(['blocked', 'readonly', 'dispose'] as const)('does not open or confirm a proof when %s', reason => {
    picker.proof.open(items.value[0]!)
    picker.proof.selection.value = ['synthetic-payment']
    if (reason === 'blocked') blocked.value = true
    if (reason === 'readonly') editable.value = false
    if (reason === 'dispose') scope.stop()
    picker.proof.confirm()
    expect(items.value[0]!.paymentProofFileIds).toBeUndefined()
    picker.proof.open(items.value[0]!)
    expect(picker.proof.armUpload()).toBe(false)
  })

  function openItinerary(ids: string[] = []) {
    items.value[0]!.itineraryFileIds = [...ids]
    editor.state.itineraryFileIds = [...ids]
    editor.state.itineraryAutoMatchDisabled = items.value[0]!.itineraryAutoMatchDisabled ?? false
    editor.visible.value = true; editor.pickerOnly.value = true
    picker.itinerary.reset()
  }
  it('rejects the 101st itinerary and saves the corrected selection', () => {
    files.value = Array.from({ length: 101 }, (_, index) => file(`itinerary-${index}`, 'itinerary'))
    const ids = files.value.map(entry => entry.id)
    openItinerary([ids[0]!])
    picker.itinerary.choose(ids)
    expect(picker.itinerary.confirm()).toBe('每笔费用最多关联 100 份行程单')
    expect(items.value[0]!.itineraryFileIds).toEqual([ids[0]])
    expect(editor.visible.value).toBe(true)
    picker.itinerary.choose(ids.slice(0, 100))
    expect(picker.itinerary.confirm()).toBeNull()
    expect(items.value[0]!.itineraryFileIds).toHaveLength(100)
  })
  it('changes multiple selected files only when the selection is confirmed', () => {
    openItinerary(['synthetic-itinerary-2', 'synthetic-itinerary-1'])
    expect(editor.state.itineraryFileIds).toEqual(['synthetic-itinerary-2', 'synthetic-itinerary-1'])
    picker.itinerary.choose(['synthetic-itinerary-2'])
    expect(editor.state.itineraryFileIds).toEqual(['synthetic-itinerary-2'])
    expect(items.value[0]!.itineraryFileIds).toEqual(['synthetic-itinerary-2', 'synthetic-itinerary-1'])
    picker.itinerary.confirm()
    expect(items.value[0]!.itineraryFileIds).toEqual(['synthetic-itinerary-2'])
    expect(items.value[0]!.itineraryAutoMatchDisabled).toBe(true)
    expect(editor.visible.value).toBe(false)
  })
  it('keeps the existing one-file selection when the picker is reopened', () => {
    openItinerary(['synthetic-itinerary-1'])
    picker.itinerary.confirm()
    expect(editor.state.itineraryFileIds).toEqual(['synthetic-itinerary-1'])
    expect(items.value[0]!.itineraryFileIds).toEqual(['synthetic-itinerary-1'])
    expect(picker.itinerary.changed.value).toBe(false)
  })
  it('keeps automatic matching paused when the employee clears a link and no match is found', () => {
    openItinerary(['synthetic-itinerary-1'])
    picker.itinerary.choose(null)
    picker.itinerary.confirm()
    expect(items.value[0]!.itineraryFileIds).toEqual([])
    expect(items.value[0]!.itineraryAutoMatchDisabled).toBe(true)
    openItinerary()
    expect(picker.itinerary.previewMatch()).toBe('not_found')
    expect(picker.itinerary.changed.value).toBe(false)
    expect(editor.visible.value).toBe(true)
    expect(items.value[0]!.itineraryAutoMatchDisabled).toBe(true)
  })
  it.each([true, false])('offers a previously uploaded itinerary on explicit match (picker only: %s)', (pickerOnly) => {
    const sourceId = 'synthetic-invoice'
    const proofId = 'synthetic-itinerary-1'
    const date = '2026-11-01'
    const expense = items.value[0]!
    expense.sourceFileId = sourceId
    expense.date = date
    expense.description = '示例机场至示例酒店'
    const proof = files.value.find(entry => entry.id === proofId)!
    proof.materialClassification = { status: 'confirmed', kind: 'itinerary', reason: null, pageCount: 1, manualAssociation: true }
    proof.ocrStatus = 'COMPLETE'
    proof.ocrResult = {
      fileId: proofId, kind: 'itinerary', version: 2, status: 'recognized', source: 'pdf_text',
      complete: true, pageCount: 1, processedPageCount: 1, warnings: [], error: null,
      summary: { amount: '86.50', currency: 'CNY', startDate: date, endDate: date, invoiceNumbers: [], orderNumbers: [] },
      trips: [{ page: 1, row: 1, amount: '86.50', date, origin: '示例机场', destination: '示例酒店', invoiceNumbers: [], orderNumbers: [] }],
    }
    files.value.push({
      ...file(sourceId, 'other'), role: 'EXPENSE_SOURCE', ocrStatus: 'COMPLETE',
      ocrResult: {
        fileId: sourceId, type: 'ride_hailing', status: 'recognized', categoryId: 'local_transport',
        categoryName: '市内交通', date, amount: '86.50', description: expense.description,
        receiptCount: 1, source: 'ocr', confidence: '0.95', warnings: [], error: null,
      },
    })
    openItinerary()
    editor.pickerOnly.value = pickerOnly
    expect(matchItineraries(items.value, files.value)).toEqual([])
    expect(picker.itinerary.previewMatch()).toBe('matched')
    expect(editor.state.itineraryFileIds).toEqual([proofId])
    expect(expense.itineraryFileIds).toEqual([])
    if (pickerOnly) {
      expect(picker.itinerary.confirm()).toBeNull()
      expect(expense.itineraryFileIds).toEqual([proofId])
    }
  })
  it('adopts new automatic suggestions until an employee edits the selection and rejects a stale confirmation', async () => {
    openItinerary()
    items.value[0]!.itineraryFileIds = ['synthetic-itinerary-1']
    await nextTick()
    expect(editor.state.itineraryFileIds).toEqual(['synthetic-itinerary-1'])
    picker.itinerary.choose('synthetic-itinerary-2')
    items.value[0]!.itineraryFileIds = ['synthetic-itinerary-1', 'synthetic-itinerary-2']
    await nextTick()
    expect(editor.state.itineraryFileIds).toEqual(['synthetic-itinerary-2'])
    expect(picker.itinerary.confirm()).toContain('本笔费用的行程单关联已变化')
    expect(items.value[0]!.itineraryFileIds).toEqual(['synthetic-itinerary-1', 'synthetic-itinerary-2'])
    expect(editor.visible.value).toBe(true)
  })
  it('rejects a stale confirmation even when only the automatic matching setting changed', async () => {
    openItinerary(['synthetic-itinerary-1'])
    items.value[0]!.itineraryAutoMatchDisabled = true
    await nextTick()
    expect(editor.state.itineraryAutoMatchDisabled).toBe(true)
    picker.itinerary.choose('synthetic-itinerary-2')
    items.value[0]!.itineraryAutoMatchDisabled = false
    expect(picker.itinerary.confirm()).toContain('本笔费用的行程单关联已变化')
    expect(items.value[0]!.itineraryFileIds).toEqual(['synthetic-itinerary-1'])
    expect(items.value[0]!.itineraryAutoMatchDisabled).toBe(false)
  })
  it('blocks confirmation if an itinerary was removed or the expense category changed', () => {
    openItinerary()
    picker.itinerary.choose('synthetic-itinerary-1')
    files.value = files.value.filter(candidate => candidate.id !== 'synthetic-itinerary-1')
    expect(picker.itinerary.confirm()).toContain('所选行程单已删除或用途已变化')
    expect(editor.visible.value).toBe(true)
    expect(items.value[0]!.itineraryFileIds).toEqual([])
    items.value[0]!.category = 'office'
    expect(picker.itinerary.confirm()).toBeNull()
    expect(items.value[0]!.itineraryFileIds).toEqual([])
  })
  it('isolates native itinerary upload callbacks and late errors by editor revision', () => {
    openItinerary()
    picker.itinerary.armUpload()
    const first = picker.itinerary.consumeUpload()!
    expect(first.fromPicker).toBe(true)
    editor.visible.value = false
    editor.revision.value += 1
    openItinerary()
    picker.itinerary.finishUpload(first.revision, '旧弹窗上传失败')
    expect(picker.itinerary.uploadError.value).toBe('')
    picker.itinerary.armUpload()
    editor.revision.value += 1
    expect(picker.itinerary.consumeUpload()).toBeNull()
  })
  it('closes a dedicated itinerary picker when the draft locks without changing its expense', () => {
    openItinerary()
    picker.itinerary.choose('synthetic-itinerary-1')
    draft.value!.status = 'LOCKED'
    expect(editor.visible.value).toBe(false)
    expect(items.value[0]!.itineraryFileIds).toEqual([])
  })
})
