import type { OcrStageTiming, RequestCategory, RequestLogEvent, RequestLogSummary } from '@/api/requestDiagnostics'
import { REIMBURSEMENT_SUBMISSION_PROGRESS_LABELS } from '@/stores/reimbursementSubmission'
import type { GeneralApprovalIncompleteReason } from '@/types/reimbursements'

export const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
})
export const eventKinds = {
  http: '服务请求',
  oa: 'OA 后台处理',
  ocr: '材料识别',
  dingtalk: '钉钉调用',
  source: '共享请求',
  cache: '缓存',
  directory: '部门目录同步',
} as const
const phaseOperations: Record<string, string> = {
  worker_attempt: '开始本次处理',
  worker_transition: '更新处理状态',
  worker_failure: '执行提交任务',
  ocr_recovery: '恢复识别状态',
  admin_recovery: '管理员已处理核对结果',
  user_recheck: '申请重新核对',
  general_approval_browse: '普通费用审批查询',
  reimbursement_options: '读取报销选项',
  department_directory_sync: '更新部门目录',
}
const templateDirectoryPath = '/api/admin/general-approval-query-templates'
const departmentSyncPath = '/api/admin/directory/departments/sync'
const cacheLabels: Record<string, string> = {
  hit: '命中缓存', miss: '未命中缓存', list_hit: '复用审批列表', read_hit: '复用审批详情',
}
const apiFamilyLabels = { openapi: 'OpenAPI', oapi: '旧版 OAPI', signed_upload: '签名上传' } as const
const triggerLabels: Record<string, string> = {
  background: '后台任务', login: '钉钉登录', approval_browse: '审批查询',
  display_options: '读取报销选项', business_request: '业务请求',
}
const incompleteReasonLabels: Record<GeneralApprovalIncompleteReason, string> = {
  directory: '模板目录读取失败', directoryLimit: '模板目录达到读取上限',
  list: '审批列表读取失败', detail: '审批详情读取失败', pagination: '分页进度异常',
  limit: '达到查询上限', quota: '钉钉 API 额度已用尽', rate: '钉钉接口限流',
  permission: '缺少审批读取权限', date: '查询日期受限', ip: '出口 IP 不在白名单',
  credentials: '钉钉应用凭证不可用', timeout: '等待响应超时',
  connection: '连接失败', busy: '钉钉服务繁忙',
}

export function operationLabel(event: RequestLogEvent): string {
  const operation = event.operation
  const label = operation && (phaseOperations[operation]
    ?? (event.kind === 'dingtalk' ? requestOperations[operation] : undefined) ?? operation)
  return [event.method, label]
    .filter(Boolean).join(' ') || eventKinds[event.kind]
}

export function statusLabel(event: RequestLogEvent): string {
  if (event.cacheOutcome) return cacheLabels[event.cacheOutcome] ?? event.cacheOutcome
  if (event.operation === 'worker_failure') return 'OA 后台处理异常'
  if (event.incompleteReasons?.length) {
    const label = event.operation === templateDirectoryPath ? '模板目录读取未完成' : '审批查询未完成'
    return event.status ? `${label} · HTTP ${event.status}` : label
  }
  if (event.kind === 'directory') return event.errorCode ? '同步失败' : '同步完成'
  if (event.operation === departmentSyncPath && event.status === 202) return '同步请求已受理 · HTTP 202'
  if (event.errorCode === 'OCR_CANCELLED') return event.status ? `识别已中断 · HTTP ${event.status}` : '识别已中断'
  if (event.errorCode === 'OCR_INTERRUPTED') return '识别因服务中断未完成'
  if (event.kind === 'dingtalk' && event.errorCode) {
    const status = event.status ?? event.transportStatus
    return status ? `调用失败 · HTTP ${status}` : '调用失败'
  }
  if (event.status && event.status >= 200 && event.status < 300 && event.errorCode) {
    return `处理失败 · HTTP ${event.status}`
  }
  if (event.status) return `HTTP ${event.status}`
  if (event.phase) return REIMBURSEMENT_SUBMISSION_PROGRESS_LABELS[event.phase]
  if (event.errorCode) return '调用失败'
  if (event.failureKind) return '调用失败'
  if ((event.transportStatus ?? 0) >= 400) return `上游响应异常 · HTTP ${event.transportStatus}`
  if (rejectedSignedUpload(event)) return `调用失败 · HTTP ${event.transportStatus}`
  if (event.transportStatus !== undefined) return event.retry ? '重试已收到响应' : '已收到上游响应'
  if (event.retry) return '发起重试'
  return event.kind === 'source' ? '' : '发起调用'
}

export type ListRefreshState = 'loading' | 'failed'

