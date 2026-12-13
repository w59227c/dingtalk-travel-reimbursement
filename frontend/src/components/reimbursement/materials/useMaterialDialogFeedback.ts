import { nextTick, onBeforeUnmount, watch } from 'vue'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { closeShortNotice, shortNotice } from '@/utils/shortNotice'

export type MaterialDialogFeedback = ReturnType<typeof useMaterialDialogFeedback>

/** Keep deferred messages scoped to the draft and wait through dialog close animations. */
export function useMaterialDialogFeedback(dialogs: {
  association: () => boolean
  'expense-association': () => boolean
  expense: () => boolean
  material: () => boolean
  preview: () => boolean
}) {
  const drafts = useReimbursementDraftStore()
  type MaterialDialog = keyof typeof dialogs
  const openedMaterialDialogs = new Set<MaterialDialog>()
  let pendingMaterialNotice: { type: 'error' | 'warning'; message: string; draftId?: string } | undefined
  for (const dialog of Object.keys(dialogs) as MaterialDialog[]) {
    const visible = dialogs[dialog]
    watch(visible, (open) => {
      if (!open) return
      openedMaterialDialogs.add(dialog)
      closeShortNotice()
    })
  }

  function materialDialogOpen(): boolean {
    return openedMaterialDialogs.size > 0 || Object.values(dialogs).some(visible => visible())
  }

  function notifyMaterialResult(type: 'error' | 'warning', message: string): void {
    if (materialDialogOpen()) pendingMaterialNotice = { type, message, draftId: drafts.currentDraft?.id }
    else shortNotice[type](message)
  }

  async function finishMaterialDialog(dialog: MaterialDialog): Promise<void> {
    openedMaterialDialogs.delete(dialog)
    if (!pendingMaterialNotice) return
    await nextTick()
    if (!pendingMaterialNotice || materialDialogOpen()) return
    const notice = pendingMaterialNotice
    pendingMaterialNotice = undefined
    if (notice.draftId === drafts.currentDraft?.id) shortNotice[notice.type](notice.message)
  }

  onBeforeUnmount(() => { pendingMaterialNotice = undefined })
  return {
    materialDialogOpen, notifyMaterialResult, finishMaterialDialog,
    canShowSuccess: () => !dialogs.preview() && !dialogs.association() && !dialogs.expense() && !dialogs.material(),
  }
}
