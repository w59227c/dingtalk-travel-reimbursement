import { http } from './http'
import type { ApiEnvelope } from '@/types/auth'
import type { GeneralApprovalTemplate } from '@/types/reimbursements'

const QUERY_POLICY_TIMEOUT_MS = 120_000

export interface GeneralApprovalQueryPolicy {
  excludedTemplates: GeneralApprovalTemplate[]
  revision: string
  valid: boolean
}

export interface GeneralApprovalQueryDirectory {
  items: GeneralApprovalTemplate[]
  complete: boolean
  limitReached?: boolean
  requestId?: string
}

export async function getGeneralApprovalQueryPolicy(signal?: AbortSignal): Promise<GeneralApprovalQueryPolicy> {
  const response = await http.get<ApiEnvelope<GeneralApprovalQueryPolicy>>('/admin/general-approval-query-policy', { signal })
  return response.data.data
}

export async function getGeneralApprovalQueryTemplates(signal?: AbortSignal, refresh = false): Promise<GeneralApprovalQueryDirectory> {
  const response = await http.post<ApiEnvelope<GeneralApprovalQueryDirectory>>('/admin/general-approval-query-templates', undefined, {
    signal, timeout: QUERY_POLICY_TIMEOUT_MS, ...(refresh ? { params: { refresh: true } } : {}),
  })
  return response.data.data
}

export async function updateGeneralApprovalQueryPolicy(
  excludedProcessCodes: string[], revision: string, signal?: AbortSignal,
): Promise<GeneralApprovalQueryPolicy> {
  const response = await http.put<ApiEnvelope<GeneralApprovalQueryPolicy>>('/admin/general-approval-query-policy', {
    excludedProcessCodes, expectedRevision: revision,
  }, { signal, timeout: QUERY_POLICY_TIMEOUT_MS })
  return response.data.data
}
