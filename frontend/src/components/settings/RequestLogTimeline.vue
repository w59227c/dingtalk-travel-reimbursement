<script setup lang="ts">
import { Check, CopyDocument } from '@element-plus/icons-vue'
import { computed, nextTick, ref, watch } from 'vue'
import type { RequestLogEvent, RequestLogPage } from '@/api/requestDiagnostics'
import ActionableAlert from '@/components/ActionableAlert.vue'
import CopyableReference from '@/components/CopyableReference.vue'
import DiagnosticExportButton from './DiagnosticExportButton.vue'
import {
  dateFormat, eventKinds, eventTechnicalDetails, failureKindLabel, incompleteReasons, ocrStageLabels, ocrStageResult,
  operationLabel, statusLabel, timelineType, type ListRefreshState,
} from './requestLogPresentation'

const props = defineProps<{
  result?: RequestLogPage
  loading: boolean
  error: string
  mobile: boolean
  stale?: boolean
  listRefresh?: ListRefreshState
}>()
const emit = defineEmits<{
  retry: []
  more: [id: number]
  source: [id: string, event: MouseEvent]
}>()
const copied = ref(false)
const manualSummary = ref('')
const resultRegion = ref<HTMLElement>()

const activityDetails = computed<[string, number][]>(() => {
  const activity = props.result?.activity
  if (!activity) return []
  const details: [string, number][] = [['记录事件', activity.events]]
  if (activity.dingtalkAttempts) details.push(['钉钉调用尝试', activity.dingtalkAttempts], ['其中重试', activity.dingtalkRetries])
  if (activity.oaAttempts) details.push(['OA 后台处理', activity.oaAttempts])
  return details
})
const summaryStatus = computed(() => {
  const latest = props.result?.latest
  if (!latest) return ''
  return `${props.stale ? '上次查询' : '最近记录'} · ${statusLabel(latest) || eventKinds[latest.kind]}`
})
const refreshNote = computed(() => {
  if (!props.stale) return ''
  if (props.listRefresh === 'loading') return '正在更新列表…'
  if (props.listRefresh === 'failed') return '列表更新失败'
  if (props.loading) return '正在更新…'
  return props.error ? '详情更新失败' : ''
})
watch([() => props.result, summaryStatus, refreshNote], () => {
  copied.value = false
  manualSummary.value = ''
})
watch(copied, (value, _, onCleanup) => {
  if (!value) return
  const timer = window.setTimeout(() => { copied.value = false }, 1600)
  onCleanup(() => window.clearTimeout(timer))
})

let paginationTrigger: HTMLElement | undefined
watch([() => props.loading, () => props.stale], async ([loading, stale]) => {
  if (stale) paginationTrigger = undefined
  if (loading || !paginationTrigger) return
  const button = paginationTrigger
  paginationTrigger = undefined
  if (props.result?.nextAfterId !== null) return
  await nextTick()
  if (document.activeElement === button || document.activeElement === document.body) {
    resultRegion.value?.focus({ preventScroll: true })
  }
})

function loadMoreEvents(event: MouseEvent): void {
  const cursor = props.result?.nextAfterId
  if (cursor == null) return
  const button = event.currentTarget
  paginationTrigger = event.detail === 0 && button instanceof HTMLElement && document.activeElement === button
    ? button : undefined
  emit('more', cursor)
}

async function copySummary(): Promise<void> {
  const page = props.result
  const latest = page?.latest
  if (!page || !latest) return
  const displayedStatus = summaryStatus.value
  const displayedNote = refreshNote.value
  const stillCurrent = () => props.result === page
    && summaryStatus.value === displayedStatus && refreshNote.value === displayedNote
  const earlier = page.earlierIssue
  const summary = [
    `请求编号 ${page.requestId}`,
    dateFormat.format(new Date(latest.at)),
    operationLabel(latest),
    displayedStatus,
    displayedNote,
    ...copyEventDetails(latest),
    ...activityDetails.value.map(([label, count]) => `${label} ${count} 次`),
    ...(earlier ? [
      '',
      '此前异常',
      dateFormat.format(new Date(earlier.at)),
      operationLabel(earlier),
      statusLabel(earlier),
      ...copyEventDetails(earlier),
    ] : []),
  ].filter(Boolean).join('\n')
  try {
    await navigator.clipboard.writeText(summary)
    if (stillCurrent()) {
      manualSummary.value = ''
      copied.value = true
    }
  } catch {
    if (stillCurrent()) {
      copied.value = false
      manualSummary.value = summary
    }
  }
}

