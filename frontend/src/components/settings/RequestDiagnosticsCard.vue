<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch, type ComponentPublicInstance } from 'vue'
import type { InputInstance } from 'element-plus'
import { apiErrorCode, apiErrorMessage } from '@/api/errors'
import { searchRequestLogs, type RequestLogPage } from '@/api/requestDiagnostics'
import { useAuthStore } from '@/stores/auth'
import DiagnosticLogBrowser from './DiagnosticLogBrowser.vue'
import RequestLogTimeline from './RequestLogTimeline.vue'
import { compareLogPositions, type ListRefreshState } from './requestLogPresentation'

const props = withDefaults(defineProps<{ mobile: boolean; active?: boolean }>(), { active: true })
const emit = defineEmits<{ visible: [card: HTMLElement] }>()
const auth = useAuthStore()
const tab = ref('requests')
const opened = ref(props.active)
const card = ref<ComponentPublicInstance>()
const requestId = ref('')
const requestIdInput = ref<InputInstance>()
const inputError = ref('')
const showDetails = ref(false)
interface LogLookup {
  result?: RequestLogPage
  error: string
  controller?: AbortController
  stale?: boolean
  listRefresh?: ListRefreshState
}
const manualLookup = reactive<LogLookup>({ error: '' })
const inlineLookups = reactive(new Map<string, LogLookup>())
const expandedRequestIds = computed(() => new Set(inlineLookups.keys()))
const sourceLookup = reactive<LogLookup>({ error: '' })
const sourceDialogOpen = ref(false)
const sourceTrail = ref<string[]>([])
const sourceId = computed(() => sourceTrail.value.at(-1) ?? '')
const sourceHeading = ref<HTMLElement>()
let sourceTrigger: HTMLElement | undefined
let visibilityObserver: IntersectionObserver | undefined

function openLogBrowser(): void {
  opened.value = true
  visibilityObserver?.disconnect()
  visibilityObserver = undefined
}

onMounted(() => {
  const target = card.value?.$el
  if (opened.value || !(target instanceof HTMLElement) || typeof IntersectionObserver === 'undefined') return
  visibilityObserver = new IntersectionObserver(entries => {
    if (opened.value || !entries.some(entry => entry.isIntersecting)) return
    emit('visible', target)
    openLogBrowser()
  })
  visibilityObserver.observe(target)
})

function cancelLookup(lookup: LogLookup): void {
  const pending = lookup.controller
  lookup.controller = undefined
  pending?.abort()
}

function resetLookup(lookup: LogLookup): void {
  cancelLookup(lookup)
  lookup.result = undefined
  lookup.error = ''
  lookup.stale = false
  lookup.listRefresh = undefined
}

watch(requestId, () => {
  resetLookup(manualLookup)
  inputError.value = ''
}, { flush: 'sync' })
watch(() => props.active, (active) => { if (active) openLogBrowser() })
watch([() => auth.session?.csrfToken, () => auth.isAdmin], () => {
  resetLookup(manualLookup)
  sourceTrigger = undefined
  resetLookup(sourceLookup)
  sourceTrail.value = []
  sourceDialogOpen.value = false
  dismissTimelines()
  requestId.value = ''
  inputError.value = ''
  showDetails.value = false
  tab.value = 'requests'
}, { flush: 'sync' })
onBeforeUnmount(() => {
  visibilityObserver?.disconnect()
  resetLookup(manualLookup)
  resetLookup(sourceLookup)
  dismissTimelines()
})

async function loadTimeline(
  lookup: LogLookup, id: string, afterId?: number, keepPrevious = false,
): Promise<void> {
  if (lookup.controller) return
  const pending = new AbortController()
  lookup.controller = pending
  lookup.error = ''
  const previousEnd = keepPrevious ? lookup.result?.events.at(-1) : undefined
  if (afterId === undefined && !keepPrevious) lookup.result = undefined
  try {
    let page = await searchRequestLogs(id, pending.signal, afterId)
    const events = [...page.events]
    while (lookup.controller === pending && previousEnd && page.nextAfterId !== null) {
      const last = events.at(-1)
      if (!last || compareLogPositions(last, previousEnd) >= 0) break
      page = await searchRequestLogs(id, pending.signal, page.nextAfterId)
      events.push(...page.events)
    }
    if (lookup.controller !== pending) return
    lookup.result = {
      ...page,
      events: [...(afterId === undefined ? [] : lookup.result?.events ?? []), ...events],
    }
    lookup.stale = false
  } catch (failure) {
    if (lookup.controller !== pending) return
    if (!keepPrevious && apiErrorCode(failure) === 'REQUEST_LOG_CURSOR_EXPIRED') lookup.result = undefined
    lookup.error = apiErrorMessage(failure, '请求日志暂时无法查询，请重试')
  } finally {
    if (lookup.controller === pending) lookup.controller = undefined
  }
}

