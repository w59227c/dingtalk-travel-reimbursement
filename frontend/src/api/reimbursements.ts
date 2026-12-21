import axios from 'axios'

import { ReportedApiError } from './errors'
import { filenameFromContentDisposition } from './excel'
import { http, MATERIAL_REQUEST_TIMEOUT_MS, reimbursementContextHeaders } from './http'
import type { ApiEnvelope, Department } from '@/types/auth'
import type {
  OaReimbursementOptions,
  GeneralApproval,
  GeneralApprovalSearchResult,
  SavedGeneralApprovalDiagnostics,
  OaTravelApprovalList,
  ReimbursementDraft,
  ReimbursementDraftDepartment,
  ReimbursementDraftFile,
  ReimbursementDraftDeletion,
  ReimbursementDraftFileDeletion,
  ReimbursementDraftFileList,
  ReimbursementDraftFileMutation,
  ReimbursementDraftFileRole,
  ReimbursementDraftFileUpdate,
  ReimbursementDraftInput,
  ReimbursementDraftOcrInput,
  ReimbursementExcelPreview,
  ReimbursementExcelPreviewTicket,
  ReimbursementRelatedApprovalSelection,
  ReimbursementSubmission,
  ReimbursementSubmissionHistoryEntry,
  ReimbursementDraftSummary,
  ReimbursementKind,
  SubmitReimbursementInput,
} from '@/types/reimbursements'

const DRAFT_EXCEL_PREVIEW_FILENAME = '差旅费报销单预览.xlsx'
const APPROVAL_REQUEST_TIMEOUT_MS = 60_000
const GENERAL_APPROVAL_QUERY_TIMEOUT_MS = 120_000
const MATERIAL_READ_TIMEOUT_MS = 60_000
const MAX_RECEIPT_PREVIEW_PAGES = 30
const EXCEL_PREVIEW_REQUEST_TIMEOUT_MS = 60_000
const OA_CONFIRMATION_REQUEST_TIMEOUT_MS = 210_000
// Allow the server's 195s template and approval check before rendering Excel.
const GENERAL_EXCEL_TIMEOUT_MS = 195_000 + EXCEL_PREVIEW_REQUEST_TIMEOUT_MS

export interface ReimbursementRequestOptions {
  kind?: ReimbursementKind
  signal?: AbortSignal
  reimbursementContext?: string | null
  history?: boolean
}

function personalHistoryRequest(history?: boolean) {
  return history ? { params: { history: true }, headers: reimbursementContextHeaders(null) } : {}
}

function expectedDepartmentParams(department?: ReimbursementDraftDepartment) {
  return department ? { expectedDepartmentId: department.id, expectedDepartmentName: department.name } : {}
}

export interface UploadReimbursementDraftFileOptions extends ReimbursementRequestOptions {
  role?: ReimbursementDraftFileRole
  attachmentKind?: ReimbursementDraftFile['attachmentKind']
  autoClassify?: boolean
  manualItineraryAssociation?: boolean
  uploadOperationId?: string
}

export interface ReimbursementPdfPreviewPage {
  blob: Blob
  pageNumber: number
  pageCount: number
}

export interface ListOaTravelApprovalsOptions extends ReimbursementRequestOptions {
  from?: string
  to?: string
  query?: string
  reuseRecentOptions?: boolean
}

function draftUrl(draftId: string): string {
  return `/reimbursements/drafts/${encodeURIComponent(draftId)}`
}

function fileUrl(draftId: string, fileId: string): string {
  return `${draftUrl(draftId)}/files/${encodeURIComponent(fileId)}`
}