function copyEventDetails(event: RequestLogEvent): string[] {
  return [
    event.errorCode && `错误码 ${event.errorCode}`,
    event.upstreamErrorCode && `钉钉错误码 ${event.upstreamErrorCode}`,
    event.upstreamSubcode && `钉钉子码 ${event.upstreamSubcode}`,
    event.upstreamRequestId && `钉钉请求编号 ${event.upstreamRequestId}`,
    event.sourceRequestId && `来源请求编号 ${event.sourceRequestId}`,
    failureKindLabel(event),
    incompleteReasons(event),
    event.durationMs !== undefined ? `${event.durationMs} ms` : '',
    ...eventTechnicalDetails(event).map(([label, value]) => `${label} ${value}`),
    ...event.ocrStages?.map(timing => `${ocrStageLabels[timing.stage]} ${ocrStageResult(timing)}`) ?? [],
  ].filter((value): value is string => Boolean(value))
}
</script>

<template>
  <div
    class="request-timeline"
    :class="{ 'request-diagnostics--mobile': mobile }"
  >
    <ActionableAlert
      v-if="error"
      :message="error"
      omit-retry-hint
    >
      <template #actions>
        <el-button
          type="primary"
          link
          :loading="loading"
          @click="emit('retry')"
        >
          重试查询
        </el-button>
      </template>
    </ActionableAlert>
    <p
      v-if="loading && !result && !error"
      class="field-help"
      role="status"
    >
      正在查询…
    </p>
    <p
      v-if="result && !result.latest"
      class="field-help"
      role="status"
    >
      当前可查范围内未找到该编号。
    </p>
    <section
      v-if="result?.latest"
      ref="resultRegion"
      aria-label="排查结果"
      class="request-diagnostics__result"
      tabindex="-1"
    >
      <div
        class="request-diagnostics__latest"
        aria-live="polite"
      >
        <div class="request-diagnostics__latest-header">
          <strong>{{ summaryStatus }}</strong>
          <div class="request-diagnostics__summary-actions">
            <el-button
              type="primary"
              link
              :icon="copied ? Check : CopyDocument"
              :title="copied ? '已复制排查摘要' : '复制排查摘要'"
              aria-label="复制排查摘要"
              @click="copySummary"
            />
            <DiagnosticExportButton
              :selection="{ scope: 'request', requestId: result.requestId }"
              compact
            />
          </div>
        </div>
        <span v-if="refreshNote">{{ refreshNote }}</span>
        <span>{{ operationLabel(result.latest) }}</span>
        <span v-if="result.latest.incompleteReasons?.length">{{ incompleteReasons(result.latest) }}</span>
        <div
          v-if="result.latest.errorCode || result.latest.durationMs !== undefined"
          class="request-diagnostics__meta"
        >
          <span v-if="result.latest.errorCode">{{ result.latest.errorCode }}</span>
          <span v-if="result.latest.durationMs !== undefined">{{ result.latest.durationMs }} ms</span>
        </div>
        <div
          v-if="activityDetails.length || result.earlierIssue"
          class="request-diagnostics__technical"
        >
          <dl
            v-if="activityDetails.length"
            class="request-diagnostics__stages"
            aria-label="请求处理统计"
          >
            <div
              v-for="[label, count] in activityDetails"
              :key="label"
            >
              <dt>{{ label }}</dt>
              <dd>{{ count }}</dd>
            </div>
          </dl>
          <div
            v-if="result.earlierIssue"
            class="request-diagnostics__prior-issue"
          >
            <div class="request-diagnostics__prior-heading">
              <strong>此前异常</strong>
              <time :datetime="result.earlierIssue.at">{{ dateFormat.format(new Date(result.earlierIssue.at)) }}</time>
            </div>
            <span>{{ operationLabel(result.earlierIssue) }} · {{ statusLabel(result.earlierIssue) }}</span>
            <div
              v-if="result.earlierIssue.errorCode || result.earlierIssue.failureKind || result.earlierIssue.upstreamErrorCode"
              class="request-diagnostics__meta"
            >
              <span v-if="failureKindLabel(result.earlierIssue)">{{ failureKindLabel(result.earlierIssue) }}</span>
              <span v-if="result.earlierIssue.errorCode">错误码 {{ result.earlierIssue.errorCode }}</span>
              <span v-if="result.earlierIssue.upstreamErrorCode">
                钉钉错误码 {{ result.earlierIssue.upstreamErrorCode }}
              </span>
            </div>
            <CopyableReference
              v-if="result.earlierIssue.upstreamRequestId"
              label="钉钉请求编号"
              :value="result.earlierIssue.upstreamRequestId"
            />
          </div>
        </div>
      </div>
      <span
        class="visually-hidden"
        role="status"
      >{{ copied ? '已复制排查摘要' : '' }}</span>
      <template v-if="manualSummary">
        <p
          class="field-help"
          role="status"
        >
          请选择并手动复制排查摘要
        </p>
        <el-input
          :model-value="manualSummary"
          aria-label="排查摘要"
          type="textarea"
          readonly
          :autosize="{ minRows: 3 }"
        />
      </template>
      <h3 class="request-diagnostics__timeline-heading">
        处理时间线
      </h3>
      <el-timeline
        class="request-diagnostics__events"
        aria-label="处理时间线"
      >
        <el-timeline-item
          v-for="event in result.events"
          :key="event.id"
          :type="timelineType(event)"
          hide-timestamp
        >
          <time
            class="request-diagnostics__event-time"
            :datetime="event.at"
          >{{ dateFormat.format(new Date(event.at)) }}</time>
          <div class="request-diagnostics__event">
            <div>
              <strong>{{ eventKinds[event.kind] }}</strong>
              <span>{{ operationLabel(event) }}</span>
            </div>
            <div class="request-diagnostics__event-result">
              <strong v-if="statusLabel(event)">{{ statusLabel(event) }}</strong>
              <span v-if="event.incompleteReasons?.length">{{ incompleteReasons(event) }}</span>
              <span v-if="event.failureKind">{{ failureKindLabel(event) }}</span>
              <div
                v-if="event.durationMs !== undefined || event.errorCode || event.upstreamErrorCode || event.upstreamSubcode"
                class="request-diagnostics__meta"
              >
                <span v-if="event.durationMs !== undefined">{{ event.durationMs }} ms</span>
                <span v-if="event.errorCode">错误码 {{ event.errorCode }}</span>
                <span v-if="event.upstreamErrorCode">钉钉错误码 {{ event.upstreamErrorCode }}</span>
                <span v-if="event.upstreamSubcode">钉钉子码 {{ event.upstreamSubcode }}</span>
              </div>
              <CopyableReference
                v-if="event.upstreamRequestId"
                label="钉钉请求编号"
                :value="event.upstreamRequestId"
              />
              <el-button
                v-if="event.sourceRequestId"
                class="request-diagnostics__source-link"
                type="primary"
                link
                @click="emit('source', event.sourceRequestId, $event)"
              >
                查看原请求
              </el-button>
              <dl
                v-if="eventTechnicalDetails(event).length"
                class="request-diagnostics__stages"
                aria-label="事件技术详情"
              >
                <div
                  v-for="[label, value] in eventTechnicalDetails(event)"
                  :key="label"
                >
                  <dt>{{ label }}</dt>
                  <dd>{{ value }}</dd>
                </div>
              </dl>
              <dl
                v-if="event.ocrStages?.length"
                aria-label="OCR 阶段耗时"
                class="request-diagnostics__stages"
              >
                <div
                  v-for="timing in event.ocrStages"
                  :key="timing.stage"
                >
                  <dt>{{ ocrStageLabels[timing.stage] }}</dt>
                  <dd :class="{ 'request-diagnostics__stage-failed': timing.outcome === 'failed' }">
                    {{ ocrStageResult(timing) }}
                  </dd>
                </div>
              </dl>
            </div>
          </div>
        </el-timeline-item>
      </el-timeline>
      <div
        v-if="!stale && result.nextAfterId !== null"
        class="settings-card-actions"
      >
        <el-button
          plain
          :loading="loading"
          @click="loadMoreEvents"
        >
          加载更多
        </el-button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.request-timeline { min-width: 0; container: request-timeline / inline-size; }
