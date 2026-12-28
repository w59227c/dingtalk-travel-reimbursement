<script setup lang="ts">
import { ArrowDown, ArrowUp } from '@element-plus/icons-vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { apiErrorCode, apiErrorMessage } from '@/api/errors'
import {
  listRequestLogs, listSystemEvents, type DiagnosticExportSelection,
  type DiagnosticHours, type RequestListCursor,
  type RequestLogFilters, type RequestLogSummary, type SystemLogEvent,
} from '@/api/requestDiagnostics'
import type { DirectoryEntry } from '@/api/settings'
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import { useAuthStore } from '@/stores/auth'
import DiagnosticExportButton from './DiagnosticExportButton.vue'
import RequestLogEmployeeFilter from './RequestLogEmployeeFilter.vue'
import { categoryLabels, compareLogPositions, dateFormat, requestSummaryLabel } from './requestLogPresentation'

const props = defineProps<{
  view: 'requests' | 'system'
  mobile: boolean
  expandedRequestIds?: ReadonlySet<string>
}>()
const emit = defineEmits<{
  inspect: [id: string]
  dismiss: [ids?: string[]]
  refreshStart: []
  refreshFailed: []
  refreshDetails: [ids: string[]]
}>()
const auth = useAuthStore()
const hours = ref<DiagnosticHours>(props.view === 'requests' ? 24 : 168)
const category = ref<RequestLogFilters['category']>('all')
const outcome = ref<RequestLogFilters['outcome']>('abnormal')
const employee = ref<DirectoryEntry | null>(null)
const requestFilters = computed<RequestLogFilters>(() => ({
  hours: hours.value, category: category.value, outcome: outcome.value,
  ...(employee.value ? { employeeId: employee.value.id } : {}),
}))
const exportSelection = computed<DiagnosticExportSelection>(() => props.view === 'system'
  ? { scope: 'system', hours: hours.value }
  : { scope: 'requests', ...requestFilters.value })
const requests = ref<RequestLogSummary[]>([])
const incidents = ref<SystemLogEvent[]>([])
const requestCursor = ref<RequestListCursor | null>(null)
const systemCursor = ref<number | null>(null)
const loading = ref(false)
const loaded = ref(false)
const error = ref('')
const feedbackId = useId()
const feedback = ref<HTMLElement>()
const browser = ref<HTMLElement>()
const visibleList = ref<HTMLElement>()
const collapseSpace = ref(0)
let disclosureAnchor: { button: HTMLElement; viewportTop: number; pageTop: number } | undefined
let listResizeObserver: ResizeObserver | undefined
let controller: AbortController | undefined
let retryMore = false

const periods = [
  { value: 1, label: '最近 1 小时' }, { value: 24, label: '最近 24 小时' },
  { value: 168, label: '最近 7 天' }, { value: 336, label: '最近 14 天' },
]
const outcomes = {
  abnormal: '异常', all: '全部结果', failure: '失败', warning: '待处理',
  success: '成功', processing: '处理中',
}
const systemLabels: Record<SystemLogEvent['code'], { title: string; impact: string }> = {
  OCR_STARTUP: { title: 'OCR 启动失败', impact: '进程启动时未能加载识别服务。' },
  OA_WORKER_POLL: { title: 'OA 后台取任务失败', impact: '待处理的 OA 提交可能延迟。' },
  CALENDAR_FETCH: { title: '节假日获取未完成', impact: '年度安排可能尚未补齐，可到节假日设置查看。' },
  CALENDAR_SCHEDULER: { title: '节假日自动检查失败', impact: '年度安排的自动获取可能延迟。' },
  SERVICE_READINESS: { title: '服务就绪检查未通过', impact: '报销服务的部分功能可能暂时不可用。' },
  TEMP_FILE_CLEANUP: { title: '临时文件清理异常', impact: '过期临时文件可能尚未清理。' },
  STAGING_CLEANUP: { title: '过期报销材料清理异常', impact: '过期材料可能仍占用存储。' },
}
const reasonLabels: Record<string, string> = {
  database: '数据库', excelTemplate: 'Excel 模板', tempStorage: '临时存储',
  reimbursementStaging: '报销材料存储', ocr: 'OCR 环境', dingtalkConfiguration: '钉钉应用配置',
  network: '上游网络异常', timeout: '上游响应超时', rate_limited: '上游限流', access: '上游拒绝访问',
  invalid: '年度数据未通过校验', unavailable: '上游尚未发布年度数据', storage: '保存未完成',
}

