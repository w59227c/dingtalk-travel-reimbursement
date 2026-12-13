import { ElMessageBox } from 'element-plus'
import { computed } from 'vue'
import { needsLocalUploadAction } from './materialUploadBatch'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { shortNotice } from '@/utils/shortNotice'
import { type MaterialOperations } from './useMaterialOperations'
import { type MaterialRecognition } from './useMaterialRecognition'

export function useMaterialRemoval(operations: MaterialOperations, recognition: MaterialRecognition) {
  const expense = useExpenseStore()
  const drafts = useReimbursementDraftStore()
  const {
    clearFilesWaitingReason, durableFiles, beginDurableOperation, acceptsDurableOperation, finishDurableOperation,
    batchFiles, batchPhase, durableOperating, readableOperationError,
  } = operations
  const { durableActionDisabledReason, forgetDeletedFile, recordFileFailure } = recognition
  const { materialDeleteDisabledReason } = recognition.status
  const clearableDurableFiles = computed(() => durableFiles.value.filter((file) => ['ACTIVE', 'DELETING'].includes(file.status)))
  const clearFilesDisabledReason = computed(() => durableActionDisabledReason.value || clearFilesWaitingReason.value)

  async function clearDurableFiles(): Promise<void> {
    if (clearFilesDisabledReason.value || !clearableDurableFiles.value.length) return
    const scope = beginDurableOperation()
    if (!scope) return
    let deletedCount = 0
    operations.startClear(scope)
    try {
      // File reads carry the draft revision from the same database snapshot.
      // Never replace the scope of an already confirmed bulk deletion.
      const revision = drafts.currentDraft!.revision
      const refresh = async () => {
        const before = drafts.fileReadVersion
        const outcome = await drafts.refreshCurrentFiles()
        if (!acceptsDurableOperation(scope)) return false
        if (outcome === 'revision-changed' || drafts.currentDraft?.revision !== revision) {
          drafts.mutationError = '报销内容已更新，请核对最新报销内容后再清空文件'
          drafts.revisionConflict = true
          return false
        }
        if (before === drafts.fileReadVersion) throw new Error('材料状态未确认，请重新清空文件')
        if (clearFilesWaitingReason.value) {
          shortNotice.info(clearFilesWaitingReason.value)
          return false
        }
        return true
      }
      if (!await refresh() || !clearableDurableFiles.value.length) return
      const targets = [...clearableDurableFiles.value]
      const sourceIds = new Set(targets.map(file => file.id))
      const linkedCount = expense.items.filter(item => sourceIds.has(item.sourceFileId ?? '')).length
      const signature = () => JSON.stringify([clearableDurableFiles.value, expense.buildDraftExpenseItems()])
      const confirmed = signature()
      try {
        const linkedNote = linkedCount ? `其中 ${linkedCount} 条由票据生成的费用明细也会移除。` : ''
        await ElMessageBox.confirm(
          `将删除本次报销的 ${targets.length} 个已上传文件，包括发票和各类证明材料。${linkedNote}手工费用、基本信息和关联审批会保留，费用与已删除材料的关联将移除。此操作不能撤销。`,
          '清空已上传文件',
          { confirmButtonText: '确认清空', cancelButtonText: '取消', type: 'warning' },
        )
      } catch { return }
      if (!acceptsDurableOperation(scope) || !await refresh()) return
      if (confirmed !== signature()) {
        shortNotice.info('材料或费用已变化，请重新确认清空范围')
        return
      }
      try {
        const result = await drafts.clearFiles(revision)
        if (!acceptsDurableOperation(scope)) return
        if (result.draftId !== scope.draftId) throw new Error('清空结果与当前报销不一致')
      } catch (error) {
        if (!acceptsDurableOperation(scope)) return
        // The store reloads authoritative state after an uncertain/partial deletion.
        for (const file of targets) {
          const remaining = drafts.files.find((current) => current.id === file.id)
          if (!remaining || remaining.status === 'DELETING') {
            forgetDeletedFile(file.id)
            expense.removeDraftFileAssociation(file.id)
            deletedCount += 1
          }
        }
        drafts.mutationError ||= readableOperationError(error, '清空未完成，请重试；剩余文件已保留')
        return
      }
      for (const file of targets) {
        forgetDeletedFile(file.id)
        expense.removeDraftFileAssociation(file.id)
        deletedCount += 1
      }
      batchFiles.value = batchFiles.value.filter(needsLocalUploadAction)
      batchPhase.value = batchFiles.value.length ? 'done' : null
      shortNotice.success(`已清空 ${deletedCount} 个上传文件，手工费用和基本信息已保留`)
    } catch (error) {
      if (acceptsDurableOperation(scope)) drafts.mutationError = readableOperationError(error, '材料读取失败，请重试')
    } finally {
      if (operations.current(scope)) {
        operations.finishBatch(scope)
        if (deletedCount) void expense.refreshCalculations()
      }
      finishDurableOperation(scope)
    }
  }

  async function removeDurableFile(file: ReimbursementDraftFile): Promise<void> {
    if (materialDeleteDisabledReason(file)) return
    const scope = beginDurableOperation()
    if (!scope) return
    const linked = expense.items.some((item) => item.sourceFileId === file.id)
    durableOperating.value = true
    try {
      if (linked && file.status === 'ACTIVE') {
        try {
          await ElMessageBox.confirm(
            '该票据已关联一条费用明细。删除文件会同时移除当前费用明细，是否继续？',
            '确认删除票据',
            {
              confirmButtonText: '删除',
              cancelButtonText: '取消',
              type: 'warning',
            },
          )
        } catch {
          return
        }
      }
      if (!acceptsDurableOperation(scope)) return
      if (drafts.runningOcrFiles.some(current => current.id === file.id)) {
        shortNotice.info('材料识别中，完成后可删除')
        return
      }
      const result = await drafts.removeFile(file.id)
      if (
        !acceptsDurableOperation(scope)
        || result.draftId !== scope.draftId
        || result.deletedFileId !== file.id
      ) return
      forgetDeletedFile(file.id)
      expense.removeDraftFileAssociation(file.id)
      shortNotice.success('已从本次报销移除该文件')
      void expense.refreshCalculations()
    } catch (error) {
      if (!acceptsDurableOperation(scope)) return
      const remaining = drafts.files.find((current) => current.id === file.id)
      if (!remaining) {
        forgetDeletedFile(file.id)
        expense.removeDraftFileAssociation(file.id)
        drafts.mutationError = ''
        shortNotice.success('文件已删除，相关费用明细已更新')
        void expense.refreshCalculations()
        return
      }
      if (remaining.status === 'DELETING') {
        // The deletion intent already detached the file on the server. Keep its
        // cleanup retry visible without sending obsolete expense references.
        forgetDeletedFile(file.id)
        expense.removeDraftFileAssociation(file.id)
        void expense.refreshCalculations()
      }
      recordFileFailure(file.id, readableOperationError(error, '文件删除失败，请重试'))
    } finally {
      finishDurableOperation(scope)
    }
  }

  return { clearableDurableFiles, clearFilesDisabledReason, clearDurableFiles, removeDurableFile }
}
