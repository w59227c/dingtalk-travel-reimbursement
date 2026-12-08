import type { MaterialDetailKind, MaterialEdits } from '@/types/materialDetails'
import type { ReimbursementAttachmentKind, ReimbursementDraftFile, ReimbursementDraftFileUpdate } from '@/types/reimbursements'
import { receiptOcrResult } from '@/types/reimbursements'
import { isItineraryOcrResult } from '@/types/receipts'

export type MaterialPurpose = ReimbursementAttachmentKind | 'expense'

export function fileRecognitionEvidence(file: ReimbursementDraftFile): string {
  const classification = file.materialClassification
  return JSON.stringify([
    file.ocrStatus, file.ocrStale ?? false, file.ocrInterruptedRequestId ?? null, file.ocrResult,
    file.hotelBillDetails ?? null, file.waybillDetails ?? null, file.paymentDetails ?? null,
    classification?.status ?? null, classification?.kind ?? null, classification?.reasonCode ?? null,
    classification?.reason ?? null, classification?.pageCount ?? null, classification?.error ?? null,
  ])
}

export function manualMaterialState(file: ReimbursementDraftFile): string {
  const classification = file.materialClassification
  return JSON.stringify([
    file.materialEdits ?? null, classification?.status === 'confirmed' ? classification.kind : null,
  ])
}

export function materialPurpose(file: ReimbursementDraftFile): MaterialPurpose {
  return file.role === 'EXPENSE_SOURCE' ? 'expense' : file.attachmentKind ?? 'other'
}

export function itineraryDateText(start?: string | null, end?: string | null): string {
  if (start && end && start !== end) return `${start} 至 ${end}`
  return start || end || ''
}

export function effectiveMaterialDetails(file: ReimbursementDraftFile): MaterialEdits | null {
  const kind = materialPurpose(file)
  const raw = file.ocrResult
  const edits = file.materialEdits
  if (kind === 'itinerary') {
    const itinerary = isItineraryOcrResult(raw) && raw.fileId === file.id && raw.status === 'recognized' ? raw : null
    return { kind, ...itinerary?.summary, trips: itinerary?.trips, ...(edits?.kind === kind ? edits : {}) }
  }
  if (kind === 'hotel_bill') return { ...file.hotelBillDetails, kind, ...(edits?.kind === kind ? edits : {}) }
  if (kind === 'payment_proof') return { ...file.paymentDetails, kind, ...(edits?.kind === kind ? edits : {}) }
  if (kind === 'waybill') return { ...file.waybillDetails, kind, ...(edits?.kind === kind ? edits : {}) }
  if (kind === 'expense') {
    const receipt = receiptOcrResult(file)
    return {
      kind, date: receipt?.date, amount: receipt?.amount, description: receipt?.description,
      invoiceNumbers: receipt?.invoiceNumbers, orderNumbers: receipt?.orderNumbers,
      ...(edits?.kind === kind ? edits : {}),
    }
  }
  return null
}

export type MaterialField = {
  key: string
  label: string
  type?: 'date' | 'time' | 'amount' | 'integer' | 'number' | 'numbers'
}

const dateField = { key: 'date', label: '日期', type: 'date' } as const
const timeField = { key: 'time', label: '时间', type: 'time' } as const
const amountField = { key: 'amount', label: '金额', type: 'amount' } as const
const totalField = { key: 'total', label: '票面合计', type: 'amount' } as const
const invoiceNumbers = { key: 'invoiceNumbers', label: '发票号码', type: 'numbers' } as const
const orderNumbers = { key: 'orderNumbers', label: '订单号', type: 'numbers' } as const
const descriptionField = { key: 'description', label: '摘要' } as const

type MaterialFormSchema = {
  fields: readonly MaterialField[]
  list?: { key: 'trips' | 'shipments'; label: string; rowLabel: string; fields: readonly MaterialField[]; limit: number }
}

export const materialForms: Record<MaterialDetailKind, MaterialFormSchema> = {
  expense: { fields: [invoiceNumbers, orderNumbers] },
  itinerary: {
    fields: [
      { ...dateField, key: 'startDate', label: '开始日期' }, { ...dateField, key: 'endDate', label: '结束日期' },
      { ...amountField, label: '全单合计' }, invoiceNumbers, orderNumbers,
    ],
    list: { key: 'trips', label: '行程明细', rowLabel: '行程', limit: 1000, fields: [
      dateField, timeField, { ...amountField, label: '本段金额' }, { key: 'origin', label: '起点' },
      { key: 'destination', label: '终点' }, invoiceNumbers, orderNumbers,
    ] },
  },
  hotel_bill: { fields: [
    { key: 'guest', label: '入住人' },
    { ...dateField, key: 'checkIn', label: '入住日期' },
    { ...dateField, key: 'checkOut', label: '离店日期' },
    { key: 'nights', label: '晚数', type: 'integer' },
    { ...amountField, key: 'nightlyRate', label: '每晚房价' }, totalField,
  ] },
  payment_proof: { fields: [{ ...dateField, label: '交易日期' }, { ...amountField, label: '付款金额' }, descriptionField] },
  waybill: {
    fields: [
      { key: 'invoiceNumber', label: '发票号码', type: 'number' }, { ...dateField, key: 'invoiceDate', label: '开票日期' },
      { ...totalField, label: '发票合计' },
    ],
    list: { key: 'shipments', label: '运单明细', rowLabel: '运单', limit: 300, fields: [
      { key: 'number', label: '运单号码', type: 'number' }, { ...dateField, label: '寄件日期' },
      { ...timeField, label: '寄件时间' }, { ...amountField, label: '本单运费' }, { key: 'sender', label: '寄方' },
      { key: 'senderCity', label: '寄件地' }, { key: 'recipient', label: '收方' }, { key: 'recipientCity', label: '收件地' },
    ] },
  },
}

