<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'
import { apiErrorCode, apiErrorMessage, withRequestId } from '@/api/errors'
import { getGeneralApprovalTemplates, getSavedGeneralApprovals, listGeneralApprovals } from '@/api/reimbursements'
import {
  MAX_RELATED_APPROVALS,
  type GeneralApproval,
  type GeneralApprovalIncompleteReason,
  type GeneralApprovalTemplate,
  type GeneralApprovalSearchResult,
} from '@/types/reimbursements'
import { APPROVAL_QUERY_UPSTREAM_DATE_ERROR, approvalQueryDateError, shanghaiToday, type ApprovalQueryRange } from '@/utils/approvalQueryDates'
import { firstVisibleWorkspaceAction, workspaceViewport } from '@/utils/visibleAction'
import ApprovalSelectorPanel from './ApprovalSelectorPanel.vue'

const props = defineProps<{
  modelValue: string[]
  draftId: string
  savedApprovals?: GeneralApproval[]
  mobile: boolean
  active: boolean
  readonly: boolean
  busy: boolean
  saveError: string
}>()
const emit = defineEmits<{ 'update:modelValue': [instanceIds: string[]] }>()
const expanded = defineModel<boolean>('expanded', { required: true })
const dateRange = ref<ApprovalQueryRange>(null)
const keyword = ref('')
const processCode = ref('')
const templates = ref<GeneralApprovalTemplate[]>([])
const templateNameCounts = computed(() => {
  const counts = new Map<string, number>()
  for (const { name } of templates.value) counts.set(name, (counts.get(name) ?? 0) + 1)
  return counts
})
const queryDay = ref(shanghaiToday())
const visibleRange = computed(() => {
  const [from, to] = dateRange.value ?? ['', '']
  return { from, to }
})
const activeRange = ref<{ from: string; to: string; defaultRangeEnd: string } | null>(null)
const selectionRangeChanged = computed(() => {
  const applied = activeRange.value
  const visible = visibleRange.value
  return Boolean(applied && (applied.from !== visible.from || applied.to !== visible.to))
})
const rangeChanged = computed(() => selectionRangeChanged.value || Boolean(activeRange.value?.defaultRangeEnd
  && activeRange.value.defaultRangeEnd !== queryDay.value))
const querySequence = ref(0)
const normalizedKeyword = computed(() => keyword.value.trim().toLowerCase())
const resultScope = computed(() => JSON.stringify([
  props.draftId, querySequence.value, processCode.value, normalizedKeyword.value,
]))
const dateError = computed(() => approvalQueryDateError(visibleRange.value.from, visibleRange.value.to, queryDay.value))
const loading = ref(false)
const loadingTemplates = ref(false)
const templatesLoaded = ref(false)
const complete = ref(false)
const queryPolicy = ref<GeneralApprovalSearchResult['queryPolicy']>()
const error = ref('')
const showQueryStatus = computed(() => loading.value
  || Boolean(activeRange.value && (rangeChanged.value || !complete.value || error.value)))
const errorCode = ref('')
const templateInvalid = computed(() => [
  'GENERAL_APPROVAL_TEMPLATE_UNAVAILABLE', 'GENERAL_APPROVAL_TEMPLATE_EXCLUDED',
].includes(errorCode.value))
const incomplete = ref(false)
const incompleteReasons = ref<GeneralApprovalIncompleteReason[]>([])
const failedBatches = ref<Array<{
  reasons: GeneralApprovalIncompleteReason[]; requestId?: string
}>>([])
const quotaExceeded = computed(() => errorCode.value === 'DINGTALK_API_QUOTA_EXCEEDED'
  || incompleteReasons.value.includes('quota'))
const queryNeedsAdjustment = computed(() => Boolean(dateError.value)
  || incompleteReasons.value.includes('date') || incompleteReasons.value.includes('limit'))
const directoryLimitOnly = computed(() => errorCode.value === 'GENERAL_APPROVAL_TEMPLATE_DIRECTORY_LIMIT'
  || (incompleteReasons.value.length === 1 && incompleteReasons.value.includes('directoryLimit')))
const rateLimited = computed(() => errorCode.value === 'DINGTALK_RATE_LIMITED'
  || incompleteReasons.value.includes('rate'))