function search(afterId?: number): void {
  const id = requestId.value.trim()
  if (manualLookup.controller) return
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u.test(id)) {
    inputError.value = '请输入完整的请求编号'
    return
  }
  inputError.value = ''
  showDetails.value = true
  void loadTimeline(manualLookup, id, afterId)
}

function loadSource(afterId?: number): void {
  if (sourceId.value) void loadTimeline(sourceLookup, sourceId.value, afterId)
}

function focusSourceHeading(): void {
  sourceHeading.value?.focus({ preventScroll: true })
}

function openSource(id: string, interaction: MouseEvent): void {
  if (sourceDialogOpen.value) {
    if (id === sourceId.value) return
    const existing = sourceTrail.value.indexOf(id)
    if (existing === -1) sourceTrail.value.push(id)
    else sourceTrail.value.splice(existing + 1)
    void nextTick(focusSourceHeading)
  } else {
    sourceTrigger = interaction.currentTarget instanceof HTMLElement ? interaction.currentTarget : undefined
    sourceTrail.value = [id]
    sourceDialogOpen.value = true
  }
  resetLookup(sourceLookup)
  loadSource()
}

function returnToPreviousSource(): void {
  if (sourceTrail.value.length < 2) return
  sourceTrail.value.pop()
  resetLookup(sourceLookup)
  loadSource()
  void nextTick(focusSourceHeading)
}

function restoreSourceFocus(): void {
  if (sourceDialogOpen.value) return
  resetLookup(sourceLookup)
  sourceTrail.value = []
  if (sourceTrigger?.isConnected) sourceTrigger.focus({ preventScroll: true })
  sourceTrigger = undefined
}

function dismissTimelines(ids: Iterable<string> = inlineLookups.keys()): void {
  for (const rowId of ids) {
    const lookup = inlineLookups.get(rowId)
    if (!lookup) continue
    resetLookup(lookup)
    inlineLookups.delete(rowId)
    if (rowId === requestId.value && !showDetails.value) requestId.value = ''
  }
}

function inspectRequest(id: string): void {
  if (inlineLookups.has(id)) {
    dismissTimelines([id])
    return
  }
  const lookup = reactive<LogLookup>({ error: '' })
  inlineLookups.set(id, lookup)
  requestId.value = id
  void loadTimeline(lookup, id)
}

function searchInline(rowId: string, afterId?: number): void {
  const lookup = inlineLookups.get(rowId)
  if (lookup) void loadTimeline(lookup, rowId, lookup.stale ? undefined : afterId, lookup.stale)
}

function startListRefresh(): void {
  for (const lookup of inlineLookups.values()) {
    if (!lookup.result) continue
    cancelLookup(lookup)
    lookup.error = ''
    lookup.stale = true
    lookup.listRefresh = 'loading'
  }
}

function failListRefresh(): void {
  for (const lookup of inlineLookups.values()) {
    if (lookup.listRefresh === 'loading') lookup.listRefresh = 'failed'
  }
}

function refreshInlineTimelines(ids: string[]): void {
  for (const id of ids) {
    const lookup = inlineLookups.get(id)
    if (!lookup) continue
    cancelLookup(lookup)
    lookup.listRefresh = undefined
    lookup.stale = Boolean(lookup.result)
    searchInline(id)
  }
}

function returnToList(event: MouseEvent): void {
  resetLookup(manualLookup)
  requestId.value = ''
  showDetails.value = false
  if (event.detail === 0) requestIdInput.value?.focus()
}
</script>

