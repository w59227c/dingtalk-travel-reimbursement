import { http } from './http'
import type { ApiEnvelope } from '@/types/auth'
import type { GeneralApprovalIncompleteReason, ReimbursementSubmissionStatus } from '@/types/reimbursements'
import type { DirectoryEntry } from './settings'

export interface OcrStageTiming {
  stage: 'queue' | 'read_file' | 'model' | 'worker'
  durationMs: number
  outcome: 'completed' | 'failed' | 'cancelled'
}

export interface RequestLogEvent {
  id: number
  at: string
  kind: 'http' | 'oa' | 'ocr' | 'dingtalk' | 'source' | 'cache' | 'directory'
  operation?: string
  phase?: ReimbursementSubmissionStatus
  method?: string
  status?: number
  durationMs?: number
  ocrStages?: OcrStageTiming[]
  errorCode?: string
  incompleteReasons?: GeneralApprovalIncompleteReason[]
  upstreamErrorCode?: string
  upstreamSubcode?: string
  upstreamRequestId?: string
  sourceRequestId?: string
  failureKind?: 'timeout' | 'transport'
  retry?: boolean
  level?: string
  trigger?: string
  apiFamily?: 'openapi' | 'oapi' | 'signed_upload'
  transportStatus?: number
  cacheOutcome?: string
  exceptionType?: string
  nextAttemptAt?: string
}

export interface RequestLogActivity {
  events: number
  dingtalkAttempts: number
  dingtalkRetries: number
  oaAttempts: number
}

export interface RequestLogPage {
  requestId: string
  latest: RequestLogEvent | null
  events: RequestLogEvent[]
  nextAfterId: number | null
  activity?: RequestLogActivity
  earlierIssue?: RequestLogEvent | null
}

export type DiagnosticHours = 1 | 24 | 168 | 336
export type RequestCategory = 'files' | 'ocr' | 'approvals' | 'excel' | 'oa' | 'settings' | 'dingtalk' | 'other'
export type RequestOutcome = 'failure' | 'warning' | 'success' | 'processing'
export interface RequestLogFilters {
  hours: DiagnosticHours
  category: RequestCategory | 'all'
  outcome: RequestOutcome | 'all' | 'abnormal'
  employeeId?: string
}
export interface RequestListCursor {
  snapshotId: number
  beforeId: number
}
export interface RequestLogSummary extends RequestLogEvent {
  requestId: string
  category: RequestCategory
  outcome: RequestOutcome
}
export interface RequestListPage {
  items: RequestLogSummary[]
  nextCursor: RequestListCursor | null
}
export interface SystemLogEvent {
  id: number
  code: 'SERVICE_READINESS' | 'OCR_STARTUP' | 'OA_WORKER_POLL' | 'CALENDAR_FETCH' | 'CALENDAR_SCHEDULER'
    | 'TEMP_FILE_CLEANUP' | 'STAGING_CLEANUP'
  year: number | null
  firstAt: string
  lastAt: string
  resolvedAt: string | null
  occurrences: number
  reason: string | null
}
export interface SystemLogPage {
  items: SystemLogEvent[]
  nextBeforeId: number | null
}

export type DiagnosticExportSelection =
  | ({ scope: 'requests' } & RequestLogFilters)
  | { scope: 'request'; requestId: string }
  | { scope: 'system'; hours: DiagnosticHours }

interface DiagnosticExportMetadata {
  version: number
  generatedAt: string
  eventLimitReached: boolean
}

type DiagnosticExportFile = DiagnosticExportMetadata & (
  | {
    scope: 'requests' | 'request'
    filters: object
    requestLimitReached: boolean
    timelineRetainedSince: string
    requests: { requestId: string; summary?: RequestLogSummary; events: RequestLogEvent[] }[]
  }
  | { scope: 'system'; filters: { hours: DiagnosticHours }; systemEvents: SystemLogEvent[] }
)

export async function exportDiagnosticLogs(
  selection: DiagnosticExportSelection, signal: AbortSignal,
): Promise<DiagnosticExportFile> {
  const response = await http.post<ApiEnvelope<DiagnosticExportFile>>(
    '/admin/diagnostics/request-logs/export', selection, { signal },
  )
  return response.data.data
}

export async function searchRequestLogs(
  requestId: string, signal: AbortSignal, afterId?: number,
): Promise<RequestLogPage> {
  const response = await http.post<ApiEnvelope<RequestLogPage>>(
    '/admin/diagnostics/request-logs/search', { requestId, afterId }, { signal },
  )
  return response.data.data
}

export async function listRequestLogs(
  filters: RequestLogFilters, signal: AbortSignal, cursor?: RequestListCursor,
): Promise<RequestListPage> {
  const response = await http.post<ApiEnvelope<RequestListPage>>(
    '/admin/diagnostics/request-logs/list', { ...filters, cursor }, { signal },
  )
  return response.data.data
}

export async function listSystemEvents(
  hours: DiagnosticHours, signal: AbortSignal, beforeId?: number,
): Promise<SystemLogPage> {
  const response = await http.post<ApiEnvelope<SystemLogPage>>(
    '/admin/diagnostics/request-logs/system-events', { hours, beforeId }, { signal },
  )
  return response.data.data
}

export async function searchRequestLogEmployees(
  query: string, signal: AbortSignal,
): Promise<{ items: DirectoryEntry[]; warning?: string }> {
  const response = await http.post<ApiEnvelope<{ items: DirectoryEntry[]; warning?: string }>>(
    '/admin/diagnostics/request-logs/employees', { query }, { signal },
  )
  return response.data.data
}