export function compareLogPositions(
  left: Pick<RequestLogEvent, 'at' | 'id'>, right: Pick<RequestLogEvent, 'at' | 'id'>,
): number {
  // The API returns UTC ISO 8601 timestamps. Keep sub-millisecond precision for cursors.
  if (left.at !== right.at) return left.at < right.at ? -1 : 1
  return left.id - right.id
}

export function timelineType(event: RequestLogEvent): '' | 'warning' | 'danger' {
  const status = event.status ?? event.transportStatus ?? 0
  if (event.errorCode || event.failureKind || status >= 500 || rejectedSignedUpload(event)) return 'danger'
  if (event.incompleteReasons?.length || event.retry || status >= 400) return 'warning'
  return ''
}

function rejectedSignedUpload(event: RequestLogEvent): boolean {
  const status = event.transportStatus
  return event.apiFamily === 'signed_upload' && status !== undefined && (status < 200 || status >= 300)
}

export function incompleteReasons(event: RequestLogEvent): string {
  return event.incompleteReasons?.map(reason => incompleteReasonLabels[reason] ?? reason).join('、') ?? ''
}

export function failureKindLabel(event: RequestLogEvent): string {
  if (!event.failureKind) return ''
  return event.failureKind === 'timeout' ? '等待响应超时' : '连接失败'
}

export function eventTechnicalDetails(event: RequestLogEvent): [string, string][] {
  const details: [string, string][] = [
    ['异常类型', event.exceptionType ?? ''],
    ['下次处理', event.nextAttemptAt ? dateFormat.format(new Date(event.nextAttemptAt)) : ''],
    ['日志级别', event.level ?? ''],
    ['触发场景', event.trigger ? triggerLabels[event.trigger] ?? event.trigger : ''],
    ['接口类型', event.apiFamily ? apiFamilyLabels[event.apiFamily] : ''],
    ['上游响应', transportDetail(event)],
    ['调用尝试', event.retry === true ? '重试' : event.retry === false ? '首次' : ''],
    ['操作标识', event.kind === 'dingtalk' && event.operation && requestOperations[event.operation]
      ? event.operation : ''],
  ]
  return details.filter(([, value]) => value)
}

function transportDetail(event: RequestLogEvent): string {
  if (event.transportStatus === undefined) return ''
  const value = `HTTP ${event.transportStatus}`
  const status = statusLabel(event)
  return status === value || status.endsWith(` · ${value}`) ? '' : value
}

export const categoryLabels: Record<RequestCategory, string> = {
  files: '报销材料',
  ocr: '材料识别',
  approvals: '审批查询',
  excel: 'Excel 预览与下载',
  oa: 'OA 提交',
  settings: '系统设置',
  dingtalk: '钉钉调用',
  other: '其他请求',
}

const requestErrorLabels: Record<string, string> = {
  OCR_TIMEOUT: '识别超时',
  OCR_BUSY: '识别繁忙',
  OCR_FAILED: '识别失败',
  OCR_CANCELLED: '识别已中断',
  OCR_INTERRUPTED: '识别因服务中断未完成',
  DIAGNOSIS_TIMEOUT: '审批诊断超时',
  DIAGNOSIS_FAILED: '审批诊断失败',
  CALENDAR_SYNC_NETWORK: '节假日获取网络异常',
  CALENDAR_SYNC_STORAGE: '保存节假日安排失败',
  CALENDAR_SYNC_TIMEOUT: '节假日获取超时',
  DIRECTORY_SYNC_TIMEOUT: '部门同步超时',
  DIRECTORY_SYNC_INTERRUPTED: '部门同步已中断',
  DIRECTORY_SYNC_STORAGE: '保存部门目录失败',
  DIRECTORY_TREE_INVALID: '钉钉部门层级异常',
  DIRECTORY_TREE_LIMIT: '部门目录超过同步上限',
  REQUEST_TOO_LARGE: '上传大小超限',
}

const dingtalkFailureReasons: Record<string, string> = {
  DINGTALK_API_QUOTA_EXCEEDED: '钉钉 API 额度已用尽',
  DINGTALK_RATE_LIMITED: '钉钉接口限流',
  DINGTALK_UPSTREAM_BUSY: '钉钉服务繁忙',
  DINGTALK_PERMISSION_MISSING: '钉钉应用权限不足',
  DINGTALK_IP_NOT_ALLOWED: '服务器出口 IP 不在钉钉白名单',
  DINGTALK_APP_TOKEN_INVALID: '钉钉应用凭证已失效',
  DINGTALK_APP_CREDENTIALS_UNAVAILABLE: '无法获取钉钉应用凭证',
}

