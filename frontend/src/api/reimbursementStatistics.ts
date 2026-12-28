import type { ApiEnvelope } from '@/types/auth'
import { http } from './http'

interface SubmissionCounts {
  people: number
  count: number
}

export interface ReimbursementStatistics {
  month: string
  travel: SubmissionCounts
  general: SubmissionCounts
  total: SubmissionCounts
}

export async function getReimbursementStatistics(month: string, signal: AbortSignal) {
  const response = await http.get<ApiEnvelope<ReimbursementStatistics>>('/admin/reimbursement-statistics', {
    params: { month }, signal,
  })
  return response.data.data
}