function reset(): void {
  releaseDisclosureAnchor()
  controller?.abort()
  controller = undefined
  requests.value = []
  incidents.value = []
  requestCursor.value = null
  systemCursor.value = null
  loading.value = false
  loaded.value = false
  error.value = ''
  retryMore = false
  collapseSpace.value = 0
}

async function load(more = false, refresh = false): Promise<boolean> {
  if (!auth.isAdmin || ((more || refresh) && loading.value)) return false
  if (!more && !refresh) reset()
  else controller?.abort()
  const pending = new AbortController()
  controller = pending
  loading.value = true
  const replaceSnapshot = refresh && !more
  const refreshOpenDetails = replaceSnapshot && props.view === 'requests'
  if (refreshOpenDetails) emit('refreshStart')
  try {
    if (props.view === 'requests') {
      const filters = requestFilters.value
      const previousEnd = replaceSnapshot ? requests.value.at(-1) : undefined
      let page = await listRequestLogs(
        filters,
        pending.signal, more ? requestCursor.value ?? undefined : undefined,
      )
      const items = [...page.items]
      while (controller === pending && previousEnd && page.nextCursor) {
        const last = items.at(-1)
        if (!last || compareLogPositions(last, previousEnd) <= 0) break
        page = await listRequestLogs(filters, pending.signal, page.nextCursor)
        items.push(...page.items)
      }
      if (controller !== pending) return false
      requests.value = more ? [...requests.value, ...items] : items
      requestCursor.value = page.nextCursor
      const visibleIds = new Set(requests.value.map(entry => entry.requestId))
      const removed = [...props.expandedRequestIds ?? []].filter(id => !visibleIds.has(id))
      if (removed.length) emit('dismiss', removed)
      if (refreshOpenDetails) {
        emit('refreshDetails', items
          .filter(entry => props.expandedRequestIds?.has(entry.requestId))
          .map(entry => entry.requestId))
      }
    } else {
      const range = hours.value
      const previousEnd = replaceSnapshot ? incidents.value.at(-1) : undefined
      let page = await listSystemEvents(
        range, pending.signal, more ? systemCursor.value ?? undefined : undefined,
      )
      const items = [...page.items]
      while (controller === pending && previousEnd && page.nextBeforeId !== null) {
        const last = items.at(-1)
        if (!last || last.id <= previousEnd.id) break
        page = await listSystemEvents(range, pending.signal, page.nextBeforeId)
        items.push(...page.items)
      }
      if (controller !== pending) return false
      incidents.value = more ? [...incidents.value, ...items] : items
      systemCursor.value = page.nextBeforeId
    }
    loaded.value = true
    error.value = ''
    return true
  } catch (failure) {
    if (controller !== pending) return false
    if (refreshOpenDetails) emit('refreshFailed')
    const expired = apiErrorCode(failure) === 'REQUEST_LOG_CURSOR_EXPIRED'
    retryMore = more && !expired
    error.value = apiErrorMessage(failure, '诊断记录暂时无法读取，请重试')
    return false
  } finally {
    if (controller === pending) {
      controller = undefined
      loading.value = false
    }
  }
}

async function refreshOrRetry(): Promise<void> {
  const more = Boolean(error.value) && retryMore
  await load(more, !more)
}

async function loadMore(event: MouseEvent): Promise<void> {
  const button = event.currentTarget
  const restoreFocus = event.detail === 0 && document.activeElement === button
  const applied = await load(true)
  if (!applied || !restoreFocus || requestCursor.value || systemCursor.value) return
  await nextTick()
  if (document.activeElement === button || document.activeElement === document.body) {
    visibleList.value?.focus({ preventScroll: true })
  }
}

function requiredCollapseSpace(top: number): number {
  const pageHeight = document.documentElement.scrollHeight - collapseSpace.value
  return Math.max(0, Math.ceil(top + window.innerHeight - pageHeight))
}

function releaseCollapseSpace(): void {
  if (!collapseSpace.value || !browser.value?.getClientRects().length) return
  collapseSpace.value = Math.min(collapseSpace.value, requiredCollapseSpace(window.scrollY))
}