export async function getOaReimbursementOptions(
  options: ReimbursementRequestOptions & {
    reuseRecent?: boolean; storedOnly?: boolean; background?: boolean
  } = {},
): Promise<OaReimbursementOptions> {
  const response = await http.get<ApiEnvelope<OaReimbursementOptions>>(
    '/oa/reimbursements/options',
    { signal: options.signal, headers: reimbursementContextHeaders(options.reimbursementContext),
      ...(options.kind === 'general' || options.reuseRecent || options.storedOnly || options.background ? { params: {
        ...(options.kind === 'general' ? { kind: options.kind } : {}),
        ...(options.reuseRecent ? { reuseRecent: true } : {}),
        ...(options.storedOnly ? { storedOnly: true } : {}),
        ...(options.background ? { background: true } : {}),
      } } : {}) },
  )
  return response.data.data
}

export async function listOaTravelApprovals(
  options: ListOaTravelApprovalsOptions = {},
): Promise<OaTravelApprovalList> {
  const params: { from?: string; to?: string; q?: string; reuseRecentOptions?: true } = {}
  if (options.from !== undefined) params.from = options.from
  if (options.to !== undefined) params.to = options.to
  if (options.query !== undefined) params.q = options.query
  if (options.reuseRecentOptions) params.reuseRecentOptions = true
  const response = await http.get<ApiEnvelope<OaTravelApprovalList>>(
    '/oa/travel-approvals',
    {
      params,
      signal: options.signal,
      timeout: APPROVAL_REQUEST_TIMEOUT_MS,
    },
  )
  return response.data.data
}

async function normalizeBlobApiError(error: unknown): Promise<never> {
  if (
    axios.isAxiosError(error)
    && error.response
    && error.response.data instanceof Blob
  ) {
    try {
      error.response.data = JSON.parse(await error.response.data.text()) as unknown
    } catch {
      // Keep the original Axios error when the response is not a JSON envelope.
    }
  }
  throw error
}

export async function createReimbursementDraft(
  input: ReimbursementDraftInput,
  options: ReimbursementRequestOptions & { replaceCurrent?: { id: string; revision: number }; reuseExisting?: boolean; expectedDepartment?: ReimbursementDraftDepartment } = {},
): Promise<ReimbursementDraft> {
  const response = await http.post<ApiEnvelope<ReimbursementDraft>>(
    '/reimbursements/drafts',
    { expectedRevision: 0, input, ...(options.reuseExisting ? { reuseExisting: true } : {}),
      ...(options.kind === 'general' ? { kind: options.kind } : {}),
      ...(options.replaceCurrent ? { replacesDraftId: options.replaceCurrent.id, replacesDraftRevision: options.replaceCurrent.revision } : {}),
      ...expectedDepartmentParams(options.expectedDepartment) },
    { signal: options.signal, headers: reimbursementContextHeaders(options.reimbursementContext) },
  )
  return response.data.data
}

export async function listReimbursementSubmissionHistory(
  options: { signal?: AbortSignal } = {},
): Promise<ReimbursementSubmissionHistoryEntry[]> {
  const response = await http.get<ApiEnvelope<ReimbursementSubmissionHistoryEntry[]>>(
    '/reimbursements/submission-history',
    { signal: options.signal, headers: reimbursementContextHeaders(null) },
  )
  return response.data.data
}

interface WorkspaceListing {
  items: ReimbursementDraftSummary[]
  total: number
  workspaceVersion?: string
}

export async function listWorkspaceReimbursements(
  options: ReimbursementRequestOptions = {},
): Promise<WorkspaceListing> {
  const response = await http.get<ApiEnvelope<WorkspaceListing>>(
    '/reimbursements/workspace',
    {
      signal: options.signal,
      headers: reimbursementContextHeaders(options.reimbursementContext),
      params: options.kind === 'general' ? { kind: options.kind } : {},
    },
  )
  return response.data.data
}

export async function recoverReimbursementDraft(
  sourceId: string, expectedRevision: number, options: ReimbursementRequestOptions = {},
): Promise<ReimbursementDraft> {
  const response = await http.post<ApiEnvelope<ReimbursementDraft>>(
    `${draftUrl(sourceId)}/recover`, { expectedRevision }, { signal: options.signal, timeout: MATERIAL_REQUEST_TIMEOUT_MS },
  )
  return response.data.data
}

