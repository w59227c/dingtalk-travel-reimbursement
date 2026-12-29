<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'
import AccessibleFormItem from '@/components/AccessibleFormItem.vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import { diagnoseTravelApproval } from '@/api/approvalDiagnostics'
import { apiErrorMessage } from '@/api/errors'
import ApprovalQueryRangePicker from '@/components/ApprovalQueryRangePicker.vue'
import { useAuthStore } from '@/stores/auth'
import { APPROVAL_QUERY_DATE_HINT, approvalQueryDateError, type ApprovalQueryRange } from '@/utils/approvalQueryDates'
import type {
  ApprovalDiagnosticCheckStatus,
  ApprovalDiagnosticCounts,
  ApprovalDiagnosticReport,
  ApprovalIdentifierKind,
} from '@/types/approvalDiagnostics'

const props = withDefaults(defineProps<{ mobile?: boolean }>(), { mobile: false })
const auth = useAuthStore()
const userId = ref('')
const identifier = ref('')
const identifierKind = ref<ApprovalIdentifierKind>('auto')
const dateRange = ref<ApprovalQueryRange>(null)
const keyword = ref('')
const loading = ref(false)
const errorMessage = ref('')
const checkedIdentifiers = ref(false)
const employeeError = computed(() => checkIdentifier(userId.value, '员工 userId'))
const identifierError = computed(() => checkIdentifier(identifier.value, '审批编号或实例 ID'))
const dateRangeError = ref('')
const report = ref<ApprovalDiagnosticReport | null>(null)
const summaryOpen = ref(false)
const copyMessage = ref('')
let generation = 0
let controller: AbortController | null = null

const outcomeLabels: Record<ApprovalDiagnosticReport['outcome'], string> = {
  visible: '可关联',
  unselectable: '不可关联',
  excluded: '本次查询未返回',
  not_found: '本次未定位到审批',
  incomplete: '诊断未完成',
  blocked: '诊断受阻',
}
const resultReason = computed(() => {
  if (!report.value) return ''
  if (report.value.outcome === 'unselectable') {
    return report.value.checks.find(check => check.status === 'failed'
      && ['accounting', 'eligibility'].includes(check.key))?.message ?? report.value.summary
  }
  return report.value.summary
})
const resultScopeNote = '结果仅反映本次输入和当前配置，不代表员工之前那次请求。未完成的检查不会视为通过。'


