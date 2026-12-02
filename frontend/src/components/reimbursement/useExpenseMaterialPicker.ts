import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'

import type { ExpenseItem } from '@/types/expenses'
import type { ReimbursementDraft, ReimbursementDraftFile } from '@/types/reimbursements'
import { MAX_EXPENSE_MATERIALS_PER_KIND, expenseProofFields, isActiveProof } from '@/utils/expenseProofs'
import { matchItineraries } from '@/utils/itineraryMatching'
import { attachmentKindLabels } from '@/utils/receiptFiles'

export type ProofKind = 'payment_proof' | 'hotel_bill' | 'waybill'
export interface ProofUploadTarget {
  itemId: string
  draftId: string
  pickerGeneration: number
  kind: ProofKind
}
interface ItineraryEditor {
  id: string
  transportType: string
  itineraryFileIds: string[]
  itineraryAutoMatchDisabled: boolean
}

/** Owns proof selection and the baseline used to confirm manual changes. */
export function useExpenseMaterialPicker(options: {
  draft: () => Pick<ReimbursementDraft, 'id' | 'status'> | null
  editable: () => boolean
  blocked: () => boolean
  items: () => ExpenseItem[]
  files: () => readonly ReimbursementDraftFile[]
  editor: { state: ItineraryEditor; visible: Ref<boolean>; pickerOnly: Ref<boolean>; revision: Ref<number> }
}) {
  let disposed = false
  const generation = ref(0)
  let proofDraftId: string | undefined
  let pendingProofUpload: ProofUploadTarget | null = null
  let baseline: string[] = []
  const visible = ref(false)
  const kind = ref<ProofKind>('payment_proof')
  const itemId = ref('')
  const selection = ref<string[]>([])
  const error = ref('')
  const item = computed(() => options.items().find(candidate => candidate.id === itemId.value))
  const candidates = computed(() => options.files().filter(file => isActiveProof(file, kind.value)))
  const changed = computed(() => JSON.stringify(selection.value) !== JSON.stringify(baseline))
  const canMutate = () => !disposed && options.editable() && !options.blocked()

  function closeProof(): void {
    visible.value = false
    pendingProofUpload = null
  }
  function openProof(expense: ExpenseItem, proofKind: ProofKind = 'payment_proof'): void {
    const draft = options.draft()
    if (!canMutate() || !draft) return
    generation.value += 1
    pendingProofUpload = null
    proofDraftId = draft.id
    itemId.value = expense.id
    kind.value = proofKind
    baseline = [...(expense[expenseProofFields[proofKind]] ?? [])]
    selection.value = [...baseline]
    error.value = ''
    visible.value = true
  }
  function confirmProof(): void {
    const expense = item.value
    if (!visible.value || !canMutate() || !expense || proofDraftId !== options.draft()?.id) return
    const field = expenseProofFields[kind.value]
    if (JSON.stringify(expense[field] ?? []) !== JSON.stringify(baseline)) {
      error.value = '本笔费用的材料关联已变化，请关闭后重新打开核对'
      return
    }
    if (selection.value.some(id => !candidates.value.some(file => file.id === id))) {
      error.value = '所选材料已删除或用途已变化，请重新选择'
      return
    }
    const selectedIds = [...new Set(selection.value)]
    if (selectedIds.length > MAX_EXPENSE_MATERIALS_PER_KIND) {
      error.value = `每笔费用最多关联 ${MAX_EXPENSE_MATERIALS_PER_KIND} 份${attachmentKindLabels[kind.value]}`
      return
    }
    expense[field] = selectedIds
    closeProof()
  }
  function acceptsUploadTarget(target: ProofUploadTarget): boolean {
    return !disposed && target.draftId === options.draft()?.id
      && options.items().some(expense => expense.id === target.itemId)
  }
  function isCurrentProofTarget(target: ProofUploadTarget): boolean {
    return target.pickerGeneration === generation.value && target.kind === kind.value
  }
  function paymentProofUploadSlots(target: ProofUploadTarget): number {
    const expense = options.items().find(candidate => candidate.id === target.itemId)
    const pending = visible.value && proofDraftId === target.draftId && itemId.value === target.itemId
      && isCurrentProofTarget(target) ? selection.value.length : 0
    return Math.max(0, MAX_EXPENSE_MATERIALS_PER_KIND - Math.max(expense?.paymentProofFileIds?.length ?? 0, pending))
  }
  function attachUploadedPaymentProofs(target: ProofUploadTarget, uploaded: ReimbursementDraftFile[]): void {
    if (target.kind !== 'payment_proof' || !acceptsUploadTarget(target) || !options.editable()) return
    const expense = options.items().find(candidate => candidate.id === target.itemId)!
    const current = expense.paymentProofFileIds ?? []
    // Only link active files with the expected purpose from the current draft.
    const available = new Set(options.files().filter(file => isActiveProof(file, 'payment_proof')).map(file => file.id))
    const added = [...new Set(uploaded.map(file => file.id))]
      .filter(id => available.has(id) && !current.includes(id))
      .slice(0, paymentProofUploadSlots(target))
    if (!added.length) return
    const next = [...current, ...added]
    expense.paymentProofFileIds = next
    if (visible.value && proofDraftId === target.draftId && itemId.value === target.itemId
      && kind.value === target.kind && JSON.stringify(current) === JSON.stringify(baseline)) {
      baseline = next
      selection.value = [...new Set([...selection.value, ...added])]
    }
  }
  function armProofUpload(): boolean {
    const expense = item.value, draft = options.draft()
    if (!visible.value || !canMutate() || !expense || !draft || proofDraftId !== draft.id) return false
    pendingProofUpload = { itemId: expense.id, draftId: draft.id, pickerGeneration: generation.value, kind: kind.value }
    return true
  }
  function consumeProofUpload(proofKind: ProofKind): ProofUploadTarget | null {
    const target = pendingProofUpload
    pendingProofUpload = null
    return target && visible.value && target.kind === proofKind && isCurrentProofTarget(target)
      && acceptsUploadTarget(target) ? target : null
  }
  watch(visible, isVisible => { if (!isVisible) pendingProofUpload = null }, { flush: 'sync' })

  const itineraryBaseline = ref<Pick<ItineraryEditor, 'itineraryFileIds' | 'itineraryAutoMatchDisabled'> | null>(null)
  const itineraryChanged = computed(() => itineraryBaseline.value !== null)
  const matchMessage = ref('')
  const uploadError = ref('')
  let uploadRevision: number | null = null
  const itineraryItem = computed(() => options.editor.pickerOnly.value && options.editor.visible.value
    ? options.items().find(expense => expense.id === options.editor.state.id) : undefined)
  const itineraryCandidates = computed(() => options.files().filter(file => isActiveProof(file, 'itinerary')))
  function resetItinerary(): void {
    itineraryBaseline.value = null
    matchMessage.value = ''
    uploadError.value = ''
  }
  function chooseItineraries(value: string[] | string | null | undefined): void {
    const editor = options.editor.state
    if (editor.transportType !== 'ride_hailing') return
    if (options.editor.pickerOnly.value && !itineraryBaseline.value) {
      itineraryBaseline.value = {
        itineraryFileIds: [...editor.itineraryFileIds],
        itineraryAutoMatchDisabled: editor.itineraryAutoMatchDisabled,
      }
    }
    matchMessage.value = ''
    editor.itineraryFileIds = Array.isArray(value) ? [...value] : value ? [value] : []
    editor.itineraryAutoMatchDisabled = true
  }
  function currentItineraryMatch(expense: ExpenseItem) {
    const items = options.items().map(row => row.id === expense.id
      ? { ...row, itineraryFileIds: [], itineraryAutoMatchDisabled: false }
      : row)
    return matchItineraries(items, options.files()).find(entry => entry.sourceFileId === expense.sourceFileId)
  }
  function previewItineraryMatch(): void {
    const expense = itineraryItem.value
    const editor = options.editor.state
    if (!canMutate() || !expense || editor.itineraryFileIds.length || editor.transportType !== 'ride_hailing') return
    const match = currentItineraryMatch(expense)
    if (!match) {
      matchMessage.value = '未找到可自动匹配的行程单，请手动选择或上传。'
      return
    }
    chooseItineraries([match.itineraryFileId])
    editor.itineraryAutoMatchDisabled = false
    matchMessage.value = '已选中匹配的行程单，点「确认关联」保存。'
  }
  function confirmItinerary(): string | null {
    if (!canMutate()) return null
    const expense = itineraryItem.value
    if (!expense || expense.category !== 'local_transport'
      || (expense.transportType ?? (expense.requiresItinerary ? 'ride_hailing' : 'other')) !== 'ride_hailing') return null
    const baseline = itineraryBaseline.value
    if (baseline && (JSON.stringify(expense.itineraryFileIds ?? []) !== JSON.stringify(baseline.itineraryFileIds)
      || (expense.itineraryAutoMatchDisabled ?? false) !== baseline.itineraryAutoMatchDisabled)) {
      return '本笔费用的行程单关联已变化，请关闭后重新打开核对'
    }
    const selectedIds = [...new Set(options.editor.state.itineraryFileIds)]
    if (selectedIds.length > MAX_EXPENSE_MATERIALS_PER_KIND) {
      return `每笔费用最多关联 ${MAX_EXPENSE_MATERIALS_PER_KIND} 份行程单`
    }
    if (selectedIds.some(id => !itineraryCandidates.value.some(file => file.id === id))) {
      return '所选行程单已删除或用途已变化，请重新选择'
    }
    if (baseline) {
      if (!options.editor.state.itineraryAutoMatchDisabled
        && selectedIds[0] !== currentItineraryMatch(expense)?.itineraryFileId) {
        return '匹配依据已变化，请取消该选择后重新匹配'
      }
      expense.itineraryFileIds = selectedIds
      expense.itineraryAutoMatchDisabled = options.editor.state.itineraryAutoMatchDisabled
    }
    options.editor.visible.value = false
    return null
  }
  function armItineraryUpload(): void { uploadRevision = options.editor.revision.value }
  function consumeItineraryUpload(): { revision: number | null; fromPicker: boolean } | null {
    const revision = uploadRevision
    uploadRevision = null
    if (disposed || (revision !== null && (!options.editor.visible.value || revision !== options.editor.revision.value))) return null
    const fromPicker = options.editor.pickerOnly.value && revision === options.editor.revision.value
    if (fromPicker) uploadError.value = ''
    return { revision, fromPicker }
  }
  function finishItineraryUpload(revision: number | null, message: string): void {
    if (!disposed && options.editor.pickerOnly.value && options.editor.visible.value
      && options.editor.revision.value === revision) uploadError.value = message
  }
  watch(() => [itineraryItem.value?.itineraryFileIds, itineraryItem.value?.itineraryAutoMatchDisabled] as const,
    ([ids, autoMatchDisabled]) => {
      if (!itineraryItem.value || itineraryChanged.value) return
      options.editor.state.itineraryFileIds = [...(ids ?? [])]
      options.editor.state.itineraryAutoMatchDisabled = autoMatchDisabled ?? false
      if (ids?.length) matchMessage.value = ''
    })
  watch(() => [options.draft()?.id, options.draft()?.status, options.editable()] as const,
    ([draftId, status], [previousId]) => {
      if (draftId !== previousId || !options.editable()) closeProof()
      if (options.editor.pickerOnly.value && (draftId !== previousId || status === 'LOCKED' || status === 'EXPIRED')) {
        options.editor.visible.value = false
      }
    }, { flush: 'sync' })
  onScopeDispose(() => { disposed = true; closeProof() })

  return {
    proof: { visible, kind, selection, error, item, candidates, changed,
      open: openProof, close: closeProof, confirm: confirmProof, armUpload: armProofUpload,
      consumeUpload: consumeProofUpload, acceptsUploadTarget, isCurrentTarget: isCurrentProofTarget,
      paymentProofUploadSlots, attachUploadedPaymentProofs },
    itinerary: { changed: itineraryChanged, matchMessage, uploadError, item: itineraryItem,
      candidates: itineraryCandidates, reset: resetItinerary,
      choose: chooseItineraries, previewMatch: previewItineraryMatch, confirm: confirmItinerary, armUpload: armItineraryUpload,
      consumeUpload: consumeItineraryUpload, finishUpload: finishItineraryUpload },
  }
}