const failureDescriptions: Record<GeneralApprovalIncompleteReason, string> = {
  directory: '部分审批模板目录未能读取。',
  directoryLimit: '审批模板目录达到读取上限。可查询已加载的类别，完整目录请联系管理员。',
  list: '部分审批列表未能读取。',
  detail: '部分审批详情未能读取。',
  pagination: '部分审批的分页进度异常。',
  limit: '已达到本轮审批查询上限。请缩小日期范围后再查询。',
  quota: '钉钉企业 API 调用额度已达上限，请管理员核对调用量与额度，额度恢复后再重试。',
  rate: '钉钉接口触发短时限流，请稍后重试。',
  permission: '钉钉应用缺少审批读取权限，请联系管理员开通后再试。',
  date: APPROVAL_QUERY_UPSTREAM_DATE_ERROR,
  ip: '服务器出口 IP 不在钉钉应用白名单，请联系管理员检查后再试。',
  credentials: '钉钉应用凭证暂不可用，请联系管理员检查应用配置。',
  timeout: '等待钉钉响应超时，请稍后重试。',
  connection: '暂时无法连接钉钉，请稍后重试。',
  busy: '钉钉服务繁忙，请稍后重试。',
}
const failedBatchDescriptions = computed(() => failedBatches.value.map(({ reasons, requestId }) =>
  withRequestId(reasons.map(reason => failureDescriptions[reason]).join(''), requestId),
))
const queryFeedback = computed(() => {
  if (!dateError.value && (rangeChanged.value || (!error.value && !incomplete.value))) return null
  return {
    message: dateError.value || error.value || (processCode.value ? '审批查询未完成' : '审批类别加载未完成。'),
    type: dateError.value || error.value ? 'error' as const : 'warning' as const,
    details: dateError.value ? [] : failedBatchDescriptions.value,
    partial: !dateError.value && (incomplete.value || failedBatchDescriptions.value.length > 0),
    retry: !props.readonly && !queryNeedsAdjustment.value && !directoryLimitOnly.value,
    retryLabel: quotaExceeded.value ? '额度恢复后重试' : rateLimited.value ? '稍后重试'
      : processCode.value && !templateInvalid.value ? '重试查询' : '重新加载',
  }
})
// Show the last completed attempt while the same search builds a new result.
const previousQueryFeedback = shallowRef<typeof queryFeedback.value>(null)
const displayedQueryFeedback = computed(() => previousQueryFeedback.value ?? queryFeedback.value)
const queryStatus = ref<HTMLElement>()
watch(() => displayedQueryFeedback.value?.retry, async (retry) => {
  const focused = document.activeElement
  if (retry || !focused?.matches('[data-general-approval-retry]')) return
  const section = focused.closest<HTMLElement>('.travel-approval-section')
  if (!section) return
  const { top, bottom } = workspaceViewport(section)
  const button = focused.getBoundingClientRect()
  const anchor = button.bottom > top && button.top < bottom
    ? [...section.querySelectorAll('.travel-approval-row')].find(row => {
      const box = row.getBoundingClientRect()
      return box.bottom > top && box.top < bottom
    }) : undefined
  const anchorTop = anchor?.getBoundingClientRect().top

  await nextTick()
  if (focused.isConnected || document.activeElement !== document.body || !section.getClientRects().length) return
  if (anchor?.isConnected && anchorTop !== undefined) {
    window.scrollBy({ top: anchor.getBoundingClientRect().top - anchorTop, behavior: 'instant' })
  }
  const viewport = workspaceViewport(section)
  const statusBox = queryStatus.value?.getBoundingClientRect()
  const visibleStatus = statusBox?.height && statusBox.top >= viewport.top && statusBox.bottom <= viewport.bottom
  const results = section.querySelector<HTMLElement>('.travel-approval-list, .el-empty')
  const resultAction = results && firstVisibleWorkspaceAction(results)
  const target = visibleStatus ? queryStatus.value : resultAction ?? firstVisibleWorkspaceAction(section) ?? results
  target?.focus({ preventScroll: true })
})
const nextCursor = ref('')
const items = ref<GeneralApproval[]>([])
const queryItemIds = new Set<string>()
const filteredItems = computed(() => items.value.filter(entry => (
  !normalizedKeyword.value || [entry.title, entry.businessId,
  ...(entry.summaryFields?.slice(0, 3).map(field => `${field.label} ${field.value}`) ?? []),
].join(' ').toLowerCase().includes(normalizedKeyword.value)
)))
const noKeywordMatches = computed(() => Boolean(normalizedKeyword.value && items.value.length)
  && filteredItems.value.length === 0)