const resultType = computed(() => {
  if (report.value?.outcome === 'visible') return 'success'
  if (report.value?.outcome === 'blocked') return 'error'
  return 'warning'
})
const checkedAt = computed(() => report.value
  ? new Date(report.value.checkedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '')
const diagnosticSummary = computed(() => report.value ? JSON.stringify({
  input: {
    userId: userId.value.trim(),
    approvalIdentifier: identifier.value.trim(),
    identifierKind: identifierKind.value,
    keyword: keyword.value.trim() || undefined,
  },
  ...report.value,
}, null, 2) : '')
const metrics: { key: Exclude<keyof ApprovalDiagnosticCounts, 'exclusions'>, label: string }[] = [
  { key: 'templates', label: '查询模板数' },
  { key: 'listed', label: '钉钉返回实例数' },
  { key: 'detailsRead', label: '成功读取详情数' },
  { key: 'excluded', label: '规则或关键词排除数' },
  { key: 'returned', label: '最终返回数' },
  { key: 'unselectable', label: '返回但不可选择数' },
]
const checkLabels: Record<ApprovalDiagnosticCheckStatus, string> = {
  passed: '通过', failed: '未通过', unknown: '未确认', skipped: '未检查',
}
const checkTypes = {
  passed: 'success', failed: 'danger', unknown: 'warning', skipped: 'info',
} as const

function checkIdentifier(value: string, label: string): string {
  if (!checkedIdentifiers.value) return ''
  const trimmed = value.trim()
  if (!trimmed) return `请输入${label}`
  for (const character of trimmed) {
    const code = character.charCodeAt(0)
    if (code < 33 || code === 127) return `${label}不能包含空格或控制字符`
  }
  return ''
}

function invalidate(): void {
  generation += 1
  controller?.abort()
  controller = null
  loading.value = false
  report.value = null
  errorMessage.value = ''
  dateRangeError.value = ''
  copyMessage.value = ''
  summaryOpen.value = false
}

watch([userId, identifier, identifierKind, dateRange, keyword], invalidate)
watch([() => auth.session?.user.userId, () => auth.isAdmin], () => {
  checkedIdentifiers.value = false
  invalidate()
})
onBeforeUnmount(invalidate)

function reset(): void {
  checkedIdentifiers.value = false
  invalidate()
  userId.value = ''
  identifier.value = ''
  identifierKind.value = 'auto'
  dateRange.value = null
  keyword.value = ''
}

async function run(): Promise<void> {
  if (loading.value) return
  invalidate()
  checkedIdentifiers.value = true
  if (employeeError.value || identifierError.value) return
  const [from, to] = dateRange.value ?? ['', '']
  const dateError = approvalQueryDateError(from, to)
  if (dateError) { dateRangeError.value = dateError; return }
  controller = new AbortController()
  const activeController = controller
  const version = generation
  loading.value = true
  try {
    const result = await diagnoseTravelApproval({
      userId: userId.value.trim(), approvalIdentifier: identifier.value.trim(),
      identifierKind: identifierKind.value,
      ...(from ? { from, to } : {}),
      ...(keyword.value.trim() ? { keyword: keyword.value.trim() } : {}),
    }, activeController.signal)
    if (version === generation && !activeController.signal.aborted) report.value = result
  } catch (error) {
    if (version === generation && !activeController.signal.aborted) {
      errorMessage.value = apiErrorMessage(error, '审批诊断请求失败，请重试')
    }
  } finally {
    if (version === generation) {
      loading.value = false
      controller = null
    }
  }
}

async function copySummary(): Promise<void> {
  const version = generation
  try {
    await navigator.clipboard.writeText(diagnosticSummary.value)
    if (version === generation) copyMessage.value = '已复制诊断摘要'
  } catch {
    if (version !== generation) return
    summaryOpen.value = true
    copyMessage.value = '请选中下方摘要手动复制'
  }
}
</script>

<template>
  <el-card
    id="approval-diagnostics"
    shadow="never"
    class="content-card settings-config-card approval-diagnostics-card"
    data-testid="approval-diagnostics-card"
    role="region"
    aria-labelledby="approval-diagnostics-heading"
    tabindex="-1"
  >
    <template #header>
      <div class="settings-card-heading">
        <h2 id="approval-diagnostics-heading">
          出差审批诊断
        </h2>
      </div>
    </template>
    <p class="field-help settings-card-intro">
      只读诊断，不修改审批、草稿或模板配置。
    </p>
    <el-form
      class="field-errors-in-flow"
      label-position="top"
      @submit.prevent="run"
    >
      <div
        class="diagnostic-form-grid"
        :class="{ 'diagnostic-form-grid--mobile': props.mobile }"
      >
        <AccessibleFormItem
          v-slot="{ inputAttrs }"
          label="员工 userId"
          :error="employeeError"
        >
          <el-input
            v-bind="inputAttrs"
            v-model="userId"
            aria-label="诊断员工 userId"
            autocomplete="off"
            :maxlength="128"
            :disabled="loading"
            placeholder="钉钉员工 userId"
          />
        </AccessibleFormItem>
        <AccessibleFormItem
          v-slot="{ inputAttrs }"
          label="审批编号 / 实例 ID"
          :error="identifierError"
        >
          <el-input
            v-bind="inputAttrs"
            v-model="identifier"
            aria-label="诊断审批编号或实例 ID"
            autocomplete="off"
            :maxlength="512"
            :disabled="loading"
            placeholder="支持审批页面的长数字编号或实例 ID"
          />
        </AccessibleFormItem>
      </div>
      <details class="diagnostic-advanced">
        <summary>更多查询条件</summary>
        <p class="field-help">
          {{ APPROVAL_QUERY_DATE_HINT }}开始诊断后按所填范围和关键词复现员工查询。
        </p>
        <div
          class="diagnostic-form-grid"
          :class="{ 'diagnostic-form-grid--mobile': props.mobile }"
        >
          <el-form-item
            label="查询日期范围"
            :error="dateRangeError"
          >
            <ApprovalQueryRangePicker
              v-model="dateRange"
              label="诊断查询日期范围"
              :mobile="props.mobile"
              :disabled="loading"
            />
          </el-form-item>
          <el-form-item label="原查询关键词">
            <el-input
              v-model="keyword"
              aria-label="诊断查询关键词"
              :maxlength="100"
              :disabled="loading"
              placeholder="可留空，匹配标题或审批编号"
            />
          </el-form-item>
          <el-form-item label="审批标识类型">
            <el-select
              v-model="identifierKind"
              aria-label="审批标识类型"
              :disabled="loading"
            >
              <el-option
                label="自动识别"
                value="auto"
              />
              <el-option
                label="审批编号"
                value="business_id"
              />
              <el-option
                label="实例 ID"
                value="instance_id"
              />
            </el-select>
          </el-form-item>
        </div>
      </details>
      <div class="settings-card-actions">
        <el-button
          native-type="button"
          @click="reset"
        >
          {{ loading ? '取消并清空' : '清空' }}
        </el-button>
        <el-button
          type="primary"
          native-type="submit"
          :loading="loading"
        >
          开始诊断
        </el-button>
      </div>
    </el-form>
    <el-alert
      v-if="loading"
      title="正在复现员工查询并核对审批，尚未得出结论"
      type="primary"
      :closable="false"
      show-icon
    />
    <ActionableAlert
      v-if="errorMessage"
      :message="errorMessage"
    />
    <section
      v-if="report"
      class="diagnostic-report"
      aria-label="审批诊断结果"
      aria-live="polite"
    >
      <div class="diagnostic-overview">
        <el-tag :type="resultType === 'error' ? 'danger' : resultType">
          {{ outcomeLabels[report.outcome] }}
        </el-tag>
        <p class="diagnostic-overview__reason">
          {{ resultReason }}
        </p>
        <div
          v-if="report.hints.length"
          class="diagnostic-overview__guidance"
        >
          <strong>下一步</strong>
          <ul class="diagnostic-hints">
            <li
              v-for="hint in report.hints"
              :key="hint"
            >
              {{ hint }}
            </li>
          </ul>
        </div>
        <p class="diagnostic-request-id">
          <RequestErrorMessage :request-id="report.requestId" />
        </p>
      </div>
      <details class="diagnostic-details">
        <summary>查看检查详情</summary>
        <p
          v-if="report.summary !== resultReason"
          class="field-help"
        >
          {{ report.summary }}
        </p>
        <p class="field-help">
          本次范围：{{ report.queryWindow.from }} 至 {{ report.queryWindow.to }} · {{ checkedAt }}
        </p>
        <p
          v-if="report.counts"
          class="field-help"
        >
          以下数量统计员工查询阶段；额外的目标回查不计入这些数量。
        </p>
        <dl
          v-if="report.counts"
          class="diagnostic-metrics"
          :class="{ 'diagnostic-metrics--mobile': props.mobile }"
        >
          <div
            v-for="metric in metrics"
            :key="metric.key"
          >
            <dt>{{ metric.label }}</dt><dd>{{ report.counts[metric.key] ?? '未完成' }}</dd>
          </div>
        </dl>
        <el-descriptions
          v-if="report.record"
          :column="props.mobile ? 1 : 2"
          border
        >
          <el-descriptions-item label="发起人与输入 userId">
            {{ report.record.ownerMatches ? '一致' : '不一致' }}
          </el-descriptions-item>
          <el-descriptions-item label="审批状态">
            {{ report.record.status === 'COMPLETED' ? '已完成' : report.record.status === 'RUNNING' ? '进行中' : report.record.status === 'TERMINATED' ? '已终止' : '其他或未知状态' }}
          </el-descriptions-item>
          <el-descriptions-item label="审批结果">
            {{ report.record.result === 'agree' ? '同意' : report.record.result === 'refuse' ? '拒绝' : '其他或未给出' }}
          </el-descriptions-item>
          <el-descriptions-item label="行程类型">
            {{ report.record.sameDay === null ? '未确认' : report.record.sameDay ? '同日行程' : '跨日行程' }}
          </el-descriptions-item>
          <el-descriptions-item
            v-if="report.record.createdDate"
            label="审批发起日期"
          >
            {{ report.record.createdDate }}
          </el-descriptions-item>
          <el-descriptions-item
            v-if="report.record.startDate"
            label="行程日期"
          >
            {{ report.record.startDate }} 至 {{ report.record.endDate }}
          </el-descriptions-item>
        </el-descriptions>
        <ol class="diagnostic-checks">
          <li
            v-for="item in report.checks"
            :key="item.key"
          >
            <div>
              <el-tag
                :type="checkTypes[item.status]"
                size="small"
              >
                {{ checkLabels[item.status] }}
              </el-tag><strong>{{ item.label }}</strong>
            </div>
            <p>{{ item.message }}</p>
          </li>
        </ol>
        <p
          v-if="report.error"
          class="field-help"
        >
          错误代码：{{ report.error.code }}<span v-if="report.error.upstreamErrorCode"> · 钉钉错误：{{ report.error.upstreamErrorCode }}</span>
        </p>
        <p class="field-help">
          {{ resultScopeNote }}
        </p>
      </details>
      <div class="diagnostic-export">
        <el-button @click="copySummary">
          复制诊断摘要
        </el-button>
        <p
          v-if="copyMessage"
          class="field-help"
          role="status"
        >
          {{ copyMessage }}
        </p>
        <details
          :open="summaryOpen"
          class="diagnostic-summary"
        >
          <summary>查看诊断摘要</summary>
          <el-input
            type="textarea"
            :model-value="diagnosticSummary"
            readonly
            :rows="8"
            aria-label="诊断摘要"
          />
        </details>
      </div>
    </section>
  </el-card>
</template>

<style scoped>
.diagnostic-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 18px; }
.diagnostic-form-grid--mobile { grid-template-columns: minmax(0, 1fr); }
@media (max-width: 640px) {
  .diagnostic-form-grid { grid-template-columns: minmax(0, 1fr); }
}
.diagnostic-form-grid :deep(.el-date-editor), .diagnostic-form-grid :deep(.el-select) { width: 100%; }
.diagnostic-advanced > summary { margin: 0; }
summary { cursor: pointer; font-weight: 600; margin-bottom: 12px; }
.diagnostic-advanced[open] > .field-help { margin-bottom: 10px; }
.approval-diagnostics-card :deep(.el-alert) { margin-top: 12px; }
.diagnostic-report { margin-top: 20px; overflow-wrap: anywhere; }
.diagnostic-metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin: 18px 0; }
.diagnostic-metrics--mobile { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.diagnostic-metrics div { padding: 12px; border: 1px solid var(--el-border-color-light); border-radius: 6px; }
.diagnostic-metrics dt { font-size: var(--expense-font-size-meta); color: var(--el-text-color-secondary); }
.diagnostic-metrics dd { margin: 4px 0 0; font-size: 20px; font-weight: 600; }
.diagnostic-checks { padding-left: 22px; margin: 20px 0; }
.diagnostic-checks li { padding: 5px 0; }
.diagnostic-checks li > div { display: flex; align-items: center; gap: 10px; }
.diagnostic-checks p { margin: 6px 0; color: var(--el-text-color-regular); overflow-wrap: anywhere; }
.diagnostic-hints { padding-left: 22px; line-height: 1.7; }
.diagnostic-overview {
  padding: 14px 16px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 8px;
}
.diagnostic-overview__reason {
  margin: 8px 0 0;
  color: var(--el-text-color-primary);
  font-weight: 600;
}
.diagnostic-overview__guidance {
  display: grid;
  gap: 4px;
  margin-top: 10px;
  color: var(--el-text-color-regular);
}
.diagnostic-overview__guidance .diagnostic-hints { margin: 0; }
.diagnostic-overview .diagnostic-request-id { margin: 6px 0 0; }
.diagnostic-details { margin: 12px 0; padding: 10px 14px; border: 1px solid var(--el-border-color-light); border-radius: 8px; }
.diagnostic-details > summary { margin: 0; }
.diagnostic-details[open] > summary { margin-bottom: 8px; }
.diagnostic-details .diagnostic-checks { margin-block: 12px; }
.diagnostic-export { display: grid; justify-items: start; gap: 6px; }
.diagnostic-export .diagnostic-summary { width: 100%; margin-top: 0; }
.diagnostic-request-id { overflow-wrap: anywhere; }
.diagnostic-summary { margin-top: 14px; }
</style>
