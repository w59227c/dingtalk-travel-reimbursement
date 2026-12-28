/* eslint-disable vue/one-component-per-file */
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, vi } from 'vitest'
import { defineComponent, nextTick } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import {
  authSessionFixture,
  draftFileListFixture,
  receiptExpenseInputFixture,
  reimbursementDraftFixture as makeDraft,
  reimbursementFileFixture,
  reimbursementSubmissionFixture as submissionResult,
} from '@/tests/fixtures/reimbursements'
import { getPublicConfig, selectDepartmentFromTravelApproval } from '@/api/auth'
import { calculateTotals } from '@/api/expenses'
import { fetchReadiness } from '@/api/health'
import {
  correctReimbursementDepartment,
  openReimbursementWorkspace,
  createReimbursementDraft,
  getOaReimbursementOptions,
  getReimbursementDraft,
  getGeneralApprovalTemplates,
  listGeneralApprovals,
  getSavedGeneralApprovals,
  listOaTravelApprovals,
  listReimbursementDraftFiles,
  listReimbursementSubmissionHistory,
  listWorkspaceReimbursements,
  markReimbursementDraftReviewReady,
  replaceReimbursementRelatedApprovals,
  submitOaReimbursement,
  updateReimbursementDraft,
} from '@/api/reimbursements'
import { useAuthStore } from '@/stores/auth'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import type {
  ReimbursementDraftFile,
  ReimbursementRelatedApproval,
  ReimbursementRelatedApprovalSelection,
} from '@/types/reimbursements'
import ReimburseView from './ReimburseView.vue'

// View specs import this module first so these mocks apply to their API imports.
vi.mock('@/api/health', () => ({ fetchReadiness: vi.fn() }))

vi.mock('@/api/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/api/auth')>(),
  getMe: vi.fn(),
  getPublicConfig: vi.fn(),
  listReimbursementEmployees: vi.fn(),
  prepareReimbursementContext: vi.fn(),
  selectDepartmentForGeneralReimbursement: vi.fn(),
  selectDepartmentFromTravelApproval: vi.fn(),
}))

vi.mock('@/api/expenses', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/expenses')>()
  return { ...actual, calculateTotals: vi.fn(), getExpenseCategories: vi.fn() }
})

vi.mock('@/api/reimbursements', () => ({
  correctReimbursementDepartment: vi.fn(),
  openReimbursementWorkspace: vi.fn(),
  createReimbursementDraft: vi.fn(),
  deleteReimbursementDraft: vi.fn(),
  deleteReimbursementDraftFile: vi.fn(),
  clearReimbursementDraftFiles: vi.fn(),
  getOaReimbursementOptions: vi.fn(),
  getOaReimbursementSubmission: vi.fn(),
  getOaReimbursementSubmissionForDraft: vi.fn(),
  recheckOaReimbursementSubmission: vi.fn(),
  getReimbursementDraft: vi.fn(),
  getReimbursementAttachmentPreview: vi.fn(),
  getReimbursementDraftExcelPreview: vi.fn(),
  getGeneralApprovalTemplates: vi.fn(),
  listGeneralApprovals: vi.fn(),
  getSavedGeneralApprovals: vi.fn(),
  listOaTravelApprovals: vi.fn(),
  listReimbursementDraftFiles: vi.fn(),
  listReimbursementSubmissionHistory: vi.fn(),
  listWorkspaceReimbursements: vi.fn(),
  recoverReimbursementDraft: vi.fn(),
  markReimbursementDraftReviewReady: vi.fn(),
  recognizeReimbursementDraftFile: vi.fn(),
  replaceGeneralApprovals: vi.fn(),
  replaceReimbursementRelatedApprovals: vi.fn(),
  submitOaReimbursement: vi.fn(),
  updateReimbursementDraft: vi.fn(),
  updateReimbursementDraftFile: vi.fn(),
  uploadReimbursementDraftFile: vi.fn(),
}))

export const options = {
  templateConfigVersion: 12,
  reimbursementProcessCode: 'PROC-REIMBURSEMENT',
  companyOptions: [{ value: '北京', label: '北京分公司', key: 'beijing' }],
  budgetCodeOptions: [{ value: 'DEMO-001', label: 'DEMO-001 · 示例项目', key: null }],
  travelProfiles: [{
    profileKey: 'business',
    displayName: '境内出差',
    processCode: 'PROC-TRAVEL',
    schemaFingerprint: 'b'.repeat(64),
    travelTypeOption: { value: 'business', label: '境内出差', key: null },
  }],
}