function releaseDisclosureAnchor(): void {
  disclosureAnchor = undefined
}

function onScroll(): void {
  releaseCollapseSpace()
  const anchor = disclosureAnchor
  if (!anchor) return
  const top = anchor.button.getBoundingClientRect().top
  if (Math.abs(top + window.scrollY - anchor.pageTop) <= 1 && Math.abs(top - anchor.viewportTop) > 1) {
    releaseDisclosureAnchor()
  }
}

function stabilizeDisclosure(): void {
  const anchor = disclosureAnchor
  if (!anchor) return
  if (!anchor.button.getClientRects().length) {
    releaseDisclosureAnchor()
    return
  }
  const top = anchor.button.getBoundingClientRect().top
  const pageTop = top + window.scrollY
  if (Math.abs(pageTop - anchor.pageTop) <= 1) return
  anchor.pageTop = pageTop
  // An earlier timeline can finish loading above the most recently opened row.
  // Only correct the portion the browser's own scroll anchoring did not handle.
  const shift = top - anchor.viewportTop
  if (Math.abs(shift) > 1) window.scrollBy({ top: shift, behavior: 'instant' })
}

async function inspect(id: string, event: MouseEvent): Promise<void> {
  const closing = props.expandedRequestIds?.has(id)
  const top = window.scrollY
  const button = event.currentTarget
  releaseDisclosureAnchor()
  if (!closing && button instanceof HTMLElement) {
    const viewportTop = button.getBoundingClientRect().top
    disclosureAnchor = { button, viewportTop, pageTop: top + viewportTop }
  }
  emit('inspect', id)
  if (!closing) return
  // A shorter page can clamp the viewport when the last detail is closed.
  await nextTick()
  if (!browser.value?.isConnected) return
  collapseSpace.value = requiredCollapseSpace(top)
  await nextTick()
  if (Math.abs(window.scrollY - top) > 1) window.scrollTo({ top, behavior: 'instant' })
}

function reloadFilteredRecords(): void {
  if (props.expandedRequestIds?.size) emit('dismiss')
  void load()
}

function filterEmployee(entry: DirectoryEntry | null): void {
  const changed = entry?.id !== employee.value?.id
  employee.value = entry
  if (!changed) return
  reloadFilteredRecords()
}

watch([hours, category, outcome], reloadFilteredRecords)
watch([() => auth.isAdmin, () => auth.session?.csrfToken], () => {
  employee.value = null
  reset()
  if (auth.isAdmin) void load()
}, { immediate: true, flush: 'sync' })
watch([visibleList, feedback], ([list, status]) => {
  listResizeObserver?.disconnect()
  if (props.view !== 'requests' || !list || typeof ResizeObserver === 'undefined') return
  listResizeObserver ??= new ResizeObserver(stabilizeDisclosure)
  listResizeObserver.observe(list)
  if (status) listResizeObserver.observe(status)
})
const userMovement = ['pointerdown', 'wheel', 'touchmove', 'keydown', 'resize'] as const
onMounted(() => {
  if (props.view !== 'requests') return
  window.addEventListener('scroll', onScroll, { passive: true })
  for (const event of userMovement) window.addEventListener(event, releaseDisclosureAnchor, { passive: true })
})
onBeforeUnmount(() => {
  window.removeEventListener('scroll', onScroll)
  for (const event of userMovement) window.removeEventListener(event, releaseDisclosureAnchor)
  listResizeObserver?.disconnect()
  reset()
})
</script>