const noTemplates = computed(() => !props.readonly && !processCode.value && templatesLoaded.value
  && !templates.value.length && !loadingTemplates.value && !error.value && !incomplete.value)
const emptyDescription = computed(() => {
  if (props.readonly) return '未关联审批'
  if (rangeChanged.value) {
    return normalizedKeyword.value && items.value.length
      ? '上次查询结果中没有匹配的审批'
      : '上次查询未取得审批结果'
  }
  if (quotaExceeded.value) return '钉钉 API 调用额度不足，暂时无法继续查询审批'
  if (errorCode.value === 'GENERAL_APPROVAL_TEMPLATE_DIRECTORY_LIMIT') return '请选择已加载的审批类别'
  if (error.value) return '审批查询未完成，请重试'
  if (!processCode.value) {
    if (loadingTemplates.value) return '正在加载审批类别'
    if (directoryLimitOnly.value) return '请选择已加载的审批类别'
    if (incomplete.value) return '审批类别加载未完成，请重新加载'
    if (!noTemplates.value) return ''
    const reason = queryPolicy.value?.restricted ? '管理员设置的范围内暂无可查审批类别' : '当前没有可查询的审批类别'
    return props.modelValue.length ? reason + '，已有审批关联保留。' : reason
  }
  if (loading.value || nextCursor.value) return '已加载结果中暂无匹配审批，正在继续查询'
  if (incompleteReasons.value.includes('limit')) return '请缩小日期范围后再查询'
  if (directoryLimitOnly.value) return '当前类别暂无匹配审批，模板目录未读完'
  if (incomplete.value) return '审批查询未完成，请重新加载'
  if (noKeywordMatches.value) return '当前已加载的审批中没有匹配结果'
  if (queryPolicy.value?.restricted) return '管理员设置的查询范围内暂无符合条件的审批'
  return '当前查询范围内没有符合条件的审批'
})
const known = reactive(new Map<string, GeneralApproval>())
const saved = computed(() => new Map(props.savedApprovals?.map(entry => [entry.processInstanceId, entry])))
const missingSavedIds = computed(() => props.modelValue.filter(id => !saved.value.has(id) && !known.has(id)))
const savedDetailErrors = ref(new Map<string, string>())
const savedDetailError = ref('')
const loadingSavedDetails = ref(false)
let savedDetailRequest: AbortController | undefined
const pendingIds = ref<string[] | null>(null)
const selectedIds = computed(() => new Set(pendingIds.value ?? props.modelValue))
function approvalRow(processInstanceId: string, entry: GeneralApproval | undefined, linkedOnly: boolean) {
  return {
    processInstanceId,
    title: entry?.title ?? '已关联审批',
    businessId: entry?.businessId ?? '',
    entry,
    linkedOnly,
    linkedOnlyLabel: !linkedOnly ? undefined
      : items.value.some(item => item.processInstanceId === processInstanceId)
        ? '已关联 · 不符合当前筛选' : '已关联 · 不在当前查询结果中',
  }
}
const rows = computed(() => [
  ...filteredItems.value.map(entry => approvalRow(entry.processInstanceId, entry, false)),
  ...props.modelValue.filter(id => !filteredItems.value.some(entry => entry.processInstanceId === id))
    .map(id => approvalRow(id, known.get(id) ?? saved.value.get(id), true)),
])
let request: AbortController | undefined
let templateRequest: AbortController | undefined
const queryAvailable = computed(() => expanded.value && props.active && !props.readonly)
function cancelSearch(): void {
  const previous = request
  request = undefined
  previous?.abort()
  loading.value = false
  previousQueryFeedback.value = null
}
function cancelTemplateLoad(): void {
  templateRequest?.abort()
  templateRequest = undefined
  loadingTemplates.value = false
  previousQueryFeedback.value = null
}

function resetResults(keepError = false): void {
  cancelSearch()
  activeRange.value = null
  nextCursor.value = ''
  complete.value = false
  if (!keepError) {
    error.value = ''
    errorCode.value = ''
  }
  incomplete.value = false
  incompleteReasons.value = []
  failedBatches.value = []
  items.value = []
}

