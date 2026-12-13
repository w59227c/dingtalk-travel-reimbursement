<script setup lang="ts">
import { computed } from 'vue'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ReimbursementOperationState } from '../reimbursementOperationPolicy'

const props = defineProps<{
  activity: Pick<ReimbursementOperationState['activity'], 'initializing' | 'switchingEmployee' | 'saving' | 'verifyingApprovals'>
  loadFailed: boolean
  saveFailed: boolean
  dirty: boolean
  readonly: boolean
}>()
const drafts = useReimbursementDraftStore()

const workspaceStatus = computed(() => {
  const { activity } = props
  if (activity.initializing) return 'loading'
  if (props.loadFailed) return 'loadFailed'
  if (activity.switchingEmployee) return 'switching'
  if (props.saveFailed) return 'saveFailed'
  if (drafts.currentDraft?.status === 'LOCKED') return 'locked'
  if (props.readonly) return 'readonly'
  if (activity.saving || activity.verifyingApprovals) return 'saving'
  return props.dirty ? 'pending' : 'saved'
})
const workspaceStatusLabels = {
  loading: '加载中', loadFailed: '未载入', saveFailed: '未保存', locked: '已锁定', readonly: '仅查看',
  switching: '切换中', saving: '保存中', pending: '待保存', saved: '已保存',
}
</script>

<template>
  <span
    class="save-indicator"
    :data-state="workspaceStatus"
    :data-testid="activity.initializing || (!readonly && !saveFailed) ? 'autosave-status' : 'workspace-status'"
    role="status"
  >
    {{ workspaceStatusLabels[workspaceStatus] }}
  </span>
</template>

<style scoped>
.save-indicator {
  display: inline-flex;
  flex: 0 0 64px;
  align-items: center;
  gap: 6px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--el-fill-color);
  color: var(--expense-save-indicator-text-color);
  font-size: var(--expense-font-size-meta);
  line-height: 18px;
  white-space: nowrap;
}
.save-indicator::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: var(--expense-save-indicator-dot-color); }
.save-indicator[data-state='saved']::before { background: var(--expense-success-text-color); }
.save-indicator:is([data-state='saving'], [data-state='switching'])::before { background: var(--el-color-primary); }
.save-indicator:is([data-state='saveFailed'], [data-state='loadFailed'])::before { background: var(--el-color-danger); }
</style>