<template>
  <div
    ref="browser"
    class="diagnostic-browser"
    :class="{ 'diagnostic-browser--mobile': mobile }"
    :style="{ paddingBlockEnd: collapseSpace ? `${collapseSpace}px` : undefined }"
  >
    <div class="diagnostic-browser__filters">
      <div
        class="diagnostic-browser__fields"
        :class="{ 'diagnostic-browser__fields--requests': view === 'requests' }"
      >
        <label>
          <span>时间范围</span>
          <el-select
            v-model="hours"
            aria-label="时间范围"
          >
            <el-option
              v-for="period in periods"
              :key="period.value"
              v-bind="period"
            />
          </el-select>
        </label>
        <template v-if="view === 'requests'">
          <label>
            <span>业务</span>
            <el-select
              v-model="category"
              aria-label="业务"
            >
              <el-option
                value="all"
                label="全部业务"
              />
              <el-option
                v-for="(label, key) in categoryLabels"
                :key="key"
                :value="key"
                :label="label"
              />
            </el-select>
          </label>
          <label>
            <span>结果</span>
            <el-select
              v-model="outcome"
              aria-label="结果"
            >
              <el-option
                v-for="(label, key) in outcomes"
                :key="key"
                :value="key"
                :label="label"
              />
            </el-select>
          </label>
        </template>
      </div>
      <div class="diagnostic-browser__actions">
        <PendingActionButton
          plain
          class="diagnostic-browser__refresh"
          :type="error ? 'primary' : undefined"
          :busy="loading"
          :aria-describedby="error ? feedbackId : undefined"
          @click="refreshOrRetry"
        >
          {{ error ? '重试读取' : '刷新列表' }}
        </PendingActionButton>
        <DiagnosticExportButton :selection="exportSelection" />
      </div>
    </div>
    <RequestLogEmployeeFilter
      v-if="view === 'requests'"
      class="diagnostic-browser__employee"
      :model-value="employee"
      :mobile="mobile"
      @update:model-value="filterEmployee"
    />
    <div
      ref="feedback"
      class="diagnostic-browser__feedback"
    >
      <ActionableAlert
        v-if="error"
        :message="error"
        :message-id="feedbackId"
        omit-retry-hint
      >
        <span v-if="loaded && (requests.length || incidents.length)"> · 显示上次查询</span>
      </ActionableAlert>
      <p
        v-else-if="loading || loaded"
        class="field-help"
        role="status"
      >
        {{ loading ? (loaded ? '正在更新，上次查询结果仍保留。' : '正在读取记录…')
          : requests.length || incidents.length ? `已读取 ${requests.length || incidents.length} 条记录`
            : view === 'system' ? '所选时间内暂无系统事件。' : '当前筛选条件下暂无请求记录。' }}
      </p>
    </div>
    <ul
      v-if="view === 'requests' && requests.length"
      ref="visibleList"
      class="diagnostic-browser__list"
      aria-label="请求记录"
      tabindex="-1"
    >
      <li
        v-for="entry in requests"
        :key="entry.requestId"
        class="diagnostic-browser__row"
        :data-request-id="entry.requestId"
      >
        <div class="diagnostic-browser__main">
          <strong>{{ requestSummaryLabel(entry) }}</strong>
          <span class="reference-number">{{ entry.requestId }}</span>
        </div>
        <div class="diagnostic-browser__meta">
          <time :datetime="entry.at">{{ dateFormat.format(new Date(entry.at)) }}</time>
          <span v-if="entry.durationMs !== undefined">总耗时 {{ entry.durationMs }} ms</span>
        </div>
        <el-button
          class="diagnostic-browser__timeline-toggle"
          type="primary"
          link
          :icon="expandedRequestIds?.has(entry.requestId) ? ArrowUp : ArrowDown"
          :aria-label="expandedRequestIds?.has(entry.requestId) ? '收起时间线' : '查看时间线'"
          :title="expandedRequestIds?.has(entry.requestId) ? '收起时间线' : '查看时间线'"
          :aria-expanded="expandedRequestIds?.has(entry.requestId) ?? false"
          @click="inspect(entry.requestId, $event)"
        />
        <div
          v-if="expandedRequestIds?.has(entry.requestId)"
          class="diagnostic-browser__details"
        >
          <slot :request-id="entry.requestId" />
        </div>
      </li>
    </ul>
    <ul
      v-if="view === 'system' && incidents.length"
      ref="visibleList"
      class="diagnostic-browser__list"
      aria-label="系统事件"
      tabindex="-1"
    >
      <li
        v-for="event in incidents"
        :key="event.id"
        class="diagnostic-browser__row diagnostic-browser__row--system"
      >
        <div class="diagnostic-browser__main">
          <strong>{{ event.year ? `${event.year} 年 ` : '' }}{{ systemLabels[event.code].title }}</strong>
          <span v-if="!event.resolvedAt">{{ systemLabels[event.code].impact }}</span>
          <span v-if="event.reason">
            {{ event.resolvedAt ? '上次故障 ' : '' }}{{ event.reason.split(',').map(key => reasonLabels[key] ?? key).join('、') }}
          </span>
        </div>
        <div class="diagnostic-browser__meta">
          <strong>{{ event.resolvedAt ? '已恢复' : '未记录恢复' }} · {{ event.occurrences }} 次</strong>
          <span>首次发生 <time :datetime="event.firstAt">{{ dateFormat.format(new Date(event.firstAt)) }}</time></span>
          <span v-if="event.occurrences > 1">最近发生 <time :datetime="event.lastAt">{{ dateFormat.format(new Date(event.lastAt)) }}</time></span>
          <span v-if="event.resolvedAt">恢复时间 <time :datetime="event.resolvedAt">{{ dateFormat.format(new Date(event.resolvedAt)) }}</time></span>
        </div>
      </li>
    </ul>
    <div
      v-if="requestCursor || systemCursor"
      class="settings-card-actions"
    >
      <el-button
        plain
        :loading="loading"
        @click="loadMore"
      >
        加载更多
      </el-button>
    </div>
  </div>