function recordQueryFailures(response: GeneralApprovalSearchResult): void {
  const allReasons = response.incompleteReasons ?? []
  const batchReasons = response.batchIncompleteReasons
    ?? allReasons.filter(reason => !incompleteReasons.value.includes(reason))
  incompleteReasons.value = [...new Set([...incompleteReasons.value, ...allReasons])]
  if (batchReasons.length) failedBatches.value.push({ reasons: batchReasons, requestId: response.requestId })
}

async function loadTemplates(refresh = false): Promise<void> {
  if (!queryAvailable.value || props.busy || templateRequest) return
  const feedback = displayedQueryFeedback.value
  if (refresh) resetResults(true)
  const controller = new AbortController()
  templateRequest = controller
  previousQueryFeedback.value = feedback
  loadingTemplates.value = true
  try {
    const response = await getGeneralApprovalTemplates(controller.signal, refresh)
    if (templateRequest !== controller) return
    error.value = ''
    errorCode.value = ''
    if (response.complete && !response.templates?.some(item => item.processCode === processCode.value)) {
      processCode.value = ''
    }
    templates.value = response.templates ?? []
    templatesLoaded.value = response.complete
    queryPolicy.value = response.queryPolicy
    incompleteReasons.value = []
    failedBatches.value = []
    recordQueryFailures(response)
    incomplete.value = !response.complete
  } catch (err) {
    if (templateRequest !== controller) return
    errorCode.value = apiErrorCode(err) ?? ''
    error.value = apiErrorMessage(err, '暂时无法加载审批类别，请重试')
  } finally {
    if (templateRequest === controller) {
      templateRequest = undefined
      loadingTemplates.value = false
      previousQueryFeedback.value = null
    }
  }
  if (refresh && processCode.value && !error.value && templates.value.some(
    template => template.processCode === processCode.value,
  )) await search()
}

function chooseTemplate(value: string | undefined): void {
  resetResults()
  processCode.value = value ?? ''
  if (processCode.value) void search()
}

function searchOrRefresh(): void {
  if (!processCode.value || templateInvalid.value) void loadTemplates(true)
  else void search(undefined, Boolean(activeRange.value && !rangeChanged.value))
}

function retryQuery(): void {
  if (templateInvalid.value) void loadTemplates(true)
  else if (!processCode.value) void loadTemplates()
  else void search(nextCursor.value || undefined)
}

