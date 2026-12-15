import { reimbursementPath, settingsPath } from '@/router/locations'
import { ElMessageBox } from 'element-plus'
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { onBeforeRouteLeave, useRouter, type RouteLocationNormalized } from 'vue-router'
import { apiErrorMessage } from '@/api/errors'
import { useAuthStore } from '@/stores/auth'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import { shortNotice } from '@/utils/shortNotice'
import type { ReimbursementEditor } from './useReimbursementEditor'

/** Recheck before routing, warn before unload and refresh stale information on return. */
export function useReimbursementNavigation(editor: ReimbursementEditor) {
  const { session, activity, form, savingFlow, props } = editor
  const { revealAttention } = editor.attention
  const auth = useAuthStore()
  const router = useRouter()
  const drafts = useReimbursementDraftStore()
  const submission = useReimbursementSubmissionStore()
  const { sessionScope, isDisposed, trackedSubmission } = session
  const {
    formReadOnly, expenseItemsCard, localUploadFailureReason, localMaterialWorkPending,
    initializingWorkspace, switchingReimbursement, submitFlowPending, workspaceGuards,
    saving, saveError, saveRequiresReload, templateNeedsAdmin,
  } = activity
  const { formDirty, hasUnsavedUserChanges } = form
  const { flushAutosave, fileOperationPause, saveCoordinator } = savingFlow

  function navigationWorkBlock(allowFailedUploads: boolean): string {
    if (localMaterialWorkPending.value) return '请等待材料处理完成后重试'
    if (expenseItemsCard.value?.hasOpenMaterialEditor) return '请先保存或关闭当前编辑窗口'
    if (!allowFailedUploads && localUploadFailureReason.value) return localUploadFailureReason.value
    if (workspaceGuards.value.navigationBlocked) return '请等待当前操作完成，或先完成部门选择'
    return ''
  }
  let confirmedTemplateLeave: RouteLocationNormalized | undefined
  onBeforeRouteLeave(async (to) => {
    confirmedTemplateLeave = undefined
    const enteringTemplateSettings = auth.isAdmin && templateNeedsAdmin.value
      && to.matched.at(-1)?.path === settingsPath(props.mobile)
    const hasFailedUploads = Boolean(localUploadFailureReason.value)
    const operationBlock = navigationWorkBlock(enteringTemplateSettings)
    if (operationBlock) {
      shortNotice.warning(operationBlock)
      return false
    }
    // Before a workspace can open, default values have no saved draft baseline.
    // They are not employee edits; file failures and pending operations stay guarded above.
    if (!sessionScope() || !drafts.currentDraft
      || (!hasFailedUploads && (!formDirty.value || (formReadOnly.value && !hasUnsavedUserChanges.value))
        && !saveCoordinator.pending.value)) return true
    if (enteringTemplateSettings) {
      if (drafts.busy || saving.value) {
        shortNotice.warning('请等待当前保存或材料处理完成后再进入设置')
        return false
      }
      // Hydrating older saved input can normalize defaults without an employee edit.
      if (!hasUnsavedUserChanges.value && !hasFailedUploads) return true
      const scope = sessionScope()
      const draftId = drafts.currentDraft?.id
      try {
        await ElMessageBox.confirm(
          hasFailedUploads
            ? '进入系统设置会舍弃本页未上传成功的文件及未保存的修改。已上传的材料保留，确认表单后可重新上传。'
            : '当前 OA 表单尚未确认，暂时无法保存本页修改。进入系统设置后，本页尚未保存的修改会被舍弃，请先留存需要的内容。',
          '前往系统设置处理表单',
          { confirmButtonText: '舍弃本页修改并前往设置', cancelButtonText: '保留本页', type: 'warning' },
        )
        const confirmed = !isDisposed() && scope === sessionScope() && draftId === drafts.currentDraft?.id
          && !drafts.busy && !saving.value
        if (confirmed) confirmedTemplateLeave = to
        return confirmed
      } catch { return false }
    }
    if (formReadOnly.value && !saveRequiresReload.value) {
      shortNotice.warning('本页还有未保存的修改，请先处理后再离开。')
      return false
    }
    const scope = sessionScope()
    const draftId = drafts.currentDraft?.id
    try {
      await flushAutosave()
      if (sessionScope() !== scope || drafts.currentDraft?.id !== draftId || formDirty.value) {
        throw new Error('报销内容已变化，请确认保存状态后重试')
      }
      if (localMaterialWorkPending.value) {
        shortNotice.warning('请等待材料处理完成后重试')
        return false
      }
      return true
    } catch (error) {
      if (error === fileOperationPause) {
        shortNotice.warning(fileOperationPause.message)
        return false
      }
      if (sessionScope() !== scope || drafts.currentDraft?.id !== draftId) return false
      saveError.value ||= apiErrorMessage(error, '保存失败，请重试后再离开')
      void revealAttention('save')
      return false
    }
  })
  // Router permission checks and lazy page loading can yield after the leave guard.
  const stopCheckingNavigation = router.beforeResolve((to, from) => {
    const source = from.matched.at(-1)
    if (source?.path !== reimbursementPath(props.mobile) || source === to.matched.at(-1)) return true
    const allowDiscard = to === confirmedTemplateLeave && formReadOnly.value && templateNeedsAdmin.value
    const reason = navigationWorkBlock(allowDiscard)
      || (!allowDiscard && drafts.currentDraft && hasUnsavedUserChanges.value
        ? '本页还有未保存的修改，请先处理后再离开。' : '')
    if (!reason) return true
    shortNotice.warning(reason)
    return false
  })

  function warnBeforeUnload(event: BeforeUnloadEvent): void {
    if (drafts.currentDraft && (hasUnsavedUserChanges.value || localUploadFailureReason.value
      || localMaterialWorkPending.value || expenseItemsCard.value?.hasOpenMaterialEditor)) {
      event.preventDefault()
      event.returnValue = ''
    }
  }
  const pageReloadBlock = computed(() => navigationWorkBlock(false)
    || (drafts.busy || saving.value || saveCoordinator.pending.value || submission.submitting ? '请等待当前操作完成' : '')
    || (drafts.currentDraft && hasUnsavedUserChanges.value ? '本页还有未保存的修改' : ''))

  function reloadPage(): void {
    if (!pageReloadBlock.value) window.location.reload()
  }

  function recoverSettingsEntry(): void {
    const error = auth.settingsEntryError
    if (!error) return
    if (error.retryTarget) void router.push(error.retryTarget)
    else reloadPage()
  }

  let lastBackgroundOptionsRefreshAt = 0

  function refreshOnForeground(): void {
    if (document.visibilityState !== 'visible' || !sessionScope() || isDisposed()
      || initializingWorkspace.value || switchingReimbursement.value || submitFlowPending.value) return
    if (trackedSubmission.value) {
      const record = submission.submission
      if (record?.status === 'MANUAL_REVIEW' && !submission.submitting) {
        void submission.pollNow().catch(() => undefined)
      }
      return
    }
    if (drafts.busy || saving.value
      || drafts.currentDraft?.status === 'LOCKED'
      || Date.now() - lastBackgroundOptionsRefreshAt < 30_000) return
    lastBackgroundOptionsRefreshAt = Date.now()
    void drafts.loadReimbursementOptions({ background: true })
  }

  onMounted(() => {
    window.addEventListener('beforeunload', warnBeforeUnload)
    window.addEventListener('focus', refreshOnForeground)
    document.addEventListener('visibilitychange', refreshOnForeground)
  })
  onBeforeUnmount(() => {
    stopCheckingNavigation()
    window.removeEventListener('beforeunload', warnBeforeUnload)
    window.removeEventListener('focus', refreshOnForeground)
    document.removeEventListener('visibilitychange', refreshOnForeground)
  })
  return { recoverSettingsEntry, pageReloadBlock, reloadPage }
}
