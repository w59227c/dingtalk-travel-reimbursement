<script setup lang="ts">
import { ElDialog, ElDrawer } from 'element-plus'
import 'element-plus/theme-chalk/el-drawer.css'
import { onBeforeUnmount, ref, watch } from 'vue'
import { apiErrorMessage } from '@/api/errors'
import { listReimbursementSubmissionHistory } from '@/api/reimbursements'
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import type { ReimbursementSubmissionHistoryEntry } from '@/types/reimbursements'
import { formatRecordTime } from './formatRecordTime'

const props = defineProps<{
  mobile: boolean
  scope: () => string
  currentId?: string
  busy: boolean
  openingId: string
  detailError: string
}>()
const emit = defineEmits<{ select: [id: string] }>()
const historyVisible = defineModel<boolean>({ required: true })
const historyRecords = ref<ReimbursementSubmissionHistoryEntry[]>([])
const historyError = ref('')
const historyBody = ref<HTMLElement>()
const historyLoading = ref(false)
let historyRequest: AbortController | undefined

async function loadHistory(event?: Event): Promise<void> {
  const trigger = event?.currentTarget
  if (!historyVisible.value || historyLoading.value) return
  const scope = props.scope()
  if (!scope) return
  const request = new AbortController()
  historyRequest = request
  historyLoading.value = true
  try {
    const records = await listReimbursementSubmissionHistory({
      signal: request.signal,
    })
    if (request.signal.aborted || scope !== props.scope()) return
    historyRecords.value = records
    if (historyError.value && trigger && document.activeElement === trigger) {
      historyBody.value?.focus({ preventScroll: true })
    }
    historyError.value = ''
  } catch (error) {
    if (!request.signal.aborted && scope === props.scope()) {
      historyError.value = apiErrorMessage(error, '报销记录加载失败，请重试')
    }
  } finally {
    if (historyRequest === request) {
      historyRequest = undefined
      historyLoading.value = false
    }
  }
}

watch(historyVisible, visible => {
  if (visible) {
    void loadHistory()
    return
  }
  historyRequest?.abort()
  historyRequest = undefined
  historyLoading.value = false
  historyRecords.value = []
  historyError.value = ''
}, { immediate: true, flush: 'sync' })
onBeforeUnmount(() => historyRequest?.abort())
</script>

<template>
  <component
    :is="props.mobile ? ElDrawer : ElDialog"
    v-model="historyVisible"
    title="报销记录"
    v-bind="props.mobile
      ? { direction: 'btt', size: 'min(480px, 78dvh)', class: 'reimbursement-history-drawer' }
      : { width: 'min(520px, calc(100% - 24px))' }"
    destroy-on-close
  >
    <p
      v-if="historyRecords.length"
      class="history-caption"
    >
      本人最近 10 笔成功提交的报销
    </p>
    <div
      ref="historyBody"
      class="history-body"
      tabindex="-1"
    >
      <el-skeleton
        v-if="historyLoading && !historyError"
        :rows="3"
        animated
        aria-label="正在加载报销记录"
      />
      <ActionableAlert
        v-else-if="historyError"
        :message="historyError"
        omit-retry-hint
      >
        <template #actions>
          <PendingActionButton
            type="primary"
            link
            :busy="historyLoading"
            @click="loadHistory"
          >
            重新加载记录
          </PendingActionButton>
        </template>
      </ActionableAlert>
      <p
        v-else-if="!historyRecords.length"
        class="history-state"
      >
        本人暂无成功提交 OA 的报销记录。
      </p>
      <ul
        v-else
        class="record-list"
        data-testid="reimbursement-history"
      >
        <li
          v-for="draft in historyRecords"
          :key="draft.id"
          class="record-row"
        >
          <div class="record-description">
            <div class="record-mainline">
              <strong
                v-if="draft.totalAmount !== undefined"
                class="record-amount"
              >¥{{ draft.totalAmount }}</strong>
              <strong class="record-budget">{{ draft.budgetLabel || '报销明细' }}</strong>
            </div>
            <small>
              <template v-if="draft.kind">{{ draft.kind === 'general' ? '普通费用报销' : '差旅报销' }} · </template>
              <template v-if="draft.beneficiaryName">代报 {{ draft.beneficiaryName }} · </template>
              <template v-if="draft.department">{{ draft.department.name }} · </template>
              <time :datetime="draft.lockedAt">{{ formatRecordTime(draft.lockedAt) }}</time>
              <template v-if="draft.relatedApprovalCount"> · {{ draft.relatedApprovalCount }} 张审批</template>
            </small>
          </div>
          <span
            v-if="draft.id === currentId"
            class="record-action record-current"
          >当前记录</span>
          <el-button
            v-else
            class="record-action"
            link
            type="primary"
            :disabled="busy || Boolean(openingId)"
            :loading="openingId === draft.id"
            @click="emit('select', draft.id)"
          >
            查看明细
          </el-button>
        </li>
      </ul>
      <ActionableAlert
        v-if="detailError"
        :message="detailError"
        class="history-detail-error"
      />
    </div>
  </component>
</template>

<style scoped>
.record-mainline { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 12px; }
.record-budget { overflow-wrap: anywhere; }
.record-mainline .record-amount { color: var(--expense-amount-color); white-space: nowrap; }
:global(.reimbursement-history-drawer.el-drawer.btt) {
  left: 0;
  right: 0;
  width: min(100%, 560px);
  margin-inline: auto;
  border-radius: 14px 14px 0 0;
}
:global(.reimbursement-history-drawer .el-drawer__header) { margin-bottom: 8px; }
:global(.reimbursement-history-drawer .el-drawer__body) { padding-bottom: max(16px, env(safe-area-inset-bottom)); overscroll-behavior: contain; }
.history-caption { margin: 0 0 12px; color: var(--el-text-color-secondary); font-size: var(--expense-font-size-supporting); }
.history-body { block-size: min(280px, 45dvh); overflow: auto; }
.history-detail-error { margin-top: 12px; }
.history-state { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin: 0; color: var(--el-text-color-secondary); }
.record-list {
  padding: 0;
  margin: 0;
  list-style: none;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 12px;
}
.record-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 14px; }
.record-row + .record-row { border-top: 1px solid var(--el-border-color-lighter); }
.record-description { display: grid; gap: 5px; }
.record-description strong { color: var(--el-text-color-primary); }
.record-description small { color: var(--el-text-color-secondary); }
.record-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 64px;
  box-sizing: border-box;
  height: 32px;
  min-height: 32px;
  padding: 2px;
  font-size: var(--expense-font-size-body);
  font-weight: 500;
  line-height: 20px;
  white-space: nowrap;
}
.record-current { color: var(--el-text-color-secondary); }
</style>