async function search(cursor?: string, refresh = false, recoverExpiredCursor = true): Promise<void> {
  const category = processCode.value
  if (!queryAvailable.value || props.busy || !category || (cursor && selectionRangeChanged.value)) return
  queryDay.value = shanghaiToday()
  const visible = visibleRange.value
  const defaultRangeEnd = !visible.from && !visible.to ? queryDay.value : ''
  const previousDefaultEnd = activeRange.value?.defaultRangeEnd
  const defaultRangeRolled = !!previousDefaultEnd && !!defaultRangeEnd && previousDefaultEnd !== defaultRangeEnd
  const resumeCursor = defaultRangeRolled ? undefined : cursor
  if (!resumeCursor) {
    const rangeError = approvalQueryDateError(visible.from, visible.to)
    if (rangeError) { errorCode.value = ''; error.value = rangeError; return }
  }
  const feedback = rangeChanged.value ? null : displayedQueryFeedback.value
  cancelSearch()
  previousQueryFeedback.value = feedback
  if (!resumeCursor) {
    if (!activeRange.value || rangeChanged.value || defaultRangeRolled) {
      items.value = []
      queryPolicy.value = undefined
      querySequence.value += 1
    }
    activeRange.value = { ...visible, defaultRangeEnd }
    nextCursor.value = ''
    queryItemIds.clear()
    incompleteReasons.value = []
    failedBatches.value = []
  }
  const range = activeRange.value
  if (!range) return
  const controller = new AbortController()
  const draftId = props.draftId
  request = controller
  const acceptsResponse = () => request === controller && !controller.signal.aborted
    && queryAvailable.value && props.draftId === draftId && processCode.value === category && !selectionRangeChanged.value
  const defaultRangeExpired = () => Boolean(range.defaultRangeEnd && shanghaiToday() !== range.defaultRangeEnd)
  loading.value = true
  complete.value = false
  let pageCursor = resumeCursor
  try {
    const seenCursors = new Set<string>()
    while (acceptsResponse()) {
      if (pageCursor) {
        if (defaultRangeExpired()) return search(undefined, refresh, recoverExpiredCursor)
        if (seenCursors.has(pageCursor)) {
          nextCursor.value = ''
          throw new Error('审批查询进度异常，请重新查询')
        }
        seenCursors.add(pageCursor)
      }
      const response = await listGeneralApprovals({
        processCode: category,
        ...(range.from ? { from: range.from, to: range.to } : {}),
        ...(pageCursor ? { cursor: pageCursor } : {}),
        ...(refresh && !pageCursor ? { refresh: true } : {}),
      }, controller.signal)
      if (!acceptsResponse()) return
      error.value = ''
      errorCode.value = ''
      if (response.queryPolicy) queryPolicy.value = response.queryPolicy
      if (response.templates) templates.value = response.templates
      const byId = new Map(items.value.map(entry => [entry.processInstanceId, entry]))
      for (const entry of response.items) {
        known.set(entry.processInstanceId, entry)
        byId.set(entry.processInstanceId, entry)
        queryItemIds.add(entry.processInstanceId)
      }
      nextCursor.value = response.nextCursor ?? ''
      recordQueryFailures(response)
      complete.value = response.complete && !nextCursor.value && !incompleteReasons.value.length
      incomplete.value = !nextCursor.value && !complete.value
      // The server already confirmed the selected category is still available.
      items.value = [...byId.values()]
        .filter(entry => !complete.value || queryItemIds.has(entry.processInstanceId))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)
          || b.processInstanceId.localeCompare(a.processInstanceId))
      if (!nextCursor.value) break
      pageCursor = nextCursor.value
    }
  } catch (err) {
    if (!acceptsResponse()) return
    errorCode.value = apiErrorCode(err) ?? ''
    if (errorCode.value === 'GENERAL_APPROVAL_SEARCH_CURSOR_EXPIRED') {
      nextCursor.value = ''
      if (pageCursor && recoverExpiredCursor) return search(undefined, false, false)
    }
    if (errorCode.value === 'GENERAL_APPROVAL_SEARCH_CURSOR_INVALID') {
      if (pageCursor && defaultRangeExpired()) return search(undefined, refresh, recoverExpiredCursor)
      nextCursor.value = ''
    }
    if (templateInvalid.value) { nextCursor.value = ''; items.value = [] }
    error.value = apiErrorMessage(err, '暂时无法查询审批，请重试')
  } finally {
    if (request === controller) {
      request = undefined
      loading.value = false
      previousQueryFeedback.value = null
    }
  }
}

function toggle(id: string, checked: boolean): void {
  if (props.readonly || props.busy || pendingIds.value || (checked && props.modelValue.length >= MAX_RELATED_APPROVALS)) return
  if (checked && !(known.get(id) ?? saved.value.get(id))) return
  pendingIds.value = checked ? [...props.modelValue, id] : props.modelValue.filter(value => value !== id)
  emit('update:modelValue', pendingIds.value)
}

function isApproved(entry: GeneralApproval | undefined): boolean {
  return entry?.status === 'COMPLETED' && entry.result === 'agree'
}

async function loadSavedDetails(): Promise<void> {
  if (!expanded.value || !props.active || savedDetailRequest || !missingSavedIds.value.length) return
  const controller = new AbortController()
  const draftId = props.draftId
  savedDetailRequest = controller
  loadingSavedDetails.value = true
  const acceptsResponse = () => !controller.signal.aborted && props.draftId === draftId
  try {
    const response = await getSavedGeneralApprovals(draftId, missingSavedIds.value, controller.signal)
    if (!acceptsResponse()) return
    for (const entry of response.items) known.set(entry.processInstanceId, entry)
    savedDetailErrors.value = new Map(response.failures.map(failure => [
      failure.processInstanceId, withRequestId(failure.message, response.requestId),
    ]))
    savedDetailError.value = ''
  } catch (err) {
    if (acceptsResponse()) {
      savedDetailError.value = apiErrorMessage(err, '暂时无法读取已关联审批，请稍后重试')
    }
  } finally {
    if (savedDetailRequest === controller) {
      savedDetailRequest = undefined
      loadingSavedDetails.value = false
    }
  }
}

function cancelSavedDetails(): void {
  savedDetailRequest?.abort()
  savedDetailRequest = undefined
  loadingSavedDetails.value = false
}

