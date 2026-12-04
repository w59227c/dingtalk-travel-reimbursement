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
type ItineraryMatchFields = Pick<ExpenseItem, 'amount' | 'date' | 'description' | 'transportType'>
type ItinerarySelection = Pick<ItineraryEditor, 'itineraryFileIds' | 'itineraryAutoMatchDisabled'>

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
  function uploadSlots(target: ProofUploadTarget): number {
    if (!visible.value || proofDraftId !== target.draftId || itemId.value !== target.itemId
      || !isCurrentProofTarget(target)) return 0
    return Math.max(0, MAX_EXPENSE_MATERIALS_PER_KIND - selection.value.length)
  }
  function preselectUploaded(target: ProofUploadTarget, uploaded: ReimbursementDraftFile[]): void {
    if (!acceptsUploadTarget(target) || !options.editable()) return
    const limit = uploadSlots(target)
    if (!limit) return
    const available = new Set(options.files().filter(file => isActiveProof(file, target.kind)).map(file => file.id))
    const current = selection.value
    const added = [...new Set(uploaded.map(file => file.id))]
      .filter(id => available.has(id) && !current.includes(id))
      .slice(0, limit)
    if (added.length) selection.value = [...current, ...added]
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

  const itineraryBaseline = ref<ItinerarySelection | null>(null)
  const itineraryChanged = computed(() => itineraryBaseline.value !== null)
  let selectionBeforeMatch: ItinerarySelection | null = null
  const uploadError = ref('')
  let uploadRevision: number | null = null
  const editorItem = computed(() => options.editor.visible.value
    ? options.items().find(expense => expense.id === options.editor.state.id) : undefined)
  const itineraryItem = computed(() => options.editor.pickerOnly.value ? editorItem.value : undefined)
  const itineraryCandidates = computed(() => options.files().filter(file => isActiveProof(file, 'itinerary')))
  function resetItinerary(): void {
    itineraryBaseline.value = null
    selectionBeforeMatch = null
    uploadError.value = ''
  }
  function rememberItineraryBaseline(expense: ExpenseItem): void {
    itineraryBaseline.value ??= {
      itineraryFileIds: [...(expense.itineraryFileIds ?? [])],
      itineraryAutoMatchDisabled: expense.itineraryAutoMatchDisabled ?? false,
    }
  }
  function chooseItineraries(value: string[] | string | null | undefined): void {
    const editor = options.editor.state
    if (editor.transportType !== 'ride_hailing') return
    if (editorItem.value) rememberItineraryBaseline(editorItem.value)
    editor.itineraryFileIds = Array.isArray(value) ? [...value] : value ? [value] : []
    editor.itineraryAutoMatchDisabled = true
    selectionBeforeMatch = null
  }
  function currentItineraryMatch(expense: ExpenseItem, edited?: ItineraryMatchFields) {
    const items = options.items().map(row => row.id === expense.id
      ? { ...row, ...edited, itineraryFileIds: [], itineraryAutoMatchDisabled: false }
      : row)
    return matchItineraries(items, options.files(), { includeManualAssociation: true })
      .find(entry => entry.sourceFileId === expense.sourceFileId)
  }
  function previewItineraryMatch(edited?: ItineraryMatchFields): 'matched' | 'not_found' | undefined {
    const editor = options.editor.state
    const expense = editorItem.value
    if (!canMutate() || !options.editor.visible.value || !expense
      || (edited?.transportType ?? editor.transportType) !== 'ride_hailing') return
    const match = currentItineraryMatch(expense, edited)
    if (!match) return 'not_found'
    rememberItineraryBaseline(expense)
    selectionBeforeMatch ??= {
      itineraryFileIds: [...editor.itineraryFileIds],
      itineraryAutoMatchDisabled: editor.itineraryAutoMatchDisabled,
    }
    editor.itineraryFileIds = [match.itineraryFileId]
    editor.itineraryAutoMatchDisabled = false
    return 'matched'
  }
  function discardItineraryMatch(): void {
    if (!selectionBeforeMatch) return
    Object.assign(options.editor.state, selectionBeforeMatch)
    selectionBeforeMatch = null
  }
  function itineraryBaselineChanged(expense: ExpenseItem): boolean {
    const baseline = itineraryBaseline.value
    return Boolean(baseline && (JSON.stringify(expense.itineraryFileIds ?? []) !== JSON.stringify(baseline.itineraryFileIds)
      || (expense.itineraryAutoMatchDisabled ?? false) !== baseline.itineraryAutoMatchDisabled))
  }
  function validateItinerarySelection(edited?: ItineraryMatchFields): string | null {
    const expense = editorItem.value
    if (itineraryBaseline.value && (!expense || itineraryBaselineChanged(expense))) {
      return '本笔费用的行程单关联已变化，请关闭后重新打开核对'
    }
    const selectedIds = [...new Set(options.editor.state.itineraryFileIds)]
    if (selectedIds.length > MAX_EXPENSE_MATERIALS_PER_KIND) {
      return `每笔费用最多关联 ${MAX_EXPENSE_MATERIALS_PER_KIND} 份行程单`
    }
    if (selectedIds.some(id => !itineraryCandidates.value.some(file => file.id === id))) {
      return '所选行程单已删除或用途已变化，请关闭后重新打开核对'
    }
    if (selectionBeforeMatch && expense && selectedIds[0] !== currentItineraryMatch(expense, edited)?.itineraryFileId) {
      return '匹配依据已变化，请重新匹配或手动选择'
    }
    return null
  }
  function confirmItinerary(): string | null {
    if (!canMutate()) return null
    const expense = itineraryItem.value
    if (!expense || expense.category !== 'local_transport'
      || (expense.transportType ?? (expense.requiresItinerary ? 'ride_hailing' : 'other')) !== 'ride_hailing') return null
    const failure = validateItinerarySelection()
    if (failure) return failure
    if (itineraryBaseline.value) {
      expense.itineraryFileIds = [...new Set(options.editor.state.itineraryFileIds)]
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
  watch(() => [editorItem.value?.itineraryFileIds, editorItem.value?.itineraryAutoMatchDisabled] as const,
    ([ids, autoMatchDisabled]) => {
      if (!editorItem.value || itineraryChanged.value) return
      options.editor.state.itineraryFileIds = [...(ids ?? [])]
      options.editor.state.itineraryAutoMatchDisabled = autoMatchDisabled ?? false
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
      uploadSlots, preselectUploaded },
    itinerary: { changed: itineraryChanged, uploadError, item: itineraryItem,
      candidates: itineraryCandidates, reset: resetItinerary,
      choose: chooseItineraries, previewMatch: previewItineraryMatch, discardMatch: discardItineraryMatch,
      validateSelection: validateItinerarySelection,
      confirm: confirmItinerary, armUpload: armItineraryUpload,
      consumeUpload: consumeItineraryUpload, finishUpload: finishItineraryUpload },
  }
}
