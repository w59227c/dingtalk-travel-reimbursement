import axios from 'axios'

interface ErrorEnvelope {
  requestId?: unknown
  error?: {
    code?: unknown
    message?: unknown
  }
}

export class ReportedApiError extends Error {
  constructor(readonly code: string, message: string, readonly requestId: string) {
    super(message)
  }
}

function errorEnvelope(error: unknown): ErrorEnvelope | null {
  if (error instanceof ReportedApiError) return { error, requestId: error.requestId }
  if (!axios.isAxiosError(error)) return null
  const data: unknown = error.response?.data
  return data && typeof data === 'object' ? (data as ErrorEnvelope) : null
}

export function apiErrorCode(error: unknown): string | null {
  const code = errorEnvelope(error)?.error?.code
  return typeof code === 'string' && code ? code : null
}

export function isDelegationContextError(error: unknown): boolean {
  const code = apiErrorCode(error)
  return code === 'REIMBURSEMENT_DELEGATION_FORBIDDEN'
    || code === 'REIMBURSEMENT_DELEGATION_INVALID'
    || code === 'REIMBURSEMENT_CONTEXT_INVALID'
}

const expectedInputErrorCodes = new Set([
  'EMPTY_FILE', 'FILE_TOO_LARGE', 'UNSUPPORTED_FILE', 'UNSUPPORTED_FILE_TYPE', 'MULTI_PAGE_PDF_UNSUPPORTED', 'INVALID_PDF',
  'REIMBURSEMENT_FILE_LIMIT', 'REIMBURSEMENT_DRAFT_STORAGE_LIMIT', 'REIMBURSEMENT_FILE_DUPLICATE',
  'RECEIPT_KEYWORD_EXISTS', 'RECEIPT_KEYWORD_LIMIT',
  'GENERAL_APPROVAL_TEMPLATE_DIRECTORY_LIMIT',
])

export function apiErrorMessage(error: unknown, fallback: string): string {
  const envelope = errorEnvelope(error)
  const message = envelope?.error?.message
  if (typeof message === 'string' && message.trim()) {
    const code = apiErrorCode(error) ?? ''
    return expectedInputErrorCodes.has(code) ? message.trim() : withRequestId(message.trim(), envelope?.requestId)
  }
  if (axios.isAxiosError(error) && !error.response) {
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      return '等待服务响应超时，请稍后重试'
    }
    if (error.code === 'ERR_NETWORK') return '暂时无法连接报销服务，请检查网络后重试'
  }
  if (error instanceof Error && error.message && !axios.isAxiosError(error)) return error.message
  return fallback
}

export function withRequestId(message: string, requestId: unknown): string {
  return typeof requestId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(requestId)
    ? `${message}（请求编号 ${requestId}）`
    : message
}

export function splitRequestError(message: string) {
  const match = /（请求编号 ([A-Za-z0-9][A-Za-z0-9._:-]{0,63})）/u.exec(message)
  return match
    ? { reason: message.replace(match[0], '').trim(), requestId: match[1] }
    : { reason: message, requestId: undefined }
}

export function withoutRetryHint(reason: string): string {
  return reason.replace(/[，；。]请(?:稍后|重新)?重试[。！]?$/u, '')
}

export function withApiErrorRequestId(message: string, error: unknown): string {
  return withRequestId(message, errorEnvelope(error)?.requestId)
}