<template>
  <el-card
    id="request-diagnostics"
    ref="card"
    class="request-diagnostics settings-config-card"
    :class="{ 'request-diagnostics--mobile': mobile }"
    shadow="never"
    role="region"
    aria-labelledby="request-diagnostics-heading"
    tabindex="-1"
  >
    <template #header>
      <div class="settings-card-heading">
        <h2 id="request-diagnostics-heading">
          日志与排查
        </h2>
      </div>
    </template>
    <el-tabs
      v-model="tab"
      class="request-diagnostics__tabs"
    >
      <el-tab-pane
        label="请求记录"
        name="requests"
      >
        <el-form
          class="request-diagnostics__search"
          @submit.prevent="search()"
        >
          <el-form-item
            label="请求编号"
            :error="inputError"
          >
            <el-input
              ref="requestIdInput"
              v-model="requestId"
              placeholder="粘贴报错提示中的请求编号"
              aria-label="请求编号"
              maxlength="80"
              clearable
            />
          </el-form-item>
          <el-button
            type="primary"
            native-type="submit"
            :loading="Boolean(manualLookup.controller)"
          >
            查询
          </el-button>
        </el-form>
        <DiagnosticLogBrowser
          v-if="opened"
          v-show="!showDetails"
          view="requests"
          :mobile="mobile"
          :expanded-request-ids="expandedRequestIds"
          @inspect="inspectRequest"
          @dismiss="dismissTimelines"
          @refresh-start="startListRefresh"
          @refresh-failed="failListRefresh"
          @refresh-details="refreshInlineTimelines"
        >
          <template #default="{ requestId: rowId }">
            <RequestLogTimeline
              :result="inlineLookups.get(rowId)?.result"
              :loading="Boolean(inlineLookups.get(rowId)?.controller)"
              :error="inlineLookups.get(rowId)?.error ?? ''"
              :stale="inlineLookups.get(rowId)?.stale"
              :list-refresh="inlineLookups.get(rowId)?.listRefresh"
              :mobile="mobile"
              @retry="searchInline(rowId, inlineLookups.get(rowId)?.result?.nextAfterId ?? undefined)"
              @more="searchInline(rowId, $event)"
              @source="openSource"
            />
          </template>
        </DiagnosticLogBrowser>
        <el-button
          v-if="showDetails"
          type="primary"
          link
          @click="returnToList"
        >
          返回请求列表
        </el-button>
        <RequestLogTimeline
          v-if="showDetails"
          :result="manualLookup.result"
          :loading="Boolean(manualLookup.controller)"
          :error="manualLookup.error"
          :mobile="mobile"
          @retry="search(manualLookup.result?.nextAfterId ?? undefined)"
          @more="search"
          @source="openSource"
        />
      </el-tab-pane>
      <el-tab-pane
        label="系统事件"
        name="system"
        lazy
      >
        <DiagnosticLogBrowser
          view="system"
          :mobile="mobile"
        />
      </el-tab-pane>
    </el-tabs>
    <el-dialog
      v-model="sourceDialogOpen"
      width="min(800px, calc(100% - 24px))"
      top="4vh"
      append-to-body
      destroy-on-close
      @opened="focusSourceHeading"
      @close="cancelLookup(sourceLookup)"
      @closed="restoreSourceFocus"
    >
      <template #header="{ titleId }">
        <h2
          :id="titleId"
          ref="sourceHeading"
          class="request-source-heading"
          tabindex="-1"
        >
          原请求 {{ sourceId }}
        </h2>
      </template>
      <div class="request-source-body">
        <RequestLogTimeline
          :result="sourceLookup.result"
          :loading="Boolean(sourceLookup.controller)"
          :error="sourceLookup.error"
          :mobile="mobile"
          @retry="loadSource(sourceLookup.result?.nextAfterId ?? undefined)"
          @more="loadSource"
          @source="openSource"
        />
      </div>
      <template #footer>
        <div
          class="request-source-actions"
          :class="{ 'request-source-actions--mobile': mobile }"
        >
          <el-button
            v-if="sourceTrail.length > 1"
            @click="returnToPreviousSource"
          >
            返回上一条来源
          </el-button>
          <el-button @click="sourceDialogOpen = false">
            关闭
          </el-button>
        </div>
      </template>
    </el-dialog>
  </el-card>
</template>

<style scoped>
.request-source-heading {
  margin: 0;
  font-size: 16px;
  overflow-wrap: anywhere;
}
.request-source-body {
  container: request-diagnostics / inline-size;
  max-block-size: 68dvh;
  overflow-y: auto;
}
.request-source-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; }
.request-source-actions .el-button + .el-button { margin-inline-start: 0; }
.request-source-actions--mobile .el-button { min-height: 44px; }
.request-diagnostics { container: request-diagnostics / inline-size; }
.request-diagnostics :deep(.el-tabs__item.is-active),
.request-diagnostics :deep(.el-tabs__item:hover),
.request-diagnostics :deep(.el-button--primary.is-link:not(:disabled)) {
  color: var(--expense-amount-color);
}
.request-diagnostics--mobile .request-diagnostics__tabs :deep(.el-tabs__item) { min-height: 44px; }
.request-diagnostics__search { display: flex; align-items: flex-start; gap: 8px; margin-bottom: 12px; }
.request-diagnostics__search :deep(.el-form-item) { flex: 1; min-width: 0; max-width: 600px; margin: 0; }
.request-diagnostics--mobile .el-button { min-height: 44px; }
.request-diagnostics--mobile .request-diagnostics__search :deep(.el-input__wrapper) { min-height: 44px; }
@container request-diagnostics (width < 350px) {
  .request-diagnostics__search :deep(.el-form-item) { flex: 1; display: flex; flex-direction: column; }
  .request-diagnostics__search :deep(.el-form-item__label) { align-self: flex-start; }
  .request-diagnostics__search > .el-button { margin-top: 32px; }
}
</style>