function statusLabel(entry: GeneralApproval): string {
  if (entry.status === 'RUNNING') return '审批中'
  if (entry.status === 'TERMINATED') return '已终止'
  if (entry.status !== 'COMPLETED') return '状态未知'
  if (entry.result === 'agree') return '已通过'
  if (entry.result === 'refuse') return '已拒绝'
  return '已完成'
}

watch(() => props.busy, (busy) => { if (!busy) pendingIds.value = null })
watch([queryAvailable, () => props.busy, rangeChanged], ([available, busy, changed]) => {
  if (!available) { cancelSearch(); cancelTemplateLoad(); return }
  if (selectionRangeChanged.value) { cancelSearch(); return }
  // Restart only in-flight work on a new day. Paused errors still need an explicit retry.
  if (changed && request) resetResults()
  if (busy || request || templateRequest || error.value || incomplete.value) return
  if (!templatesLoaded.value && !processCode.value) void loadTemplates()
  else if (processCode.value && !complete.value) {
    void search(nextCursor.value || undefined)
  }
}, { immediate: true })
watch(() => props.draftId, () => {
  resetResults()
  cancelTemplateLoad()
  dateRange.value = null; keyword.value = ''; processCode.value = ''; templates.value = []
  templatesLoaded.value = false
  queryPolicy.value = undefined
  known.clear(); pendingIds.value = null
  savedDetailErrors.value.clear()
  savedDetailError.value = ''
  if (queryAvailable.value && !props.busy) void loadTemplates()
})
watch([expanded, () => props.active, () => props.modelValue, saved, () => props.draftId], (_value, _previous, onCleanup) => {
  onCleanup(cancelSavedDetails)
  void loadSavedDetails()
}, { immediate: true })
onBeforeUnmount(() => { cancelSearch(); cancelTemplateLoad() })
</script>