export interface MaterialForm {
  fields: Record<string, string>
  rows: Record<string, string>[]
}

function formFields(fields: readonly MaterialField[], data?: object): Record<string, string> {
  const values = data ? new Map(Object.entries(data)) : new Map<string, unknown>()
  return Object.fromEntries(fields.map(({ key }) => {
    const value: unknown = values.get(key)
    return [key, Array.isArray(value) ? value.join('，') : value == null ? '' : String(value)]
  }))
}

export function materialForm(purpose: MaterialPurpose, file: ReimbursementDraftFile): MaterialForm {
  if (purpose === 'other') return { fields: {}, rows: [] }
  const schema = materialForms[purpose]
  const list = schema.list
  const details = effectiveMaterialDetails(file)
  const matching = details?.kind === purpose ? details : undefined
  const rows = matching?.kind === 'itinerary' ? matching.trips : matching?.kind === 'waybill' ? matching.shipments : null
  return {
    fields: formFields(schema.fields, matching),
    rows: list ? (rows?.length ? rows : [{}]).map(row => formFields(list.fields, row)) : [],
  }
}

export function normalizeMaterialAmount(value: string): string | null {
  const match = /^0*(\d{1,15})(?:\.(\d{0,2}))?$/.exec(value)
  return match ? `${match[1]}.${(match[2] ?? '').padEnd(2, '0')}` : null
}

function serializeValue(field: MaterialField, value: string | undefined): string | number | string[] | null {
  const normalized = value?.trim() || ''
  if (!normalized) return null
  if (field.type === 'integer' && /^\d+$/.test(normalized) && Number.isSafeInteger(Number(normalized))) {
    return Number(normalized)
  }
  if (field.type === 'numbers') return normalized.split(/[\s,，、]+/u).filter(Boolean)
  if (field.type === 'amount') return normalizeMaterialAmount(normalized) ?? normalized
  return normalized
}

export function materialFieldError(field: MaterialField, value: string | undefined): string {
  const normalized = value?.trim()
  if (!normalized) return ''
  const serialized = serializeValue(field, normalized)
  switch (field.type) {
    case 'amount':
      return /^\d{1,15}\.\d{2}$/.test(String(serialized)) ? '' : '请输入非负金额，最多两位小数'
    case 'integer':
      return typeof serialized === 'number' && serialized <= 9999 ? '' : '请输入 0 至 9999 的整数'
    case 'numbers':
      return Array.isArray(serialized) && serialized.length <= 100 && serialized.every(number => Array.from(number).length <= 64)
        ? '' : '最多填写 100 个号码，每个号码不超过 64 个字符'
    case 'time':
      return /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(normalized) ? '' : '请输入有效时间'
    case 'date': {
      const invalidDate = '请输入有效日期，格式为 YYYY-MM-DD'
      if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized) || normalized.startsWith('0000-')) return invalidDate
      const parsed = new Date(`${normalized}T00:00:00Z`)
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === normalized ? '' : invalidDate
    }
    default: {
      const maximum = field.type === 'number' ? 64 : 200
      return Array.from(normalized).length <= maximum ? '' : `最多填写 ${maximum} 个字符`
    }
  }
}

function comparablePatch(value: unknown, field?: string): unknown {
  if (typeof value === 'string' && field && ['amount', 'nightlyRate', 'total'].includes(field)) {
    return normalizeMaterialAmount(value) ?? value
  }
  if (Array.isArray(value)) return value.map(entry => comparablePatch(entry))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, comparablePatch(entry, key)]))
  }
  return value
}

export function matchesMaterialFileUpdate(
  file: ReimbursementDraftFile, change: Omit<ReimbursementDraftFileUpdate, 'expectedRevision'>,
): boolean {
  if (file.status !== 'ACTIVE' || (change.name !== undefined && file.name !== change.name)
    || (change.role !== undefined && file.role !== change.role)
    || (change.attachmentKind !== undefined && file.attachmentKind !== change.attachmentKind)
    || ((change.role !== undefined || change.attachmentKind !== undefined) && file.materialClassification?.status !== 'confirmed')) return false
  const edits = change.materialEdits
  if (!edits) return true
  const savedEdits = new Map(Object.entries(file.materialEdits ?? {}))
  return Object.entries(edits).every(([key, value]) =>
    JSON.stringify(comparablePatch(savedEdits.get(key), key)) === JSON.stringify(comparablePatch(value, key)))
}

export function materialFormEdits(
  purpose: MaterialPurpose, current: MaterialForm, original: MaterialForm,
): MaterialEdits | undefined {
  if (purpose === 'other') return undefined
  const schema = materialForms[purpose]
  const updated: Record<string, unknown> = Object.fromEntries(schema.fields.flatMap(field => {
    const value = serializeValue(field, current.fields[field.key])
    const initial = serializeValue(field, original.fields[field.key])
    return JSON.stringify(value) !== JSON.stringify(initial) ? [[field.key, value]] : []
  }))
  if (schema.list) {
    const { fields, key } = schema.list
    const serializeRows = (rows: MaterialForm['rows']) => rows
      .filter(row => fields.some(({ key: field }) => row[field]?.trim()))
      .map(row => Object.fromEntries(fields.map(field => [field.key, serializeValue(field, row[field.key])])))
    const rows = serializeRows(current.rows)
    if (JSON.stringify(rows) !== JSON.stringify(serializeRows(original.rows))) updated[key] = rows
  }
  return Object.keys(updated).length ? { kind: purpose, ...updated } : undefined
}