export function getGeneralApprovalTemplates(signal: AbortSignal, refresh = false) {
  return readGeneralApprovalBrowse({ refresh }, signal)
}

export function listGeneralApprovals(
  filters: { from?: string; to?: string; query?: string; cursor?: string; processCode: string; refresh?: boolean },
  signal: AbortSignal,
) {
  return readGeneralApprovalBrowse(filters, signal)
}

async function readGeneralApprovalBrowse(
  filters: { from?: string; to?: string; query?: string; cursor?: string; processCode?: string; refresh?: boolean },
  signal: AbortSignal,
) {
  const response = await http.get<ApiEnvelope<GeneralApprovalSearchResult>>(
    '/oa/general-approvals',
    { params: { from: filters.from, to: filters.to, q: filters.query, cursor: filters.cursor, processCode: filters.processCode,
      ...(filters.refresh ? { refresh: true } : {}),
    }, timeout: GENERAL_APPROVAL_QUERY_TIMEOUT_MS, signal },
  )
  return response.data.data
}

export async function getSavedGeneralApprovals(draftId: string, instanceIds: string[], signal: AbortSignal) {
  const params = new URLSearchParams(instanceIds.map(id => ['instanceId', id]))
  const { data } = await http.get<ApiEnvelope<GeneralApproval[]> & SavedGeneralApprovalDiagnostics>(
    `${draftUrl(draftId)}/general-approvals`, { params, timeout: APPROVAL_REQUEST_TIMEOUT_MS, signal },
  )
  return { items: data.data, failures: data.failures ?? [], requestId: data.requestId }
}

export async function replaceGeneralApprovals(draftId: string, expectedRevision: number, instanceIds: string[], signal?: AbortSignal) {
  const response = await http.put<ApiEnvelope<ReimbursementDraft>>(
    `${draftUrl(draftId)}/general-approvals`, { expectedRevision, instanceIds }, { timeout: OA_CONFIRMATION_REQUEST_TIMEOUT_MS, signal },
  )
  return response.data.data
}