const requestOperations: Record<string, string> = {
  login_identity_read: '读取钉钉登录身份',
  employee_read: '读取钉钉员工资料',
  department_read: '读取钉钉部门资料',
  department_children_read: '读取钉钉下级部门',
  employee_search: '查找钉钉员工',
  workflow_template_list: '读取钉钉审批模板目录',
  workflow_form_schema_read: '读取钉钉审批表单',
  workflow_instance_list: '读取钉钉审批列表',
  workflow_instance_read: '读取钉钉审批详情',
  workflow_instance_create: '创建钉钉审批',
  workflow_approval_space_read: '读取审批附件空间',
  storage_upload_info_read: '获取审批附件上传地址',
  storage_file_put: '发送审批附件',
  storage_file_commit: '提交审批附件',
  storage_file_probe: '核对审批附件',
  storage_file_recycle: '清理审批附件',
  '/api/auth/dingtalk': '钉钉登录',
  '/api/admin/attendance-calendars/sync': '获取节假日安排',
  '/api/admin/oa/travel-approvals/diagnose': '诊断出差审批',
  '/api/admin/oa/templates/catalog/inspect': '检查 OA 模板目录',
  '/api/admin/oa/templates/general/inspect': '检查普通费用模板',
  [templateDirectoryPath]: '读取审批模板目录',
  [departmentSyncPath]: '部门同步',
  department_directory_sync: '部门同步',
}

export const ocrStageLabels: Record<OcrStageTiming['stage'], string> = {
  queue: '排队', read_file: '读取文件', model: '模型执行', worker: '识别进程',
}

export function ocrStageResult(timing: OcrStageTiming): string {
  const duration = `${timing.durationMs} ms`
  if (timing.outcome === 'failed') return `失败 · ${duration}`
  if (timing.outcome === 'cancelled') return `已中断 · ${duration}`
  return duration
}

function approvalSummary(reasons: GeneralApprovalIncompleteReason[]): string {
  const steps = ['directory', 'list', 'detail'] as const
  const affected = steps.filter(step => reasons.includes(step))
  if (affected.length !== 1) {
    return reasons.length === 1 ? `审批查询未完成 · ${incompleteReasonLabels[reasons[0]!]}` : '审批查询未完成'
  }
  const step = affected[0]!
  if (!reasons.includes('timeout')) return incompleteReasonLabels[step]
  const operations = { directory: '读取模板目录', list: '读取审批列表', detail: '读取审批详情' }
  return `${operations[step]}超时`
}

function summaryOperation(event: RequestLogSummary): string {
  if (event.operation === '/api/admin/attendance-calendars/sync' && event.method === 'GET') return '读取节假日获取状态'
  if (event.operation && requestOperations[event.operation]) return requestOperations[event.operation]!
  if (event.category === 'files') {
    if (event.operation?.includes('/preview/') || event.operation?.endsWith('/content')) return '读取报销文件'
    if (event.method === 'POST' && event.operation?.endsWith('/files')) return '上传报销文件'
  }
  if (event.category === 'excel') return '生成 Excel 预览或下载'
  return categoryLabels[event.category]
}

export function requestSummaryLabel(event: RequestLogSummary): string {
  if (event.incompleteReasons?.length) return approvalSummary(event.incompleteReasons)
  if (event.operation === departmentSyncPath && event.status === 202) return '部门同步已受理'
  if (event.operation === 'worker_failure') return statusLabel(event)
  if (event.phase) return REIMBURSEMENT_SUBMISSION_PROGRESS_LABELS[event.phase]
  const operation = summaryOperation(event)
  if (event.outcome === 'failure' && event.ocrStages?.length) {
    const stage = event.ocrStages.find(timing => timing.outcome === 'failed' || timing.outcome === 'cancelled')
    if (stage) {
      const labels = { queue: '识别排队', read_file: '读取识别文件', model: 'OCR 模型执行', worker: '识别进程' }
      const reason = event.errorCode === 'OCR_TIMEOUT' ? '超时' : event.errorCode === 'OCR_BUSY' ? '繁忙' : '失败'
      return `${labels[stage.stage]}${stage.outcome === 'cancelled' ? '已中断' : reason}`
    }
  }
  if (event.errorCode && requestErrorLabels[event.errorCode]) return requestErrorLabels[event.errorCode]!
  if (event.operation === '/api/admin/attendance-calendars/sync' && event.method === 'POST') {
    if (event.outcome === 'processing') return '节假日获取尚未完成'
    if (event.outcome === 'success') return '节假日安排已维护'
  }
  if (event.outcome === 'failure') {
    if (event.failureKind === 'timeout' || event.errorCode === 'DINGTALK_REQUEST_TIMEOUT' || event.status === 504) return `${operation}超时`
    if (event.failureKind === 'transport' || event.errorCode === 'DINGTALK_CONNECTION_FAILED') return `${operation}连接失败`
    const reason = event.errorCode && dingtalkFailureReasons[event.errorCode]
    return `${operation}失败${reason ? ` · ${reason}` : ''}`
  }
  if (event.outcome === 'warning') return `${operation}未完成`
  return `${operation}${event.outcome === 'processing' ? '处理中' : '成功'}`
}