.request-diagnostics--mobile :deep(.el-button) { min-height: 44px; }
.request-diagnostics__result { margin-top: 12px; overflow-wrap: anywhere; }
.request-diagnostics__latest { display: grid; gap: 3px; padding: 12px; background: var(--el-fill-color-light); border-radius: 8px; }
.request-diagnostics__latest > span { color: var(--el-text-color-regular); }
.request-diagnostics__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 12px;
  min-width: 0;
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
}
.request-diagnostics__latest-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.request-diagnostics__summary-actions { display: flex; flex: none; gap: 2px; }
.request-diagnostics__summary-actions :deep(.el-button) {
  flex: none;
  width: 32px;
  height: 32px;
  padding: 0;
  font-size: 18px;
  margin-inline-start: 0;
}
.request-diagnostics--mobile .request-diagnostics__summary-actions :deep(.el-button) { width: 44px; }
.request-diagnostics__summary-actions :deep(.el-button:focus-visible) { outline: 2px solid currentColor; outline-offset: 2px; }
.request-diagnostics__timeline-heading { font-size: var(--expense-font-size-body); margin: 12px 0 8px; }
.request-diagnostics__technical { border-block-start: 1px solid var(--el-border-color-light); margin-block-start: 6px; padding-block-start: 8px; }
.request-diagnostics__technical > dl { margin: 0; }
.request-diagnostics__prior-issue { display: grid; gap: 3px; font-size: var(--expense-font-size-supporting); }
.request-diagnostics__prior-heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; }
.request-diagnostics__prior-heading time { color: var(--expense-supporting-text-color); }
.request-diagnostics__technical > dl + .request-diagnostics__prior-issue { margin-block-start: 8px; }
.request-diagnostics__events { margin: 0; padding-inline-start: 3px; }
.request-diagnostics__events :deep(.el-timeline-item) { padding-block-end: 14px; }
.request-diagnostics__events :deep(.el-timeline-item:last-child) { padding-block-end: 0; }
.request-diagnostics__events :deep(.el-timeline-item__wrapper) { inset-block-start: -3px; }
.request-diagnostics__event-time {
  display: block;
  margin-block-end: 4px;
  font-size: var(--expense-font-size-meta);
  color: var(--expense-supporting-text-color);
}
.request-diagnostics__event {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 50cqi;
  gap: 4px 16px;
}
.request-diagnostics__event div { min-width: 0; }
.request-diagnostics__event :deep(.el-button) { max-width: 100%; }
.request-diagnostics__source-link.el-button.is-link {
  display: flex;
  height: auto;
  padding: 0;
  border: 0;
  line-height: inherit;
  font-size: inherit;
}
.request-diagnostics--mobile .request-diagnostics__source-link.el-button { min-height: 44px; }
.request-diagnostics__source-link:focus-visible { outline-offset: 3px; }
.request-diagnostics__event > div > span:not(.request-reference) { display: block; }
.request-diagnostics__stages {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  margin: 6px 0 0;
  font-size: var(--expense-font-size-supporting);
  color: var(--expense-supporting-text-color);
}
.request-diagnostics__stages > div { display: flex; flex-wrap: wrap; gap: 2px 6px; }
.request-diagnostics__stages dd { margin: 0; }
.request-diagnostics__stage-failed { color: var(--expense-error-text-color); }
.request-diagnostics--mobile .request-diagnostics__event { grid-template-columns: minmax(0, 1fr); gap: 4px; }
@container request-timeline (width < 540px) {
  .request-diagnostics__event { grid-template-columns: minmax(0, 1fr); gap: 4px; }
}
</style>