export async function getReimbursementDraft(
  draftId: string,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementDraft> {
  const response = await http.get<ApiEnvelope<ReimbursementDraft>>(
    draftUrl(draftId),
    { signal: options.signal, headers: reimbursementContextHeaders(options.reimbursementContext), ...personalHistoryRequest(options.history) },
  )
  return response.data.data
}

export async function updateReimbursementDraft(
  draftId: string,
  expectedRevision: number,
  input: ReimbursementDraftInput,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementDraft> {
  const response = await http.put<ApiEnvelope<ReimbursementDraft>>(
    draftUrl(draftId),
    { expectedRevision, input },
    { signal: options.signal },
  )
  return response.data.data
}

export async function deleteReimbursementDraft(
  draftId: string,
  expectedRevision: number,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementDraftDeletion> {
  const response = await http.delete<ApiEnvelope<ReimbursementDraftDeletion>>(
    draftUrl(draftId),
    {
      params: { expectedRevision },
      signal: options.signal,
    },
  )
  return response.data.data
}

export async function replaceReimbursementRelatedApprovals(
  draftId: string,
  expectedRevision: number,
  selections: ReimbursementRelatedApprovalSelection[],
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementDraft> {
  const response = await http.put<ApiEnvelope<ReimbursementDraft>>(
    `${draftUrl(draftId)}/related-approvals`,
    { expectedRevision, selections },
    { signal: options.signal, timeout: APPROVAL_REQUEST_TIMEOUT_MS },
  )
  return response.data.data
}

export async function markReimbursementDraftReviewReady(
  draftId: string,
  expectedRevision: number,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementDraft> {
  const response = await http.post<ApiEnvelope<ReimbursementDraft>>(
    `${draftUrl(draftId)}/review`,
    { expectedRevision },
    { signal: options.signal, timeout: OA_CONFIRMATION_REQUEST_TIMEOUT_MS },
  )
  return response.data.data
}

export async function listReimbursementDraftFiles(
  draftId: string,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementDraftFileList> {
  const response = await http.get<ApiEnvelope<ReimbursementDraftFileList>>(
    `${draftUrl(draftId)}/files`,
    { signal: options.signal, headers: reimbursementContextHeaders(options.reimbursementContext), ...personalHistoryRequest(options.history) },
  )
  return response.data.data
}

export async function uploadReimbursementDraftFile(
  draftId: string,
  expectedRevision: number,
  file: File,
  options: UploadReimbursementDraftFileOptions = {},
): Promise<ReimbursementDraftFileMutation> {
  const form = new FormData()
  form.append('files[]', file, file.name)
  const response = await http.post<ApiEnvelope<ReimbursementDraftFileMutation>>(
    `${draftUrl(draftId)}/files`,
    form,
    {
      params: {
        expectedRevision,
        role: options.role ?? 'EXPENSE_SOURCE',
        attachmentKind: options.attachmentKind ?? 'other',
        ...(options.autoClassify ? { autoClassify: true } : {}),
        ...(options.manualItineraryAssociation ? { manualItineraryAssociation: true } : {}),
        ...(options.uploadOperationId ? { uploadOperationId: options.uploadOperationId } : {}),
      },
      signal: options.signal,
      timeout: MATERIAL_REQUEST_TIMEOUT_MS,
    },
  )
  return response.data.data
}

export async function updateReimbursementDraftFile(
  draftId: string,
  fileId: string,
  input: ReimbursementDraftFileUpdate,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementDraftFileMutation> {
  const response = await http.patch<ApiEnvelope<ReimbursementDraftFileMutation>>(
    fileUrl(draftId, fileId),
    input,
    { signal: options.signal },
  )
  return response.data.data
}

export async function clearReimbursementDraftFiles(
  draftId: string,
  expectedRevision: number,
  options: ReimbursementRequestOptions = {},
): Promise<{ draftId: string; revision: number; deletedFileIds: string[] }> {
  const response = await http.post<ApiEnvelope<{ draftId: string; revision: number; deletedFileIds: string[] }>>(
    `/reimbursements/drafts/${encodeURIComponent(draftId)}/files/clear`,
    { expectedRevision },
    { signal: options.signal },
  )
  return response.data.data
}

export async function deleteReimbursementDraftFile(
  draftId: string,
  fileId: string,
  expectedRevision: number,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementDraftFileDeletion> {
  const response = await http.delete<ApiEnvelope<ReimbursementDraftFileDeletion>>(
    fileUrl(draftId, fileId),
    {
      params: { expectedRevision },
      signal: options.signal,
    },
  )
  return response.data.data
}

export async function recognizeReimbursementDraftFile(
  draftId: string,
  fileId: string,
  input: ReimbursementDraftOcrInput,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementDraftFileMutation> {
  const response = await http.post<ApiEnvelope<ReimbursementDraftFileMutation>>(
    `${fileUrl(draftId, fileId)}/ocr`,
    input,
    { signal: options.signal, timeout: MATERIAL_REQUEST_TIMEOUT_MS },
  )
  return response.data.data
}

export async function getReimbursementDraftExcelPreview(
  draftId: string,
  expectedRevision: number,
  options: ReimbursementRequestOptions & { hasGeneralApprovals?: boolean } = {},
): Promise<ReimbursementExcelPreview> {
  const response = await http.post<Blob>(
    `${draftUrl(draftId)}/excel-preview`,
    { expectedRevision },
    {
      responseType: 'blob',
      signal: options.signal,
      timeout: options.hasGeneralApprovals ? GENERAL_EXCEL_TIMEOUT_MS : EXCEL_PREVIEW_REQUEST_TIMEOUT_MS,
      ...personalHistoryRequest(options.history),
    },
  ).catch(normalizeBlobApiError)
  return {
    blob: response.data,
    filename: filenameFromContentDisposition(
      response.headers['content-disposition'],
      DRAFT_EXCEL_PREVIEW_FILENAME,
    ),
  }
}

export async function getReimbursementAttachmentPreview(
  draftId: string,
  expectedRevision: number,
  kind: 'excel' | 'bundle',
  signal: AbortSignal,
  hasGeneralApprovals = false,
): Promise<Blob> {
  const response = await http.post<Blob>(
    `${draftUrl(draftId)}/attachment-preview/${kind}`,
    { expectedRevision },
    {
      responseType: 'blob', signal,
      timeout: kind === 'excel' && hasGeneralApprovals ? GENERAL_EXCEL_TIMEOUT_MS : EXCEL_PREVIEW_REQUEST_TIMEOUT_MS,
    },
  ).catch(normalizeBlobApiError)
  if (response.data.type !== 'application/pdf') throw new Error('预览响应无效，请重试')
  return response.data
}

export async function requestReimbursementDraftExcelPreviewTicket(
  draftId: string,
  expectedRevision: number,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementExcelPreviewTicket> {
  const response = await http.post<ApiEnvelope<ReimbursementExcelPreviewTicket>>(
    `${draftUrl(draftId)}/excel-preview-ticket`,
    { expectedRevision },
    { signal: options.signal, timeout: EXCEL_PREVIEW_REQUEST_TIMEOUT_MS, ...personalHistoryRequest(options.history) },
  )
  return response.data.data
}

export async function getNativeExcelPreviewFailure(
  draftId: string, downloadToken: string, signal: AbortSignal,
): Promise<ReportedApiError | null> {
  const response = await http.get<ApiEnvelope<{
    code: string; message: string; requestId: string
  } | null>>(`${draftUrl(draftId)}/excel-preview/native-failure`, {
    headers: { 'X-Reimbursement-Download-Token': downloadToken }, signal, timeout: 2500,
  })
  const failure = response.data.data
  return failure ? new ReportedApiError(failure.code, failure.message, failure.requestId) : null
}

export async function getReimbursementFileContent(
  draftId: string,
  fileId: string,
  options: ReimbursementRequestOptions = {},
): Promise<Blob> {
  const response = await http.get<Blob>(`${fileUrl(draftId, fileId)}/content`, {
    responseType: 'blob',
    signal: options.signal,
    timeout: MATERIAL_READ_TIMEOUT_MS,
  }).catch(normalizeBlobApiError)
  return response.data
}

export async function getReimbursementPdfPreviewPage(
  draftId: string,
  fileId: string,
  pageNumber: number,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementPdfPreviewPage> {
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > MAX_RECEIPT_PREVIEW_PAGES) {
    throw new Error('PDF 预览页码无效')
  }
  const response = await http.get<Blob>(
    `${fileUrl(draftId, fileId)}/preview/pages/${pageNumber}`,
    {
      responseType: 'blob',
      signal: options.signal,
      timeout: MATERIAL_READ_TIMEOUT_MS,
    },
  ).catch(normalizeBlobApiError)
  const pageCount = Number(response.headers['x-pdf-page-count'])
  const returnedPage = Number(response.headers['x-pdf-page-number'])
  if (
    response.data.type !== 'image/png'
    || !Number.isInteger(pageCount)
    || pageCount < pageNumber
    || pageCount > MAX_RECEIPT_PREVIEW_PAGES
    || returnedPage !== pageNumber
  ) {
    throw new Error('PDF 预览响应无效，请重试')
  }
  return { blob: response.data, pageNumber, pageCount }
}

export async function getReimbursementPdfPreviewLayout(
  draftId: string,
  fileId: string,
  signal: AbortSignal,
): Promise<{ width: number; height: number }[]> {
  const response = await http.get<ApiEnvelope<{ width: number; height: number }[]>>(
    `${fileUrl(draftId, fileId)}/preview/layout`, { signal, timeout: MATERIAL_READ_TIMEOUT_MS },
  )
  const pages = response.data.data
  if (!Array.isArray(pages) || !pages.length || pages.length > MAX_RECEIPT_PREVIEW_PAGES || pages.some(page =>
    !page || !Number.isFinite(page.width) || !Number.isFinite(page.height) || page.width <= 0 || page.height <= 0,
  )) throw new Error('PDF 页面信息暂时无法读取')
  return pages
}

export async function submitOaReimbursement(
  draftId: string,
  expectedRevision: number,
  idempotencyKey: string,
  options: ReimbursementRequestOptions & { expectedTotalAmount?: string } = {},
): Promise<ReimbursementSubmission> {
  const body: SubmitReimbursementInput = { expectedRevision,
    ...(options.expectedTotalAmount === undefined ? {} : { expectedTotalAmount: options.expectedTotalAmount }) }
  const response = await http.post<ApiEnvelope<ReimbursementSubmission>>(
    `/oa/reimbursements/${encodeURIComponent(draftId)}/submit`,
    body,
    {
      headers: { 'Idempotency-Key': idempotencyKey },
      signal: options.signal,
      timeout: OA_CONFIRMATION_REQUEST_TIMEOUT_MS,
    },
  )
  return response.data.data
}

export async function getOaReimbursementSubmission(
  submissionId: string,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementSubmission> {
  const response = await http.get<ApiEnvelope<ReimbursementSubmission>>(
    `/oa/reimbursements/submissions/${encodeURIComponent(submissionId)}`,
    { signal: options.signal },
  )
  return response.data.data
}

export async function recheckOaReimbursementSubmission(
  submissionId: string,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementSubmission> {
  const response = await http.post<ApiEnvelope<ReimbursementSubmission>>(
    `/oa/reimbursements/submissions/${encodeURIComponent(submissionId)}/recheck`,
    {}, { signal: options.signal },
  )
  return response.data.data
}

export async function getOaReimbursementSubmissionForDraft(
  draftId: string,
  options: ReimbursementRequestOptions = {},
): Promise<ReimbursementSubmission> {
  const response = await http.get<ApiEnvelope<ReimbursementSubmission>>(
    `/oa/reimbursements/drafts/${encodeURIComponent(draftId)}/submission`,
    { signal: options.signal, ...personalHistoryRequest(options.history) },
  )
  return response.data.data
}


export interface WorkspaceContextResult {
  selectedDepartment: Department
  reimbursementContext?: string
}

export async function openReimbursementWorkspace(
  draftId: string,
  selection: { id: string; revision: number }[] | { workspaceVersion: string; expectedRevision: number },
  options: ReimbursementRequestOptions = {},
): Promise<WorkspaceContextResult> {
  const response = await http.post<ApiEnvelope<WorkspaceContextResult>>('/reimbursements/workspace/open',
    { draftId, ...(Array.isArray(selection) ? { candidates: selection } : selection), kind: options.kind ?? 'travel' },
    { signal: options.signal, headers: reimbursementContextHeaders(options.reimbursementContext) })
  return response.data.data
}

export async function correctReimbursementDepartment(
  draftId: string, expectedRevision: number,
  departmentId?: string, selection?: ReimbursementRelatedApprovalSelection,
): Promise<WorkspaceContextResult & { draft: ReimbursementDraft }> {
  const response = await http.put<ApiEnvelope<WorkspaceContextResult & { draft: ReimbursementDraft }>>(
    `${draftUrl(draftId)}/department`, { expectedRevision, departmentId, selection }, { timeout: APPROVAL_REQUEST_TIMEOUT_MS })
  return response.data.data
}