<template>
  <ApprovalSelectorPanel
    v-model:date-range="dateRange"
    v-model:keyword="keyword"
    v-model:expanded="expanded"
    kind="general"
    title="关联审批单（选填）"
    :mobile="mobile"
    :readonly="readonly"
    :busy="busy"
    :loading="loading || loadingTemplates"
    :query-needs-adjustment="queryNeedsAdjustment"
    :empty-description="emptyDescription"
    :linked-only-empty-description="noTemplates || (complete && !showQueryStatus && !readonly && !filteredItems.length) ? emptyDescription : undefined"
    :rows="rows"
    :selected-ids="selectedIds"
    :result-scope="resultScope"
    :max-selections="MAX_RELATED_APPROVALS"
    :selection-help="noTemplates ? undefined : '可关联本人发起的各状态审批。'"
    @day-change="queryDay = $event"
    @search="searchOrRefresh"
    @toggle="(row, checked) => toggle(row.processInstanceId, checked)"
  >
    <template #category-filter>
      <div
        v-if="!readonly"
        class="approval-category-filter"
      >
        <el-select
          :model-value="processCode"
          aria-label="审批类别"
          placeholder="选择审批类别"
          popper-class="expense-category-options"
          :disabled="busy || loadingTemplates"
          filterable
          clearable
          @change="chooseTemplate"
        >
          <el-option
            v-for="item in templates"
            :key="item.processCode"
            :label="templateNameCounts.get(item.name) === 1 ? item.name : `${item.name}（${item.processCode}）`"
            :value="item.processCode"
          />
        </el-select>
      </div>
    </template>
    <template #notifications>
      <p
        v-if="queryPolicy?.restricted && !readonly && !noTemplates"
        class="field-help"
        data-testid="general-approval-policy-help"
      >
        按管理员设置的模板范围查询，部分审批类型已排除；已有审批关联保留。
      </p>
      <p
        v-if="showQueryStatus"
        ref="queryStatus"
        class="field-help"
        role="status"
        tabindex="-1"
        :data-testid="loading ? 'general-approval-query-progress' : 'general-approval-query-count'"
      >
        <template v-if="loading && !previousQueryFeedback">
          正在查询审批，已找到 {{ items.length }} 张，当前筛选 {{ filteredItems.length }} 张；结果仍在补充。
        </template>
        <template v-else>
          {{ rangeChanged ? '上次查询找到' : '已查到' }} {{ items.length }} 张审批，当前筛选 {{ filteredItems.length }} 张。
        </template>
      </p>
      <ActionableAlert
        v-if="displayedQueryFeedback"
        :message="displayedQueryFeedback.message"
        :omit-retry-hint="displayedQueryFeedback.retry"
        :type="displayedQueryFeedback.type"
        class="travel-query-alert"
      >
        <div
          v-if="displayedQueryFeedback.partial"
          class="approval-query-feedback-details"
        >
          <div
            v-if="displayedQueryFeedback.details.length"
            class="approval-query-failures"
          >
            <p
              v-for="(description, index) in displayedQueryFeedback.details"
              :key="index"
            >
              <RequestErrorMessage :message="description" />
            </p>
          </div>
          <p>
            当前仅展示已查到的审批。
          </p>
        </div>
        <template
          v-if="displayedQueryFeedback.retry"
          #actions
        >
          <PendingActionButton
            link
            type="primary"
            :disabled="busy"
            :busy="loading || loadingTemplates"
            data-general-approval-retry
            @click="retryQuery"
          >
            {{ displayedQueryFeedback.retryLabel }}
          </PendingActionButton>
        </template>
      </ActionableAlert>
      <ActionableAlert
        v-if="saveError"
        :message="saveError"
        class="travel-query-alert"
      />
      <ActionableAlert
        v-if="missingSavedIds.length && savedDetailError"
        :message="savedDetailError"
        omit-retry-hint
        class="travel-query-alert"
      >
        <template #actions>
          <el-button
            link
            type="primary"
            :disabled="busy"
            :loading="loadingSavedDetails"
            @click="loadSavedDetails"
          >
            重试关联详情
          </el-button>
        </template>
      </ActionableAlert>
      <el-button
        v-else-if="missingSavedIds.some(id => savedDetailErrors.has(id))"
        link
        type="primary"
        :disabled="busy"
        :loading="loadingSavedDetails"
        @click="loadSavedDetails"
      >
        重试关联详情
      </el-button>
    </template>
    <template #status="{ row }">
      <span
        v-if="row.entry"
        class="approval-row-status"
        :class="{
          'is-approved': isApproved(row.entry),
          'is-running': row.entry.status === 'RUNNING',
          'is-terminated': row.entry.status === 'TERMINATED',
          'is-refused': row.entry.status === 'COMPLETED' && row.entry.result === 'refuse',
        }"
      >{{ statusLabel(row.entry) }}</span>
    </template>
    <template #details="{ row }">
      <div
        v-if="row.entry?.summaryFields?.length"
        class="approval-summary-fields"
        data-testid="approval-summary-fields"
      >
        <small
          v-for="(field, index) in row.entry.summaryFields.slice(0, 3)"
          :key="index"
        >{{ field.label }}：{{ field.value }}</small>
      </div>
      <small
        v-if="row.entry"
        class="approval-created-at"
      >发起日期：{{ row.entry.createdAt.slice(0, 10) }}</small>
      <small v-else>
        <RequestErrorMessage
          v-if="savedDetailErrors.has(row.processInstanceId)"
          :message="savedDetailErrors.get(row.processInstanceId)"
        />
        <template v-else>{{ loadingSavedDetails ? '正在读取审批详情' : '审批详情暂不可用' }}</template>
      </small>
    </template>
  </ApprovalSelectorPanel>
</template>

<style scoped>
.approval-row-status { margin-left: auto; flex: none; color: var(--expense-supporting-text-color); font-size: var(--expense-font-size-meta); font-weight: normal; }
.approval-row-status.is-approved { color: var(--expense-success-text-color); }
.approval-row-status.is-running { color: var(--expense-info-text-color); }
.approval-row-status.is-terminated { color: var(--expense-warning-text-color); }
.approval-row-status.is-refused { color: var(--el-color-danger-dark-2); }
.approval-query-feedback-details { display: block; font-size: var(--expense-font-size-supporting); }
.approval-summary-fields { display: grid; gap: 4px; min-width: 0; }
.approval-summary-fields small { display: block; overflow-wrap: anywhere; }
.approval-summary-fields small,
.approval-created-at { color: var(--expense-supporting-text-color); }
.approval-created-at { margin-top: 3px; }
.approval-query-failures { max-block-size: 10rem; overflow-y: auto; }
.approval-category-filter .el-select {
  width: 100%;
}
</style>