export const baseInput = receiptExpenseInputFixture()

export const linkedApproval: ReimbursementRelatedApproval = {
  processInstanceId: 'travel-instance-1',
  profileKey: 'business',
  sourceProcessCode: 'PROC-TRAVEL',
  title: '合肥出差申请',
  businessId: 'TRAVEL-20260901',
  startDate: '2026-08-31',
  endDate: '2026-09-02',
  queryWindow: {
    startTimeMs: Date.parse('2026-08-01T00:00:00+08:00'),
    endTimeMs: Date.parse('2026-09-04T23:59:59.999+08:00'),
  },
  verifiedAt: '2026-09-04T01:00:00Z',
}

export const selection: ReimbursementRelatedApprovalSelection = {
  processInstanceId: 'travel-instance-1',
  profileKey: 'business',
  queryWindow: { from: '2026-08-01', to: '2026-09-04' },
}

export const activeFile = reimbursementFileFixture({
  name: '打车发票.pdf', mediaType: 'application/pdf', sizeBytes: 128, ocrStatus: 'COMPLETE',
})

export const ExpenseItemsCardStub = defineComponent({
  name: 'ExpenseItemsCard',
  props: {
    mobile: { type: Boolean, default: false },
    readonly: { type: Boolean, default: false },
    refreshingMaterialStatus: { type: Boolean, default: false },
    refreshingDraft: { type: Boolean, default: false },
    draftRefreshError: { type: String, default: '' },
  },
  emits: ['refresh-draft', 'refresh-material-status'],
  template: `<section
    data-testid="expense-items"
    :data-mobile="String(mobile)"
    :data-readonly="String(readonly)"
  >费用明细</section>`,
})

export const TripSubsidyCardStub = defineComponent({
  name: 'TripSubsidyCard',
  props: {
    mobile: { type: Boolean, default: false },
    readonly: { type: Boolean, default: false },
    approvalTripType: { type: String, default: null },
  },
  template: '<section :data-mobile="String(mobile)" :data-readonly="String(readonly)">出差补助</section>',
})

export const ExpenseSummaryCardStub = defineComponent({
  name: 'ExpenseSummaryCard',
  props: {
    previewDisabledReason: { type: String, default: '' },
    beforePreview: { type: Function, default: undefined },
  },
  template: '<section data-testid="expense-summary">费用合计<slot name="submission" /></section>',
})

export const TravelApprovalSelectorStub = defineComponent({
  name: 'TravelApprovalSelector',
  props: {
    mobile: { type: Boolean, default: false },
    modelValue: { type: Array, required: true },
    linkedApprovals: { type: Array, default: () => [] },
    readonly: { type: Boolean, default: false },
    busy: { type: Boolean, default: false },
    delegated: { type: Boolean, default: false },
    requiredStartDate: { type: String, default: '' },
    requiredEndDate: { type: String, default: '' },
    single: { type: Boolean, default: false },
  },
  emits: ['update:modelValue'],
  methods: { search() {} },
  template: '<section data-testid="travel-selector">关联出差审批</section>',
})