</template>

<style scoped>
.diagnostic-browser {
  container: diagnostic-browser / inline-size;
  --request-log-action-width: 44px;
  --request-log-column-gap: 16px;
}
.diagnostic-browser__filters {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 8px 12px;
  margin-block-end: 12px;
}
.diagnostic-browser__fields {
  display: grid;
  gap: 8px;
  flex: 0 1 154px;
  min-inline-size: 0;
}
.diagnostic-browser__fields--requests {
  flex: 1 1 352px;
  grid-template-columns: minmax(132px, 1fr) repeat(2, minmax(0, 1fr));
}
@container diagnostic-browser (width < 352px) {
  .diagnostic-browser__fields--requests {
    grid-template-columns: repeat(auto-fit, minmax(min(126px, 100%), 1fr));
  }
}
.diagnostic-browser__filters label {
  min-inline-size: 0;
  display: grid;
  gap: 4px;
}
.diagnostic-browser__filters label > span { color: var(--el-text-color-regular); font-size: var(--expense-font-size-supporting); }
.diagnostic-browser__filters .el-select { width: 100%; }
.diagnostic-browser__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  max-inline-size: 100%;
  margin-inline-start: auto;
}
.diagnostic-browser__actions :deep(.el-button + .el-button) { margin-inline-start: 0; }
.diagnostic-browser__refresh { inline-size: 110px; }
.diagnostic-browser__employee { margin-block-end: 12px; }
.diagnostic-browser__feedback:not(:empty) { margin-block-end: 8px; }
.diagnostic-browser__list { margin: 0; padding: 0; list-style: none; }
.diagnostic-browser__row {
  display: grid;
  grid-template-columns: minmax(0, 1fr)
    calc(50% - var(--request-log-action-width) - var(--request-log-column-gap))
    var(--request-log-action-width);
  align-items: center;
  gap: 8px var(--request-log-column-gap);
  padding: 12px 0;
  border-bottom: 1px solid var(--el-border-color-lighter);
  overflow-wrap: anywhere;
}
.diagnostic-browser__row--system { grid-template-columns: minmax(0, 1fr) minmax(0, 270px); }
.diagnostic-browser__timeline-toggle.el-button {
  justify-self: end;
  width: var(--request-log-action-width);
  height: 32px;
  padding: 0;
  font-size: 18px;
}
.diagnostic-browser__timeline-toggle:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.diagnostic-browser__details {
  grid-column: 1 / -1;
  min-width: 0;
}
.diagnostic-browser__main, .diagnostic-browser__meta { display: grid; gap: 2px; min-width: 0; }
.diagnostic-browser__main > span, .diagnostic-browser__meta { font-size: var(--expense-font-size-supporting); color: var(--expense-supporting-text-color); }
.diagnostic-browser__main > .reference-number { color: var(--expense-reference-on-white); font-size: var(--expense-font-size-meta); }
.diagnostic-browser--mobile :deep(.el-select__wrapper), .diagnostic-browser--mobile .el-button { min-height: 44px; }
@container diagnostic-browser (width < 540px) {
  .diagnostic-browser__row { grid-template-columns: minmax(0, 1fr) auto; }
  .diagnostic-browser__main, .diagnostic-browser__meta { grid-column: 1; }
  .diagnostic-browser__timeline-toggle { grid-column: 2; grid-row: 1 / span 2; }
  .diagnostic-browser__row--system { grid-template-columns: minmax(0, 1fr); }
}
</style>