function installServerMocks(): void {
  vi.mocked(getPublicConfig).mockResolvedValue({
    corpId: 'corp', clientId: 'client', authMockEnabled: true, oaSubmissionEnabled: true,
    uploadLimits: { maxFiles: 10, maxFileBytes: 1_000_000, maxSessionBytes: 10_000_000 },
    expenseLimits: { maxItems: 100 },
  })
  vi.mocked(fetchReadiness).mockResolvedValue({
    status: 'ready',
    checks: { database: 'ok', excelTemplate: 'ok', tempStorage: 'ok', ocr: 'disabled' },
  })
  vi.mocked(selectDepartmentFromTravelApproval).mockResolvedValue({
    selectedDepartment: { id: '100', name: '测试部门' },
    selectionRequired: false,
    departments: [{ id: '100', name: '测试部门' }],
  })
  vi.mocked(calculateTotals).mockResolvedValue(server.draft.totals)
  vi.mocked(getOaReimbursementOptions).mockResolvedValue(options)
  vi.mocked(getGeneralApprovalTemplates).mockReset().mockResolvedValue({
    items: [], complete: true, templates: [{ processCode: 'synthetic-type', name: '合成审批类型' }],
  })
  vi.mocked(listGeneralApprovals).mockReset().mockResolvedValue({ items: [], complete: true })
  vi.mocked(getSavedGeneralApprovals).mockResolvedValue({ items: [], failures: [], requestId: undefined })
  vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([])
  vi.mocked(listWorkspaceReimbursements).mockImplementation(async (request) => {
    const items = useAuthStore().session?.selectedDepartment
      && (server.draft.kind ?? 'travel') === (request?.kind ?? 'travel') ? [server.draft] : []
    return { items, total: items.length }
  })
  vi.mocked(openReimbursementWorkspace).mockImplementation(async () => ({ selectedDepartment: server.draft.department }))
  vi.mocked(correctReimbursementDepartment).mockImplementation(async (_id, revision, departmentId, approval) => {
    const auth = useAuthStore()
    const department = auth.session!.departments.find(d => d.id === departmentId) ?? auth.session!.selectedDepartment!
    server.draft = { ...server.draft, revision: revision + 1, department,
      ...(approval ? { relatedApprovals: [{ ...linkedApproval, processInstanceId: approval.processInstanceId }] } : {}) }
    return { draft: server.draft, selectedDepartment: department }
  })
  vi.mocked(getReimbursementDraft).mockImplementation(async () => server.draft)
  vi.mocked(listReimbursementDraftFiles).mockImplementation(async () => draftFileListFixture(server.draft, server.files))
  vi.mocked(listOaTravelApprovals).mockResolvedValue({
    templateConfigVersion: 12,
    queryWindow: selection.queryWindow,
    items: [],
  })
  vi.mocked(updateReimbursementDraft).mockImplementation(
    async (_draftId, expectedRevision, input) => {
      server.draft = {
        ...server.draft,
        status: 'DRAFT',
        revision: expectedRevision + 1,
        input: structuredClone(input),
        updatedAt: '2026-09-04T00:01:00Z',
      }
      return server.draft
    },
  )
  vi.mocked(replaceReimbursementRelatedApprovals).mockImplementation(
    async (_draftId, expectedRevision, selections) => {
      const hasSelection = selections.length > 0
      const cleared = !hasSelection && server.draft.relatedApprovals.length > 0
      const input = { ...server.draft.input, companyValue: hasSelection ? '北京' : '',
        budgetCodeValue: hasSelection ? 'DEMO-001' : '', accountingSourceVerified: hasSelection }
      if (cleared) {
        const legacy = input.trip ?? input.trips?.[0]
        if (input.editingState) {
          input.editingState = { ...input.editingState, includeSubsidy: false }
        } else if (legacy) {
          input.editingState = { includeSubsidy: false, trip: legacy, trips: input.trips ?? [] }
        }
        input.trip = null
        delete input.trips
      }
      const totals = server.draft.totals
      server.draft = {
        ...server.draft,
        status: 'DRAFT',
        revision: expectedRevision + 1,
        relatedApprovalCount: selections.length,
        input,
        totals: cleared ? { ...totals, subsidy: null, subsidies: [], subsidyTotal: '0.00', totalAmount: totals.expenseTotal } : totals,
        relatedApprovals: hasSelection ? [linkedApproval] : [],
        relatedApprovalSummary: hasSelection
          ? { count: 1, startDate: linkedApproval.startDate, endDate: linkedApproval.endDate }
          : null,
      }
      return server.draft
    },
  )
  vi.mocked(markReimbursementDraftReviewReady).mockImplementation(
    async (_draftId, expectedRevision) => {
      server.draft = {
        ...server.draft,
        status: 'REVIEW_READY',
        revision: expectedRevision + 1,
      }
      return server.draft
    },
  )
  vi.mocked(createReimbursementDraft).mockImplementation(async (input) => {
    server.draft = makeDraft({ id: 'draft-created', input, revision: 1, department: server.draft.department })
    server.files = []
    return server.draft
  })
  vi.mocked(submitOaReimbursement).mockResolvedValue(submissionResult())
}

export const coworker = { userId: 'synthetic-coworker', name: '合成同事' }

export const coworkerDepartment = { id: '200', name: '合成同事部门' }

export async function selectCoworker(wrapper: VueWrapper): Promise<void> {
  await wrapper.get('[data-testid="select-reimbursement-employee"]').trigger('click')
  await wrapper.get('input[aria-label="员工姓名或 userId"]').setValue(coworker.name)
  await wrapper.get('.employee-search').trigger('submit')
  await flushPromises()
  await wrapper.get('.employee-match').trigger('click')
  await flushPromises()
}

export async function mountView(setup?: (auth: ReturnType<typeof useAuthStore>) => void, realMaterials = false, mobile = false, realSummary = false, realApprovals = false, realSubsidy = false): Promise<{
  wrapper: VueWrapper
  expense: ReturnType<typeof useExpenseStore>
  drafts: ReturnType<typeof useReimbursementDraftStore>
  router: Router
}> {
  const pinia = createPinia()
  setActivePinia(pinia)
  const auth = useAuthStore()
  auth.status = 'authenticated'
  auth.session = authSessionFixture({ isAdmin: true })
  useReimbursementSubmissionStore().oaSubmissionEnabled = true
  setup?.(auth)
  const expense = useExpenseStore()
  expense.categories = [
    { id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true },
  ]
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: ReimburseView },
      { path: '/m', component: ReimburseView, props: { mobile: true } },
      { path: '/admin/settings', component: defineComponent({ template: '<div>设置</div>' }) },
      { path: '/m/settings', component: defineComponent({ template: '<div>设置</div>' }) },
    ],
  })
  await router.push(mobile ? '/m' : '/')
  await router.isReady()
  const wrapper = mount(RouterView, {
    attachTo: '#test-app',
    global: {
      plugins: [pinia, ElementPlus, router],
      stubs: {
        ExpenseItemsCard: realMaterials ? false : ExpenseItemsCardStub,
        ExpenseSummaryCard: realSummary ? false : ExpenseSummaryCardStub,
        RouterLink: {
          props: ['to'],
          template: '<a :data-to="to"><slot /></a>',
        },
        TravelApprovalSelector: realApprovals ? false : TravelApprovalSelectorStub,
        TripSubsidyCard: realSubsidy ? false : TripSubsidyCardStub,
      },
    },
  })
  await flushPromises()
  const drafts = useReimbursementDraftStore()
  if (drafts.reimbursementKind === 'general' || drafts.currentDraft?.status === 'LOCKED') {
    await vi.dynamicImportSettled()
  }
  return { wrapper, expense, drafts, router }
}

let restoreObservedScroll: (() => void) | undefined

export function observeScrollIntoView() {
  const previous = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  const scroll = vi.fn()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll })
  restoreObservedScroll = () => {
    if (previous) Object.defineProperty(Element.prototype, 'scrollIntoView', previous)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  }
  return scroll
}

export function visibleButton(wrapper: VueWrapper, label: string) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text().trim() === label)
  if (!button) throw new Error(`Missing button: ${label}`)
  return button
}

export async function selectPaymentProofs(wrapper: VueWrapper, ids: string[]): Promise<void> {
  await visibleButton(wrapper, '关联付款凭证').trigger('click')
  await flushPromises()
  const picker = wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '关联付款凭证')!
  picker.findComponent({ name: 'ElCheckboxGroup' }).vm.$emit('update:modelValue', ids)
  await nextTick()
  await wrapper.get('.material-association-footer .el-button--primary').trigger('click')
  await flushPromises()
}

export async function openHistoryDialog(wrapper: VueWrapper): Promise<void> {
  await visibleButton(wrapper, '报销记录').trigger('click')
  await vi.dynamicImportSettled()
}

export async function openReviewStep(wrapper: VueWrapper, mobile: boolean): Promise<void> {
  if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-1)!.trigger('click')
}

export async function saveCurrent(wrapper: VueWrapper): Promise<void> {
  await wrapper.findComponent(ExpenseSummaryCardStub).props('beforePreview')!()
  await flushPromises()
}

export let server: { draft: ReturnType<typeof makeDraft>; files: ReimbursementDraftFile[] }
export let sessions: {
  personal: ReturnType<typeof authSessionFixture>
  delegated: ReturnType<typeof authSessionFixture>
}

export function setupReimburseViewTest(): void {
  beforeEach(() => {
    document.body.innerHTML = '<div id="test-app"></div>'
    window.sessionStorage.clear()
    window.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    window.requestAnimationFrame = (callback: FrameRequestCallback) => { callback(0); return 0 }
    window.cancelAnimationFrame = () => undefined
    vi.resetAllMocks()
    const personal = authSessionFixture({ canDelegateReimbursements: true })
    const delegated = authSessionFixture({
      ...personal, operator: personal.user, user: coworker,
      departments: [coworkerDepartment], selectedDepartment: coworkerDepartment,
      reimbursementContext: 'synthetic-signed-delegation',
    })
    sessions = { personal, delegated }
    server = { draft: makeDraft(), files: [reimbursementFileFixture(activeFile)] }
    installServerMocks()
  })

  afterEach(() => {
    restoreObservedScroll?.(); restoreObservedScroll = undefined
    document.body.innerHTML = ''
    window.sessionStorage.clear()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })
}
