/* eslint-disable vue/one-component-per-file */
import { shortNotice } from '@/utils/shortNotice'
import ElementPlus, { ElMessageBox } from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, nextTick } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

import {
  authSessionFixture, draftFileListFixture, noSubsidyReceiptInputFixture as canonicalNoSubsidyInput,
  receiptExpenseInputFixture, reimbursementDraftFixture as makeDraft, reimbursementFileFixture,
  reimbursementSubmissionFixture as submissionResult, savedExpenseReadbackFixture,
} from '@/tests/fixtures/reimbursements'
import { getMe, getPublicConfig, listReimbursementEmployees, prepareReimbursementContext, selectDepartmentForGeneralReimbursement, selectDepartmentFromTravelApproval } from '@/api/auth'
import { calculateTotals, getExpenseCategories } from '@/api/expenses'
import { fetchReadiness } from '@/api/health'
import {
  correctReimbursementDepartment,
  openReimbursementWorkspace,
  createReimbursementDraft,
  deleteReimbursementDraft,
  deleteReimbursementDraftFile,
  clearReimbursementDraftFiles,
  getOaReimbursementOptions,
  getOaReimbursementSubmission,
  getOaReimbursementSubmissionForDraft,
  recheckOaReimbursementSubmission,
  getReimbursementDraft,
  getGeneralApprovalTemplates,
  listGeneralApprovals,
  getSavedGeneralApprovals,
  listOaTravelApprovals,
  listReimbursementDraftFiles,
  listReimbursementSubmissionHistory,
  listWorkspaceReimbursements,
  recoverReimbursementDraft,
  markReimbursementDraftReviewReady,
  replaceGeneralApprovals,
  replaceReimbursementRelatedApprovals,
  submitOaReimbursement,
  updateReimbursementDraft,
  uploadReimbursementDraftFile,
} from '@/api/reimbursements'
import { useAuthStore } from '@/stores/auth'
import { useExpenseStore } from '@/stores/expense'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import { useReimbursementSubmissionStore } from '@/stores/reimbursementSubmission'
import { groupOverlappingSubsidyTrips } from '@/utils/subsidyTripGroups'
import { updateSubsidyWindow } from '@/utils/subsidyWindow'
import type {
  OaTravelApprovalList,
  ReimbursementDraft,
  ReimbursementDraftFile,
  ReimbursementDraftInput,
  ReimbursementRelatedApproval,
  ReimbursementRelatedApprovalSelection,
  ReimbursementSubmission,
} from '@/types/reimbursements'
import ReimburseView from './ReimburseView.vue'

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

const options = {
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

const baseInput = receiptExpenseInputFixture()

const linkedApproval: ReimbursementRelatedApproval = {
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

const selection: ReimbursementRelatedApprovalSelection = {
  processInstanceId: 'travel-instance-1',
  profileKey: 'business',
  queryWindow: { from: '2026-08-01', to: '2026-09-04' },
}

const activeFile = reimbursementFileFixture({
  name: '打车发票.pdf', mediaType: 'application/pdf', sizeBytes: 128, ocrStatus: 'COMPLETE',
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

const ExpenseItemsCardStub = defineComponent({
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
const TripSubsidyCardStub = defineComponent({
  name: 'TripSubsidyCard',
  props: {
    mobile: { type: Boolean, default: false },
    readonly: { type: Boolean, default: false },
    approvalTripType: { type: String, default: null },
  },
  template: '<section :data-mobile="String(mobile)" :data-readonly="String(readonly)">出差补助</section>',
})
const ExpenseSummaryCardStub = defineComponent({
  name: 'ExpenseSummaryCard',
  props: {
    previewDisabledReason: { type: String, default: '' },
    beforePreview: { type: Function, default: undefined },
  },
  template: '<section data-testid="expense-summary">费用合计<slot name="submission" /></section>',
})
const TravelApprovalSelectorStub = defineComponent({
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

let serverDraft: ReimbursementDraft
let serverFiles: ReimbursementDraftFile[]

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
  vi.mocked(calculateTotals).mockResolvedValue(serverDraft.totals)
  vi.mocked(getOaReimbursementOptions).mockResolvedValue(options)
  vi.mocked(getGeneralApprovalTemplates).mockReset().mockResolvedValue({
    items: [], complete: true, templates: [{ processCode: 'synthetic-type', name: '合成审批类型' }],
  })
  vi.mocked(listGeneralApprovals).mockReset().mockResolvedValue({ items: [], complete: true })
  vi.mocked(getSavedGeneralApprovals).mockResolvedValue({ items: [], failures: [], requestId: undefined })
  vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([])
  vi.mocked(listWorkspaceReimbursements).mockImplementation(async (request) => {
    const items = useAuthStore().session?.selectedDepartment
      && (serverDraft.kind ?? 'travel') === (request?.kind ?? 'travel') ? [serverDraft] : []
    return { items, total: items.length }
  })
  vi.mocked(openReimbursementWorkspace).mockImplementation(async () => ({ selectedDepartment: serverDraft.department }))
  vi.mocked(correctReimbursementDepartment).mockImplementation(async (_id, revision, departmentId, approval) => {
    const auth = useAuthStore()
    const department = auth.session!.departments.find(d => d.id === departmentId) ?? auth.session!.selectedDepartment!
    serverDraft = { ...serverDraft, revision: revision + 1, department,
      ...(approval ? { relatedApprovals: [{ ...linkedApproval, processInstanceId: approval.processInstanceId }] } : {}) }
    return { draft: serverDraft, selectedDepartment: department }
  })
  vi.mocked(getReimbursementDraft).mockImplementation(async () => serverDraft)
  vi.mocked(listReimbursementDraftFiles).mockImplementation(async () => draftFileListFixture(serverDraft, serverFiles))
  vi.mocked(listOaTravelApprovals).mockResolvedValue({
    templateConfigVersion: 12,
    queryWindow: selection.queryWindow,
    items: [],
  })
  vi.mocked(updateReimbursementDraft).mockImplementation(
    async (_draftId, expectedRevision, input) => {
      serverDraft = {
        ...serverDraft,
        status: 'DRAFT',
        revision: expectedRevision + 1,
        input: structuredClone(input),
        updatedAt: '2026-09-04T00:01:00Z',
      }
      return serverDraft
    },
  )
  vi.mocked(replaceReimbursementRelatedApprovals).mockImplementation(
    async (_draftId, expectedRevision, selections) => {
      const hasSelection = selections.length > 0
      serverDraft = {
        ...serverDraft,
        status: 'DRAFT',
        revision: expectedRevision + 1,
        relatedApprovalCount: selections.length,
        input: { ...serverDraft.input, companyValue: hasSelection ? '北京' : '', budgetCodeValue: hasSelection ? 'DEMO-001' : '', accountingSourceVerified: hasSelection },
        relatedApprovals: hasSelection ? [linkedApproval] : [],
        relatedApprovalSummary: hasSelection
          ? { count: 1, startDate: linkedApproval.startDate, endDate: linkedApproval.endDate }
          : null,
      }
      return serverDraft
    },
  )
  vi.mocked(markReimbursementDraftReviewReady).mockImplementation(
    async (_draftId, expectedRevision) => {
      serverDraft = {
        ...serverDraft,
        status: 'REVIEW_READY',
        revision: expectedRevision + 1,
      }
      return serverDraft
    },
  )
  vi.mocked(createReimbursementDraft).mockImplementation(async (input) => {
    serverDraft = makeDraft({ id: 'draft-created', input, revision: 1, department: serverDraft.department })
    serverFiles = []
    return serverDraft
  })
  vi.mocked(submitOaReimbursement).mockResolvedValue(submissionResult())
}

const coworker = { userId: 'synthetic-coworker', name: '合成同事' }
const coworkerDepartment = { id: '200', name: '合成同事部门' }
let personalSession = authSessionFixture({ canDelegateReimbursements: true })
let delegatedSession = authSessionFixture({
  ...personalSession,
  operator: personalSession.user,
  user: coworker,
  departments: [coworkerDepartment],
  selectedDepartment: coworkerDepartment,
  reimbursementContext: 'synthetic-signed-delegation',
})

async function selectCoworker(wrapper: VueWrapper): Promise<void> {
  await wrapper.get('[data-testid="select-reimbursement-employee"]').trigger('click')
  await wrapper.get('input[aria-label="员工姓名或 userId"]').setValue(coworker.name)
  await wrapper.get('.employee-search').trigger('submit')
  await flushPromises()
  await wrapper.get('.employee-match').trigger('click')
  await flushPromises()
}

async function mountView(setup?: (auth: ReturnType<typeof useAuthStore>) => void, realMaterials = false, mobile = false, realSummary = false, realApprovals = false): Promise<{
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
        TripSubsidyCard: TripSubsidyCardStub,
      },
    },
  })
  await flushPromises()
  return { wrapper, expense, drafts: useReimbursementDraftStore(), router }
}

let restoreObservedScroll: (() => void) | undefined
function observeScrollIntoView() {
  const previous = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  const scroll = vi.fn()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll })
  restoreObservedScroll = () => {
    if (previous) Object.defineProperty(Element.prototype, 'scrollIntoView', previous)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  }
  return scroll
}

function visibleButton(wrapper: VueWrapper, label: string) {
  const button = wrapper.findAll('button').find((candidate) => candidate.text().trim() === label)
  if (!button) throw new Error(`Missing button: ${label}`)
  return button
}

async function selectPaymentProofs(wrapper: VueWrapper, ids: string[]): Promise<void> {
  await visibleButton(wrapper, '关联付款凭证').trigger('click')
  await flushPromises()
  const picker = wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '关联付款凭证')!
  picker.findComponent({ name: 'ElCheckboxGroup' }).vm.$emit('update:modelValue', ids)
  await nextTick()
  await wrapper.get('.material-association-footer .el-button--primary').trigger('click')
  await flushPromises()
}

async function openReviewStep(wrapper: VueWrapper, mobile: boolean): Promise<void> {
  if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-1)!.trigger('click')
}

describe('ReimburseView single-form OA flow', () => {
  it.each([false, true])('preserves local input when department correction has a concurrent revision, mobile=%s', async mobile => {
    const { wrapper, drafts, expense } = await mountView(auth => { auth.session!.departments.push({ id: '200', name: '另一部门' }) }, false, mobile)
    try {
      const conflict = Object.assign(new Error('报销状态已变化'), { isAxiosError: true,
        response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT', message: '报销状态已变化' } } } })
      vi.mocked(correctReimbursementDepartment).mockRejectedValueOnce(conflict)
      expense.items[0]!.description = '需要保留的本页输入'
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(correctReimbursementDepartment).toHaveBeenCalledOnce()
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(expense.items[0]?.description).toBe('需要保留的本页输入')
      expect(useAuthStore().session?.selectedDepartment?.id).toBe('100')
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('requires choosing which legacy cross-department draft to retain, mobile=%s', async mobile => {
    const second = makeDraft({ id: 'legacy-second', department: { id: '200', name: '第二部门' } })
    const items = [serverDraft, second, ...Array.from({ length: 99 }, (_, index) =>
      makeDraft({ id: `synthetic-legacy-${index}` }))]
    const workspaceVersion = 'b'.repeat(64)
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items, total: items.length, workspaceVersion })
    const { wrapper, drafts } = await mountView(auth => { auth.session!.departments.push(second.department) }, false, mobile)
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as never)
    try {
      expect(wrapper.get('[data-testid="legacy-drafts"]').text()).toContain('第二部门')
      expect(drafts.currentDraft).toBeNull()
      const choose = wrapper.get('[data-testid="legacy-drafts"]').findAll('button')[0]!
      await choose.trigger('click'); await flushPromises()
      expect(openReimbursementWorkspace).not.toHaveBeenCalled()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      vi.mocked(openReimbursementWorkspace).mockImplementationOnce(async () => {
        vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [serverDraft], total: 1 })
        return { selectedDepartment: serverDraft.department }
      })
      await choose.trigger('click'); await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(openReimbursementWorkspace).toHaveBeenCalledWith('draft-1', {
        workspaceVersion, expectedRevision: 1,
      }, {})
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(wrapper.find('[data-testid="legacy-drafts"]').exists()).toBe(false)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['none', 'matched', 'unresolved', 'unverified', 'single'].map(state => ({ mobile, state }))))(
    'shows travel department choice only after an unresolved approval, mobile=$mobile state=$state', async ({ mobile, state }) => {
      serverDraft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: state !== 'unverified' },
        relatedApprovals: state === 'none' ? [] : [{ ...linkedApproval,
          originatorDepartmentId: state === 'matched' ? '100' : 'former-department' }] })
      const { wrapper } = await mountView(auth => {
        if (state !== 'single') auth.session!.departments.push({ id: '200', name: '第二部门' })
      }, false, mobile)
      try {
        const change = wrapper.findAll('button').filter(button => button.text().trim() === '更换部门')
        expect(change).toHaveLength(state === 'unresolved' ? 1 : 0)
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => [false, true].map(lostResponse => ({ mobile, lostResponse }))))(
    'changes an unresolved travel department while preserving every saved approval, mobile=$mobile lost=$lostResponse', async ({ mobile, lostResponse }) => {
      const destination = { id: '200', name: '第二部门' }
      const approvals = [linkedApproval, { ...linkedApproval, processInstanceId: 'second-saved-approval' }]
        .map(approval => ({ ...approval, originatorDepartmentId: 'former-department' }))
      serverDraft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
        relatedApprovals: approvals, relatedApprovalCount: approvals.length })
      const { wrapper, drafts, expense } = await mountView(auth => { auth.session!.departments.push(destination) }, false, mobile)
      const originalFiles = JSON.parse(JSON.stringify(drafts.files))
      const choose = async () => {
        await visibleButton(wrapper, '更换部门').trigger('click')
        const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
        expect(gate.text()).toContain('所选出差审批无法对应当前有效部门')
        expect(gate.findComponent(TravelApprovalSelectorStub).exists()).toBe(false)
        gate.getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', destination.id)
        await nextTick()
      }
      try {
        await choose(); await visibleButton(wrapper, '取消').trigger('click')
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
        expect(drafts.currentDraft?.relatedApprovals).toEqual(approvals)
        expense.items[0]!.description = '更正部门时保留的费用说明'
        vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async (_id, revision) => {
          serverDraft = { ...serverDraft, revision: revision + 1, department: destination }
          if (lostResponse) throw new Error('合成响应丢失')
          return { draft: serverDraft, selectedDepartment: destination }
        })
        vi.mocked(getMe).mockImplementation(async () => ({ ...useAuthStore().session!, selectedDepartment: destination }))
        await choose(); await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
        expect(correctReimbursementDepartment).toHaveBeenCalledWith('draft-1', expect.any(Number), destination.id, undefined)
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(drafts.currentDraft?.department).toEqual(destination)
        expect(drafts.currentDraft?.relatedApprovals).toEqual(approvals)
        expect(drafts.files).toEqual(originalFiles)
        expect(expense.items[0]?.description).toBe('更正部门时保留的费用说明')
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(selectDepartmentFromTravelApproval).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true])('shows the load failure in the new travel department picker and can retry, mobile=%s', async (mobile) => {
    const department = serverDraft.department
    const departments = [department, { id: '200', name: '示例项目部' }]
    const { wrapper } = await mountView(auth => {
      auth.session!.departments = departments
      auth.session!.selectedDepartment = null
      auth.status = 'department_required'
    }, false, mobile)
    try {
      await visibleButton(wrapper, '新开一笔').trigger('click')
      vi.mocked(selectDepartmentFromTravelApproval).mockResolvedValue({ departments, selectedDepartment: department, selectionRequired: false })
      vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('报销内容暂时无法读取'))
      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(wrapper.get('[data-testid="reimbursement-department-gate"]').text()).toContain('报销内容暂时无法读取')
      expect(visibleButton(wrapper, '重新加载报销').isVisible()).toBe(true)
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
      await visibleButton(wrapper, '重新加载报销').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => (['directory', 'list', 'detail'] as const).map(reason => ({ mobile, reason }))))(
    'explains incomplete general approval queries and preserves successful results, mobile=$mobile reason=$reason',
    async ({ mobile, reason }) => {
      const approval = { processInstanceId: 'synthetic-approved', title: '合成已通过审批',
        businessId: 'SYNTHETIC-APPROVED', status: 'COMPLETED', result: 'agree', createdAt: '2026-11-10T01:00:00Z' }
      serverDraft = makeDraft({ kind: 'general', input: { ...baseInput, items: [] } })
      vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [approval], complete: false,
        incompleteReasons: [reason] })
        .mockResolvedValueOnce({ items: [approval], complete: true })
      const { wrapper } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
      try {
        const section = wrapper.get('[data-testid="general-approval-section"]')
        section.findComponent({ name: 'ElSwitch' }).vm.$emit('update:modelValue', true)
        await flushPromises()
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
      await flushPromises()
        expect(section.text()).toContain('审批查询未完成')
        expect(section.text()).toContain({ directory: '部分审批模板目录未能读取', list: '部分审批列表未能读取', detail: '部分审批详情未能读取' }[reason]!)
        expect(section.text()).toContain(approval.title)
        expect(section.text()).not.toContain('暂未查到')
        await visibleButton(wrapper, '重试查询').trigger('click')
        await flushPromises()
        expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: 'synthetic-type' }, expect.any(AbortSignal))
        expect(section.text()).not.toContain('审批查询未完成')
        expect(section.text()).toContain(approval.title)
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('shows and saves general approvals in every state, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ kind: 'general', input: { ...baseInput, items: [] } })
    const passed = { processInstanceId: 'synthetic-approved', title: '合成已通过审批',
      businessId: 'SYNTHETIC-APPROVED', status: 'COMPLETED', result: 'agree', createdAt: '2026-11-10T01:00:00Z' }
    const entries = [passed,
      { ...passed, processInstanceId: 'synthetic-terminated', title: '合成已终止审批', status: 'TERMINATED' },
      { ...passed, processInstanceId: 'synthetic-refused', title: '合成已拒绝审批', result: 'refuse' },
      { ...passed, processInstanceId: 'synthetic-running', title: '合成审批中记录', status: 'RUNNING' },
    ]
    vi.mocked(listGeneralApprovals).mockResolvedValue({ complete: true, items: entries })
    vi.mocked(replaceGeneralApprovals).mockImplementation(async (_id, revision, ids) => {
      serverDraft = { ...serverDraft, revision: revision + 1,
        input: { ...serverDraft.input, generalApprovalIds: ids,
          generalApprovalSummaries: entries.filter(entry => ids.includes(entry.processInstanceId)) } }
      return serverDraft
    })
    const { wrapper, drafts } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      const section = wrapper.get('[data-testid="general-approval-section"]')
      section.findComponent({ name: 'ElSwitch' }).vm.$emit('update:modelValue', true)
      await flushPromises()
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
      await flushPromises()
      expect(section.text()).toContain(passed.title)
      expect(section.text()).toContain('合成已终止审批')
      expect(section.text()).toContain('合成已拒绝审批')
      expect(section.text()).toContain('合成审批中记录')
      expect(section.findAll('.travel-approval-row')).toHaveLength(4)
      const terminated = section.findAll('.travel-approval-row')
        .find(row => row.text().includes('合成已终止审批'))!
      await terminated.get('input[type="checkbox"]').setValue(true)
      await flushPromises()
      expect(drafts.currentDraft?.input.generalApprovalIds).toEqual(['synthetic-terminated'])
      expect(drafts.currentDraft?.input.generalApprovalSummaries?.[0]?.status).toBe('TERMINATED')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps an old unapproved general association visible and removable, mobile=%s', async (mobile) => {
    const legacy = { processInstanceId: 'synthetic-legacy-terminated', title: '合成旧终止审批',
      businessId: 'SYNTHETIC-LEGACY', status: 'TERMINATED', result: 'agree', createdAt: '2026-11-10T01:00:00Z' }
    serverDraft = makeDraft({ kind: 'general', input: { ...baseInput, items: [],
      generalApprovalIds: [legacy.processInstanceId], generalApprovalSummaries: [legacy] } })
    vi.mocked(replaceGeneralApprovals).mockImplementation(async (_id, revision, ids) => {
      serverDraft = { ...serverDraft, revision: revision + 1,
        input: { ...serverDraft.input, generalApprovalIds: ids, generalApprovalSummaries: [] } }
      return serverDraft
    })
    const { wrapper, drafts } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      const section = wrapper.get('[data-testid="general-approval-section"]')
      section.findComponent({ name: 'ElSwitch' }).vm.$emit('update:modelValue', true)
      await flushPromises()
      expect(section.text()).toContain(legacy.title)
      expect(section.text()).not.toContain('该关联审批未通过，请取消关联后再办理')
      const checkbox = section.get<HTMLInputElement>('.travel-approval-list input[type="checkbox"]')
      expect(checkbox.element.checked).toBe(true)
      expect(checkbox.element.disabled).toBe(false)
      await checkbox.setValue(false)
      await flushPromises()
      expect(replaceGeneralApprovals).toHaveBeenLastCalledWith(serverDraft.id, 1, [], expect.any(AbortSignal))
      expect(drafts.currentDraft?.input.generalApprovalIds).toEqual([])
      expect(drafts.files).toEqual([activeFile])
      expect(section.text()).not.toContain(legacy.title)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('automatically reaches a later approval batch after an empty first batch, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ kind: 'general', input: { ...baseInput, items: [] } })
    const later = deferred<Awaited<ReturnType<typeof listGeneralApprovals>>>()
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [], complete: false, nextCursor: 'next-demo-page' })
      .mockReturnValueOnce(later.promise)
    const { wrapper } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      const section = wrapper.get('[data-testid="general-approval-section"]')
      section.findComponent({ name: 'ElSwitch' }).vm.$emit('update:modelValue', true)
      await flushPromises()
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
      await flushPromises()
      expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
      expect(section.text()).toContain('正在查询审批')
      expect(section.text()).not.toContain('当前查询范围内没有符合条件的审批')
      expect(section.text()).not.toContain('继续查找')
      later.resolve({ items: [{ processInstanceId: 'synthetic-later-result', title: '合成后续命中',
        businessId: 'SYNTHETIC-LATER', status: 'COMPLETED', result: 'agree', createdAt: '2026-11-10T02:00:00Z' }], complete: true })
      await flushPromises()
      expect(section.text()).toContain('合成后续命中')
      expect(section.text()).toContain('当前范围已查完')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('continues approval search and restores a saved approval outside the query, mobile=%s', async (mobile) => {
    const oldId = 'old-instance-with-internal-id'
    serverDraft = makeDraft({ kind: 'general', input: { ...baseInput, items: [], generalApprovalIds: [oldId] } })
    const old = { processInstanceId: oldId, title: '历史采购审批', businessId: 'PUR-OLD', status: 'COMPLETED', createdAt: '2026-01-10T02:00:00Z', result: 'agree' }
    vi.mocked(getSavedGeneralApprovals).mockResolvedValue({ items: [old], failures: [], requestId: undefined })
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [], complete: false, nextCursor: 'next-demo-page' })
      .mockRejectedValueOnce(new Error('审批目录暂不可用，已保留查询进度'))
      .mockResolvedValueOnce({ items: [{ ...old, processInstanceId: 'new-result', title: '后续查询结果' }], complete: true })
    const { wrapper } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      const section = wrapper.get('[data-testid="general-approval-section"]')
      section.findComponent({ name: 'ElSwitch' }).vm.$emit('update:modelValue', true)
      await flushPromises()
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
      await flushPromises()
      expect(section.text()).toContain('历史采购审批')
      expect(section.text()).toContain('PUR-OLD')
      expect(section.text()).not.toContain(oldId)
      expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
      expect(section.text()).toContain('审批目录暂不可用，已保留查询进度')
      expect(section.text()).toContain('历史采购审批')
      await visibleButton(wrapper, '重试查询').trigger('click')
      await flushPromises()
      expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: 'synthetic-type', cursor: 'next-demo-page' }, expect.any(AbortSignal))
      expect(section.text()).toContain('后续查询结果')
      expect(section.text()).toContain('已选 1 张')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps keywords local and restarts the approval search only after applying dates, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ kind: 'general', input: { ...baseInput, items: [] } })
    const oldPage = deferred<Awaited<ReturnType<typeof listGeneralApprovals>>>()
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({ items: [], complete: false, nextCursor: 'old-page' })
      .mockReturnValueOnce(oldPage.promise)
      .mockResolvedValueOnce({ items: [], complete: true })
    const { wrapper } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      const section = wrapper.get('[data-testid="general-approval-section"]')
      section.findComponent({ name: 'ElSwitch' }).vm.$emit('update:modelValue', true)
      await flushPromises()
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
      await flushPromises()
      if (mobile) await visibleButton(wrapper, '筛选审批').trigger('click')
      await section.get('input[aria-label="搜索本人审批"]').setValue('差旅申请')
      expect(section.text()).not.toContain('筛选条件已修改')
      expect(section.text()).not.toContain('继续查找')
      expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
      expect(vi.mocked(listGeneralApprovals).mock.calls[1]![1].aborted).toBe(false)
      const picker = section.getComponent({ name: 'ElDatePicker' })
      picker.vm.$emit('update:modelValue', ['2026-08-01', '2026-08-30'])
      await flushPromises()
      expect(section.text()).not.toContain('日期范围已修改')
      expect(listGeneralApprovals).toHaveBeenCalledTimes(2)
      expect(vi.mocked(listGeneralApprovals).mock.calls[1]![1].aborted).toBe(true)
      await visibleButton(wrapper, '查询审批').trigger('click')
      await flushPromises()
      expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: 'synthetic-type', from: '2026-08-01', to: '2026-08-30' }, expect.any(AbortSignal))
      oldPage.resolve({ items: [], complete: false, nextCursor: 'stale-page' })
      await flushPromises()
      expect(listGeneralApprovals).toHaveBeenCalledTimes(3)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('confirms replacing an ordinary draft found after the first department choice, mobile=%s', async (mobile) => {
    const department = { id: '100', name: '测试部门' }
    const otherDepartment = { id: '200', name: '示例项目部' }
    serverDraft = makeDraft({ kind: 'general', department, input: { ...baseInput, items: [] } })
    vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [] })
    vi.mocked(selectDepartmentForGeneralReimbursement).mockResolvedValue(department)
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
    const { wrapper, drafts } = await mountView(auth => {
      auth.session!.departments = [department, otherDepartment]
      auth.session!.selectedDepartment = null
      auth.status = 'department_required'
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      expect(drafts.currentDraft).toBeNull()
      await visibleButton(wrapper, '新开一笔').trigger('click')
      const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
      expect(gate.text()).toContain('选择本次报销部门')
      expect(confirm).not.toHaveBeenCalled()
      gate.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', department.id)
      await nextTick()
      await visibleButton(wrapper, '确认部门').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledWith(expect.any(String), '新开一笔报销', expect.anything())
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })
  it.each([false, true])('requires an explicit ordinary expense department after travel has bound another department, mobile=%s', async (mobile) => {
    const travel = { id: '100', name: '测试部门' }
    const ordinary = { id: '200', name: '示例项目部' }
    const { wrapper, drafts } = await mountView(auth => {
      auth.session!.departments = [travel, ordinary]
      auth.session!.selectedDepartment = travel
    }, false, mobile)
    try {
      await wrapper.get('[data-testid="switch-general"]').trigger('click')
      await flushPromises()
      const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
      expect(gate.text()).toContain('选择本次报销部门')
      expect(listWorkspaceReimbursements).toHaveBeenCalledTimes(2)
      expect(drafts.currentDraft).toBeNull()
      serverDraft = makeDraft({ id: 'ordinary-in-200', kind: 'general', department: ordinary })
      vi.mocked(selectDepartmentForGeneralReimbursement).mockResolvedValue(ordinary)
      gate.getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', ordinary.id)
      await nextTick()
      await visibleButton(wrapper, '确认部门').trigger('click')
      await flushPromises()
      expect(listWorkspaceReimbursements).toHaveBeenLastCalledWith({ kind: 'general', reimbursementContext: null })
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => [false, true].map(lostResponse => ({ mobile, lostResponse }))))(
    'corrects the same ordinary draft without resetting the page, mobile=$mobile lost=$lostResponse', async ({ mobile, lostResponse }) => {
      const first = { id: '100', name: '测试部门' }, second = { id: '200', name: '第二部门' }
      serverDraft = makeDraft({ kind: 'general', input: canonicalNoSubsidyInput() })
      const originalFiles = structuredClone(serverFiles)
      const { wrapper, drafts, expense } = await mountView(auth => {
        auth.session!.departments = [first, second]
        useReimbursementDraftStore().reimbursementKind = 'general'
      }, false, mobile)
      const choose = async () => {
        await visibleButton(wrapper, '更换部门').trigger('click')
        wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', second.id)
        await nextTick()
      }
      try {
        await choose(); await visibleButton(wrapper, '取消').trigger('click')
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
        expense.items[0]!.description = '更正后继续填写的说明'
        vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async (_id, revision) => {
          serverDraft = { ...serverDraft, revision: revision + 1, department: second }
          if (lostResponse) throw new Error('合成响应丢失')
          return { draft: serverDraft, selectedDepartment: second }
        })
        vi.mocked(getMe).mockImplementation(async () => ({ ...useAuthStore().session!, selectedDepartment: second }))
        await choose(); await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(drafts.currentDraft?.department).toEqual(second)
        expect(drafts.files).toEqual(originalFiles)
        expect(expense.items[0]?.description).toBe('更正后继续填写的说明')
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        wrapper.unmount()
        const restored = await mountView(auth => {
          auth.session!.departments = [first, second]
          auth.session!.selectedDepartment = second
          useReimbursementDraftStore().reimbursementKind = 'general'
        }, false, mobile)
        expect(restored.drafts.currentDraft?.id).toBe('draft-1')
        expect(restored.expense.items[0]?.description).toBe('更正后继续填写的说明')
        expect(restored.drafts.files).toEqual(originalFiles)
        restored.wrapper.unmount()
      } finally { wrapper.unmount() }
    })

  it.each([false, true])('keeps each kind and its materials when switching between different departments, mobile=%s', async mobile => {
    const original = { id: '100', name: '测试部门' }, second = { id: '200', name: '第二部门' }
    const records = { travel: makeDraft({ id: 'travel-current', department: original, input: canonicalNoSubsidyInput() }),
      general: makeDraft({ id: 'general-current', kind: 'general', department: second, input: canonicalNoSubsidyInput() }) }
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async request => ({ items: [records[request?.kind ?? 'travel']], total: 1 }))
    vi.mocked(getReimbursementDraft).mockImplementation(async id => id === records.travel.id ? records.travel : records.general)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({ draftId: id, revision: 1,
      items: [{ ...activeFile, id: id + '-file' }] }))
    vi.mocked(openReimbursementWorkspace).mockImplementation(async id => ({ selectedDepartment: id === records.travel.id ? original : second }))
    const { wrapper, drafts } = await mountView(auth => { auth.session!.departments = [original, second] }, false, mobile)
    try {
      expect(drafts.currentDraft?.id).toBe(records.travel.id)
      await wrapper.get('[data-testid="switch-general"]').trigger('click'); await flushPromises()
      expect(drafts.currentDraft?.id).toBe(records.general.id)
      expect(drafts.files[0]?.id).toBe(records.general.id + '-file')
      expect(useAuthStore().session?.selectedDepartment).toEqual(second)
      await wrapper.get('[data-testid="switch-travel"]').trigger('click'); await flushPromises()
      expect(drafts.currentDraft?.id).toBe(records.travel.id)
      expect(drafts.files[0]?.id).toBe(records.travel.id + '-file')
      expect(useAuthStore().session?.selectedDepartment).toEqual(original)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('preserves the form when a lost department response reveals a real concurrent difference, mobile=%s', async mobile => {
    serverDraft = makeDraft({ kind: 'general', input: canonicalNoSubsidyInput() })
    const second = { id: '200', name: '第二部门' }
    const { wrapper, expense, drafts } = await mountView(auth => {
      auth.session!.departments.push(second)
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async (_id, revision) => {
        serverDraft = { ...serverDraft, revision: revision + 1, department: second,
          input: { ...serverDraft.input, items: [{ ...serverDraft.input.items[0]!, amount: '999.00' }] } }
        throw new Error('响应丢失且服务器内容另有变化')
      })
      vi.mocked(getMe).mockImplementation(async () => ({ ...useAuthStore().session!, selectedDepartment: second }))
      await visibleButton(wrapper, '更换部门').trigger('click')
      wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', second.id)
      await nextTick(); await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
      expect(expense.items[0]?.amount).toBe('44.89')
      expect(drafts.currentDraft?.department.id).toBe('100')
      expect(useAuthStore().session?.selectedDepartment?.id).toBe('100')
      expect(wrapper.text()).toContain('响应丢失且服务器内容另有变化')
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['travel', 'general'].map(kind => ({ mobile, kind }))))(
    'keeps a failed local upload through department correction and retry, kind=$kind mobile=$mobile', async ({ mobile, kind }) => {
      const target = { id: '200', name: '第二部门' }
      const proof = { ...activeFile, id: 'payment-existing', name: 'existing-payment.pdf',
        role: 'ATTACHMENT_ONLY' as const, attachmentKind: 'payment_proof' as const,
        ocrStatus: 'NOT_REQUESTED' as const }
      const input = canonicalNoSubsidyInput()
      input.accountingSourceVerified = false
      input.items[0]!.amount = '600.00'
      input.items[0]!.paymentProofFileIds = [proof.id]
      serverDraft = makeDraft({ kind: kind as 'travel' | 'general', input,
        relatedApprovals: [], relatedApprovalCount: 0 })
      serverFiles = [activeFile, proof]
      vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('合成补充材料上传失败'))
      vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, value) => {
        serverDraft = { ...serverDraft, revision: revision + 1, input: structuredClone(value) }
        return serverDraft
      })
      vi.mocked(correctReimbursementDepartment).mockImplementation(async (_id, revision) => {
        serverDraft = { ...serverDraft, department: target, revision: revision + 1,
          relatedApprovals: kind === 'travel' ? [{ ...linkedApproval, originatorDepartmentId: target.id }] : [],
          input: { ...serverDraft.input, accountingSourceVerified: kind === 'travel' } }
        return { draft: serverDraft, selectedDepartment: target }
      })
      const { wrapper, drafts, expense } = await mountView(auth => {
        auth.session!.departments.push(target)
        useReimbursementDraftStore().reimbursementKind = kind as 'travel' | 'general'
      }, true, mobile)
      try {
        await visibleButton(wrapper, '关联付款凭证').trigger('click')
        await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
        const upload = wrapper.get<HTMLInputElement>('[data-testid="durable-payment-proof-input"]')
        const originalFile = new File(['synthetic'], 'failed-additional.pdf', { type: 'application/pdf' })
        Object.defineProperty(upload.element, 'files', { configurable: true, value: [originalFile] })
        await upload.trigger('change'); await flushPromises()
        await wrapper.get('.material-association-footer .el-button:not(.el-button--primary)').trigger('click')
        await flushPromises()
        const card = () => wrapper.findComponent({ name: 'ExpenseItemsCard' }).vm as unknown as {
          hasUnpersistedFailedUploads: boolean; batchFiles: Array<{ name: string; source?: File }>
        }
        expect(card().hasUnpersistedFailedUploads).toBe(true)
        if (kind === 'general') {
          await visibleButton(wrapper, '更换部门').trigger('click')
          wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', target.id)
          await nextTick()
          await visibleButton(wrapper, '确认更换').trigger('click')
        } else {
          drafts.travelApprovals = [{ ...linkedApproval, originatorDepartmentId: target.id } as never]
          wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
        }
        await flushPromises()
        expect(correctReimbursementDepartment).toHaveBeenCalled()
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(drafts.currentDraft?.department).toEqual(target)
        expect(drafts.files.map(f => f.id)).toEqual(['file-1', proof.id])
        expect(expense.items[0]?.paymentProofFileIds).toEqual([proof.id])
        expect(card().hasUnpersistedFailedUploads).toBe(true)
        expect(card().batchFiles.find(f => f.name === originalFile.name)?.source).toBe(originalFile)
        expect(wrapper.get('[data-testid="batch-progress"]').text()).toContain(originalFile.name)
        const retryFile = { ...proof, id: 'retried-payment', name: originalFile.name }
        vi.mocked(uploadReimbursementDraftFile).mockImplementationOnce(async (_id, revision) => {
          serverDraft = { ...serverDraft, revision: revision + 1 }
          serverFiles.push(retryFile)
          return { draftId: _id, revision: serverDraft.revision, file: retryFile }
        })
        await wrapper.get('[data-testid="batch-progress"]').findAll('button').find(b => b.text() === '重试上传')!.trigger('click')
        await flushPromises()
        expect(card().hasUnpersistedFailedUploads).toBe(false)
        expect(drafts.files.map(f => f.id)).toContain(retryFile.id)
        expect(expense.items[0]?.paymentProofFileIds).toEqual([proof.id])
        await selectPaymentProofs(wrapper, [proof.id, retryFile.id])
        expect(expense.items[0]?.paymentProofFileIds).toEqual([proof.id, retryFile.id])
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).flatMap(kind =>
    [false, true].map(newManual => ({ mobile, kind, newManual })))))(
    'retries a failed manual-row proof after department correction, kind=$kind mobile=$mobile new=$newManual',
    async ({ mobile, kind, newManual }) => {
      const target = { id: '200', name: '第二部门' }
      const input = canonicalNoSubsidyInput()
      input.accountingSourceVerified = false
      const item = { ...input.items[0]!, sourceFileId: undefined, description: '合成手工费用', amount: '600.00',
        subjectValue: kind === 'general' ? 'synthetic-local' : undefined }
      input.items = newManual ? [] : [item]
      serverDraft = makeDraft({ kind, input, relatedApprovals: [], relatedApprovalCount: 0,
        totals: { expenseTotal: '600.00', subsidyTotal: '0.00', totalAmount: '600.00', receiptCount: 1,
          uppercaseAmount: '陆佰元整', subsidy: null } })
      serverFiles = []
      vi.mocked(calculateTotals).mockResolvedValue(serverDraft.totals)
      if (kind === 'general') vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [],
        subjectOptions: [{ value: 'synthetic-local', label: '交通费', categoryId: 'local_transport', key: null }] })
      vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('合成付款凭证上传失败'))
      vi.mocked(uploadReimbursementDraftFile).mockImplementationOnce(async (id, revision, file) => {
        const proof = { ...activeFile, id: 'retry-proof', name: file.name, role: 'ATTACHMENT_ONLY' as const,
          attachmentKind: 'payment_proof' as const, ocrStatus: 'NOT_REQUESTED' as const }
        serverDraft = { ...serverDraft, revision: revision + 1 }
        serverFiles.push(proof)
        return { draftId: id, revision: revision + 1, file: proof }
      })
      vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, value) => {
        serverDraft = { ...serverDraft, revision: revision + 1, input: { ...structuredClone(value),
          accountingSourceVerified: serverDraft.input.accountingSourceVerified } }
        return serverDraft
      })
      vi.mocked(correctReimbursementDepartment).mockImplementation(async (_id, revision) => {
        serverDraft = { ...serverDraft, department: target, revision: revision + 1,
          relatedApprovals: kind === 'travel' ? [{ ...linkedApproval, originatorDepartmentId: target.id }] : [],
          relatedApprovalCount: kind === 'travel' ? 1 : 0,
          input: { ...serverDraft.input, accountingSourceVerified: kind === 'travel' } }
        return { draft: serverDraft, selectedDepartment: target }
      })
      const { wrapper, drafts, expense } = await mountView(auth => {
        auth.session!.departments.push(target)
        useReimbursementDraftStore().reimbursementKind = kind
      }, true, mobile, false, true)
      try {
        if (newManual) {
          expense.upsertManualItem({ category: 'local_transport', description: '合成手工费用', date: '2026-09-01',
            displayDate: '2026-09-01', amount: '600.00', receiptCount: 1,
            subjectValue: kind === 'general' ? 'synthetic-local' : undefined })
          await nextTick()
          await vi.waitFor(() => expect(serverDraft.input.items).toHaveLength(1), { timeout: 2000 })
        }
        const originalId = expense.items[0]!.id
        await visibleButton(wrapper, '关联付款凭证').trigger('click')
        await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
        const source = new File(['synthetic'], 'failed-manual-payment.pdf', { type: 'application/pdf' })
        const fileInput = wrapper.get<HTMLInputElement>('[data-testid="durable-payment-proof-input"]')
        Object.defineProperty(fileInput.element, 'files', { configurable: true, value: [source] })
        await fileInput.trigger('change'); await flushPromises()
        await wrapper.get('.material-association-footer .el-button:not(.el-button--primary)').trigger('click')
        await flushPromises()
        const state = () => wrapper.findComponent({ name: 'ExpenseItemsCard' }).vm as unknown as {
          hasUnpersistedFailedUploads: boolean; batchFiles: Array<{ name: string; source?: File; target?: { itemId: string } }>
        }
        expect(state().hasUnpersistedFailedUploads).toBe(true)
        expect(state().batchFiles[0]?.target?.itemId).toBe(originalId)
        if (kind === 'general') {
          await visibleButton(wrapper, '更换部门').trigger('click')
          wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', target.id)
          await nextTick(); await visibleButton(wrapper, '确认更换').trigger('click')
        } else {
          drafts.travelApprovals = [{ ...linkedApproval, originatorDepartmentId: target.id, profileDisplayName: '合成出差',
            travelTypeOption: { value: 'business', label: '出差' }, companyOption: { value: '北京', label: '北京分公司', key: null },
            budgetCodeOption: { value: 'DEMO-001', label: '示例项目', key: null } } as never]
          await flushPromises()
          await wrapper.get('[data-testid="travel-approval-section"]').get<HTMLInputElement>('input[type=checkbox]').setValue(true)
        }
        await flushPromises()
        expect(drafts.currentDraft?.department).toEqual(target)
        expect(expense.items[0]!.id).toBe(originalId)
        expect(state().batchFiles.find(f => f.name === source.name)?.source).toBe(source)
        const row = wrapper.findAll('[data-testid="batch-file"]').find(f => f.text().includes(source.name))!
        await row.findAll('button').find(b => b.text() === '重试上传')!.trigger('click'); await flushPromises()
        expect(uploadReimbursementDraftFile).toHaveBeenCalledTimes(2)
        expect(state().hasUnpersistedFailedUploads).toBe(false)
        expect(expense.items[0]).toMatchObject({ description: '合成手工费用', amount: '600.00' })
        expect(drafts.files.some(file => file.id === 'retry-proof')).toBe(true)
        expect(expense.items[0]?.paymentProofFileIds ?? []).toEqual([])
        await selectPaymentProofs(wrapper, ['retry-proof'])
        expect(expense.items[0]?.paymentProofFileIds).toEqual(['retry-proof'])
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).flatMap(kind =>
    [false, true].map(unselected => ({ mobile, kind, unselected })))))(
    'accepts a saved department correction after response loss with a different Session selection, kind=$kind mobile=$mobile unselected=$unselected',
    async ({ mobile, kind, unselected }) => {
      const target = { id: '200', name: '第二部门' }
      const approvals = kind === 'travel' ? [{ ...linkedApproval, originatorDepartmentId: 'former' }] : []
      serverDraft = makeDraft({ kind, input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
        relatedApprovals: approvals, relatedApprovalCount: approvals.length })
      const { wrapper, drafts, expense } = await mountView(auth => {
        auth.session!.departments.push(target)
        useReimbursementDraftStore().reimbursementKind = kind
      }, false, mobile)
      const originalFiles = structuredClone(serverFiles)
      const originalItems = expense.buildDraftExpenseItems()
      try {
        vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async (_id, revision) => {
          serverDraft = { ...serverDraft, revision: revision + 1, department: target }
          throw new Error('合成部门响应丢失')
        })
        vi.mocked(getMe).mockImplementation(async () => ({ ...useAuthStore().session!,
          selectedDepartment: unselected ? null : { id: '100', name: '会话另选部门' } }))
        await visibleButton(wrapper, '更换部门').trigger('click')
        wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', target.id)
        await nextTick()
        await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
        expect(correctReimbursementDepartment).toHaveBeenCalledOnce()
        expect(drafts.currentDraft?.department).toEqual(target)
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(drafts.currentDraft?.relatedApprovals).toEqual(approvals)
        expect(drafts.files).toEqual(originalFiles)
        expect(expense.buildDraftExpenseItems()).toEqual(originalItems)
        expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
        expect(wrapper.find('[data-testid="reimbursement-department-gate"]').exists()).toBe(false)
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true])('rejects a lost correction when another write saved a different target department, mobile=%s', async mobile => {
    const target = { id: '200', name: '第二部门' }
    serverDraft = makeDraft({ kind: 'general', input: canonicalNoSubsidyInput() })
    const { wrapper, drafts } = await mountView(auth => {
      auth.session!.departments.push(target)
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async (_id, revision) => {
        serverDraft = { ...serverDraft, revision: revision + 1 }
        throw new Error('合成并发写入')
      })
      vi.mocked(getMe).mockImplementation(async () => ({ ...useAuthStore().session!, selectedDepartment: target }))
      await visibleButton(wrapper, '更换部门').trigger('click')
      wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', target.id)
      await nextTick()
      await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
      expect(drafts.currentDraft?.department.id).toBe('100')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(wrapper.get('[data-testid="reimbursement-department-gate"]').text()).toContain('合成并发写入')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('adopts the department derived by saving a changed approval group without resetting work, mobile=%s', async mobile => {
    const first = { ...linkedApproval, processInstanceId: 'approval-a', title: '部门 A 出差', originatorDepartmentId: '100' }
    const second = { ...linkedApproval, processInstanceId: 'approval-b', title: '部门 B 出差', originatorDepartmentId: '200' }
    const target = { id: '200', name: '第二部门' }
    serverDraft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovals: [first, second], relatedApprovalCount: 2 })
    vi.mocked(replaceReimbursementRelatedApprovals).mockImplementationOnce(async (_id, revision) => {
      // The server returns the department in the same CAS result as the saved group.
      serverDraft = { ...serverDraft, revision: revision + 1, department: target,
        relatedApprovals: [second], relatedApprovalCount: 1,
        relatedApprovalSummary: { count: 1, startDate: second.startDate, endDate: second.endDate } }
      return serverDraft
    })
    const { wrapper, drafts, expense } = await mountView(auth => { auth.session!.departments.push(target) }, false, mobile, false, true)
    const originalItems = expense.buildDraftExpenseItems()
    const originalFiles = structuredClone(serverFiles)
    try {
      expect(wrapper.findAll('button').some(b => b.text() === '更换部门')).toBe(true)
      const row = wrapper.get('[data-testid="travel-approval-section"]').findAll('.travel-approval-row')
        .find(candidate => candidate.text().includes(first.title))!
      await row.get<HTMLInputElement>('input[type="checkbox"]').setValue(false)
      await flushPromises()
      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledWith('draft-1', expect.any(Number), [
        expect.objectContaining({ processInstanceId: second.processInstanceId }),
      ], expect.anything())
      expect(drafts.currentDraft?.department).toEqual(target)
      expect(drafts.currentDraft?.relatedApprovals).toEqual([second])
      expect(wrapper.get('[data-testid="reimbursement-basics-card"]').text()).toContain(target.name)
      expect(wrapper.findAll('button').some(b => b.text() === '更换部门')).toBe(false)
      expect(expense.buildDraftExpenseItems()).toEqual(originalItems)
      expect(drafts.files).toEqual(originalFiles)
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(correctReimbursementDepartment).not.toHaveBeenCalled()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => [false, true].map(multiple => ({ mobile, multiple }))))(
    'recovers an obsolete travel department by choosing its first approval without replacing content, mobile=$mobile multiple=$multiple', async ({ mobile, multiple }) => {
      serverDraft = makeDraft({ department: { id: 'former', name: '原部门已撤销' }, relatedApprovals: [], relatedApprovalCount: 0,
        input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: false } })
      const { wrapper, drafts, expense } = await mountView(auth => {
        if (multiple) auth.session!.departments.push({ id: '200', name: '第二部门' })
      }, false, mobile)
      try {
        const originalItems = expense.buildDraftExpenseItems()
        const originalFiles = drafts.files.map(file => ({ ...file }))
        expect(wrapper.text()).toContain('原办理部门已变更')
        expect(wrapper.findAllComponents({ name: 'ElAlert' }).find(alert => String(alert.props('title')).includes('原办理部门已变更'))?.props('type')).toBe('warning')
        expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
        expect(wrapper.getComponent(TravelApprovalSelectorStub).props('readonly')).toBe(false)
        expect(wrapper.findAll('button').some(button => button.text().trim() === '更换部门')).toBe(false)
        await visibleButton(wrapper, '选择出差审批').trigger('click')
        wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
        await flushPromises()
        expect(correctReimbursementDepartment).toHaveBeenCalledWith('draft-1', 1, undefined, selection)
        expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(drafts.currentDraft?.department.id).toBe('100')
        expect(expense.buildDraftExpenseItems()).toEqual(originalItems)
        expect(drafts.files).toEqual(originalFiles)
        expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => ['LOCKED', 'EXPIRED', 'recovery'].map(state => ({ mobile, state }))))(
    'keeps the travel department recovery entry closed for protected drafts, mobile=$mobile state=$state', async ({ mobile, state }) => {
      serverDraft = makeDraft({ department: { id: 'former', name: '原部门已撤销' },
        status: state === 'recovery' ? 'DRAFT' : state as 'LOCKED' | 'EXPIRED', recoveryPending: state === 'recovery' })
      const { wrapper } = await mountView(undefined, false, mobile)
      try {
        expect(wrapper.findAll('button').some(button => button.text().trim() === '选择出差审批')).toBe(false)
        const picker = wrapper.findComponent(TravelApprovalSelectorStub)
        if (picker.exists()) expect(picker.props('readonly')).toBe(true)
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => ['100', '200'].map(departmentId => ({ mobile, departmentId }))))(
    'corrects a renamed ordinary department with the same ID after cancel and preserves content, mobile=$mobile department=$departmentId', async ({ mobile, departmentId }) => {
      serverDraft = makeDraft({ kind: 'general', department: { id: departmentId, name: '旧部门名称' }, input: canonicalNoSubsidyInput() })
      const current = { id: departmentId, name: '新部门名称' }
      vi.mocked(openReimbursementWorkspace).mockResolvedValue({ selectedDepartment: current })
      const { wrapper, drafts, expense } = await mountView(auth => {
        auth.session!.departments = [current]
        auth.session!.selectedDepartment = departmentId === '100' ? current : { id: '100', name: '测试部门' }
        useReimbursementDraftStore().reimbursementKind = 'general'
      }, false, mobile)
      try {
        const originalItems = expense.buildDraftExpenseItems()
        const originalFiles = drafts.files.map(file => ({ ...file }))
        expect(wrapper.text()).toContain('原办理部门已变更')
        await visibleButton(wrapper, '更换部门').trigger('click')
        expect(visibleButton(wrapper, '确认更换').attributes('disabled')).toBeUndefined()
        await visibleButton(wrapper, '取消').trigger('click')
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
        expect(drafts.currentDraft?.department.name).toBe('旧部门名称')
        await visibleButton(wrapper, '更换部门').trigger('click')
        await visibleButton(wrapper, '确认更换').trigger('click')
        await flushPromises()
        expect(correctReimbursementDepartment).toHaveBeenCalledWith('draft-1', 2, departmentId, undefined)
        expect(drafts.currentDraft?.department).toEqual(current)
        expect(expense.buildDraftExpenseItems()).toEqual(originalItems)
        expect(drafts.files).toEqual(originalFiles)
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      } finally { wrapper.unmount() }
    })

  it.each([false, true])('lets a single-department user correct an obsolete general department, mobile=%s', async mobile => {
    serverDraft = makeDraft({ kind: 'general', department: { id: 'former', name: '原部门已撤销' }, input: canonicalNoSubsidyInput() })
    const { wrapper, drafts } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
    try {
      expect(wrapper.text()).toContain('原办理部门已变更')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      await visibleButton(wrapper, '更换部门').trigger('click')
      expect(visibleButton(wrapper, '确认更换').attributes('disabled')).toBeUndefined()
      await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(drafts.currentDraft?.department.id).toBe('100')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('restores the current ordinary draft across the Session department, mobile=%s', async mobile => {
    const original = { id: '100', name: '测试部门' }, destination = { id: '200', name: '第二部门' }
    serverDraft = makeDraft({ kind: 'general', department: destination, input: canonicalNoSubsidyInput() })
    const { wrapper, drafts } = await mountView(auth => {
      auth.session!.departments = [original, destination]
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      expect(openReimbursementWorkspace).toHaveBeenCalledOnce()
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(useAuthStore().session?.selectedDepartment).toEqual(destination)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('does not carry a pending new travel reimbursement into the general workspace, mobile=%s', async (mobile) => {
    const department = { id: '100', name: '测试部门' }
    const otherDepartment = { id: '200', name: '示例项目部' }
    serverDraft = makeDraft({ kind: 'general', department, input: { ...baseInput, items: [] } })
    vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [] })
    vi.mocked(selectDepartmentForGeneralReimbursement).mockResolvedValue(department)
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
    const { wrapper, drafts } = await mountView(auth => {
      auth.session!.departments = [department, otherDepartment]
      auth.session!.selectedDepartment = null
      auth.status = 'department_required'
    }, false, mobile)
    try {
      await visibleButton(wrapper, '新开一笔').trigger('click')
      await visibleButton(wrapper, '普通费用报销').trigger('click')
      await flushPromises()
      const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
      gate.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', department.id)
      await nextTick()
      await visibleButton(wrapper, '确认部门').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(confirm).not.toHaveBeenCalled()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps a restored general welfare expense ready without the travel-only subtype, mobile=%s', async (mobile) => {
    const file = {
      ...activeFile,
      ocrResult: {
        fileId: activeFile.id, type: 'invoice', categoryId: 'employee_welfare',
        categoryName: '福利费', date: '2026-09-01', description: '合成福利费票据',
        amount: '44.89', receiptCount: 1, source: 'ocr', confidence: '0.95',
        warnings: ['WELFARE_TYPE_NEEDS_CONFIRMATION'], status: 'recognized', error: null,
      },
    } satisfies ReimbursementDraftFile
    serverFiles = [file]
    serverDraft = makeDraft({
      kind: 'general',
      input: { ...baseInput, items: [{
        ...baseInput.items[0]!, category: 'employee_welfare', subjectValue: 'synthetic-welfare',
      }] },
    })
    vi.mocked(getOaReimbursementOptions).mockResolvedValue({
      ...options, travelProfiles: [],
      subjectOptions: [{ value: 'synthetic-welfare', label: '福利费', categoryId: 'employee_welfare', key: null }],
    })
    const { wrapper, expense } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      await openReviewStep(wrapper, mobile)
      expect(expense.items[0]).toMatchObject({ subjectValue: 'synthetic-welfare', warnings: ['WELFARE_TYPE_NEEDS_CONFIRMATION'] })
      expect(expense.itemReadinessError).toBe('')
      expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('')
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => [false, true].map(lostResponse => ({ mobile, lostResponse }))))(
    'shows general approvals inline and saves selection changes, mobile=$mobile lost=$lostResponse', async ({ mobile, lostResponse }) => {
    const approval = {
      processInstanceId: 'synthetic-purchase', title: '示例采购审批', businessId: 'PUR-01',
      status: 'COMPLETED', result: 'agree', createdAt: '2026-09-01T00:00:00Z',
    }
    serverDraft = makeDraft({ kind: 'general', input: { ...baseInput, trip: null, items: [] } })
    vi.mocked(listGeneralApprovals).mockResolvedValueOnce({
      items: [approval, ...Array.from({ length: 12 }, (_, i) => ({
        ...approval, processInstanceId: `synthetic-approval-${i}`, title: `示例审批 ${i + 1}`,
      }))], complete: true,
    })
    vi.mocked(replaceGeneralApprovals).mockImplementation(async (_id, revision, ids) => {
      serverDraft = { ...serverDraft, revision: revision + 1,
        input: { ...serverDraft.input, generalApprovalIds: ids } }
      if (lostResponse && revision === 1) throw new Error('保存响应丢失')
      return serverDraft
    })
    const { wrapper, drafts } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      const basics = wrapper.get('[data-testid="reimbursement-basics-card"]')
      const section = basics.get('[data-testid="general-approval-section"]')
      expect(section.isVisible()).toBe(true)
      const form = basics.get('.general-accounting-form')
      expect(form.element.compareDocumentPosition(section.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      const content = section.get('#general-approval-content')
      const toggle = section.findComponent({ name: 'ElSwitch' })
      expect(toggle.props('modelValue')).toBe(false)
      expect(content.isVisible()).toBe(false)
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      toggle.vm.$emit('update:modelValue', true)
      await flushPromises()
      expect(listGeneralApprovals).not.toHaveBeenCalled()
      section.getComponent({ name: 'ElSelect' }).vm.$emit('change', 'synthetic-type')
      await flushPromises()
      expect(section.text()).toContain('已通过')
      expect(listGeneralApprovals).toHaveBeenCalledWith({ processCode: 'synthetic-type' }, expect.any(AbortSignal))
      const filters = section.get('#general-approval-filters')
      expect(filters.isVisible()).toBe(!mobile)
      const checkbox = () => section.findAll<HTMLInputElement>('.travel-approval-list input[type="checkbox"]')[0]!
      const rows = () => section.findAll('.travel-approval-row')
      expect(rows()).toHaveLength(10)
      await checkbox().setValue(true)
      await flushPromises()
      expect(replaceGeneralApprovals).toHaveBeenLastCalledWith(serverDraft.id, 1, [approval.processInstanceId], expect.any(AbortSignal))
      expect(section.text()).toContain('已选 1 张')
      expect(drafts.revisionConflict).toBe(false)
      expect(drafts.mutationError).toBe('')
      const pagination = section.get('.approval-pagination')
      await pagination.get('button.btn-next').trigger('click')
      expect(rows()).toHaveLength(3)
      expect(checkbox().element.checked).toBe(false)
      expect(section.text()).toContain('已选 1 张')
      await pagination.get('button.btn-prev').trigger('click')
      expect(checkbox().element.checked).toBe(true)
      toggle.vm.$emit('update:modelValue', false)
      await flushPromises()
      expect(content.isVisible()).toBe(false)
      expect(section.get('.travel-approval-count').text()).toBe('已选 1 张')
      expect(replaceGeneralApprovals).toHaveBeenCalledTimes(1)
      toggle.vm.$emit('update:modelValue', true)
      await flushPromises()
      expect(checkbox().element.checked).toBe(true)
      if (mobile) await section.get('button[aria-label="筛选审批"]').trigger('click')
      expect(filters.isVisible()).toBe(true)
      const picker = section.getComponent({ name: 'ElDatePicker' })
      picker.vm.$emit('update:modelValue', ['2026-08-01', '2026-08-30'])
      await filters.get('input[aria-label="搜索本人审批"]').setValue('示例差旅')
      await filters.get('.travel-query-button').trigger('click')
      await flushPromises()
      expect(listGeneralApprovals).toHaveBeenLastCalledWith({ processCode: 'synthetic-type',
        from: '2026-08-01', to: '2026-08-30',
      }, expect.any(AbortSignal))
      expect(section.text()).toContain(approval.title)
      expect(checkbox().element.checked).toBe(true)
      vi.mocked(replaceGeneralApprovals).mockRejectedValueOnce(new Error('示例：保存失败'))
      await checkbox().setValue(false)
      await flushPromises()
      expect(section.text()).toContain('示例：保存失败')
      expect(checkbox().element.checked).toBe(true)
      await checkbox().setValue(false)
      await flushPromises()
      expect(replaceGeneralApprovals).toHaveBeenLastCalledWith(serverDraft.id, 2, [], expect.any(AbortSignal))
      expect(section.text()).toContain('已选 0 张')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('restores each reimbursement workspace and its materials, mobile=%s', async (mobile) => {
    const travel = makeDraft({ id: 'travel-draft' })
    const general = makeDraft({
      id: 'general-draft',
      kind: 'general',
      input: {
        ...structuredClone(baseInput),
        items: [{ ...baseInput.items[0]!, subjectValue: 'synthetic-office', description: '合成办公采购' }],
      },
    })
    vi.mocked(getOaReimbursementOptions).mockImplementation(async request => request?.kind === 'general'
      ? { ...options, travelProfiles: [], subjectOptions: [{ value: 'synthetic-office', label: '办公费', key: null, categoryId: 'office' }] }
      : options)
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async request => ({
      items: [request?.kind === 'general' ? general : travel], total: 1,
    }))
    vi.mocked(getReimbursementDraft).mockImplementation(async id => id === general.id ? general : travel)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({
      draftId: id, revision: 1,
      items: [{ ...activeFile, id: id === general.id ? 'general-file' : 'travel-file' }],
    }))
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      expect(drafts.currentDraft?.id).toBe(travel.id)
      expect(drafts.files.map(file => file.id)).toEqual(['travel-file'])
      const kindButtons = wrapper.get('.reimbursement-kind-buttons')
      expect(kindButtons.get('[data-testid="switch-travel"]').attributes('aria-pressed')).toBe('true')
      expect(kindButtons.get('[data-testid="switch-general"]').attributes('aria-pressed')).toBe('false')
      const switcher = wrapper.get('nav[aria-label="报销类型"]').element
      const title = wrapper.get('#page-title').element
      expect(switcher.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      const scroll = observeScrollIntoView()
      await wrapper.get('[data-testid="switch-general"]').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(general.id)
      expect(wrapper.get('nav[aria-label="报销类型"]').element).toBe(switcher)
      expect(title.textContent).toContain('普通费用报销申请')
      expect(scroll).not.toHaveBeenCalled()
      if (mobile) expect(wrapper.findAll('.mobile-step-nav button')).toHaveLength(3)
      expect(drafts.currentDraft?.input.items[0]?.description).toBe('合成办公采购')
      const basics = wrapper.get('[data-testid="reimbursement-basics-card"]')
      expect(basics.find('[aria-label="报销主体"]').exists()).toBe(true)
      expect(basics.find('[aria-label="预算代码"]').exists()).toBe(true)
      expect(basics.text()).not.toContain('报销事由')
      await openReviewStep(wrapper, mobile)
      const review = wrapper.get('[data-testid="review-overview"]')
      expect(review.text()).toContain('报销主体')
      expect(review.text()).toContain('报销部门')
      const approvals = review.findAll('button').find(button => button.text() === '查看关联审批')!
      await approvals.trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-testid="general-approval-section"]').isVisible()).toBe(true)
      expect(wrapper.get('#general-approval-content').isVisible()).toBe(true)
      expect(drafts.files.map(file => file.id)).toEqual(['general-file'])
      expect(wrapper.get('[data-testid="switch-general"]').attributes('aria-pressed')).toBe('true')
      await wrapper.get('[data-testid="switch-travel"]').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(travel.id)
      expect(drafts.files.map(file => file.id)).toEqual(['travel-file'])
    } finally { wrapper.unmount() }
  })

  it.each(([false, true] as const).flatMap((mobile) =>
    (['QUEUED', 'FAILED_RETRYABLE', 'MANUAL_REVIEW'] as const).flatMap((status) =>
      (['legacy', 'missing_calendar'] as const).map((kind) => ({ mobile, status, kind })),
    ),
  ))('shows frozen totals and receipt counts for a locked $kind/$status claim, mobile=$mobile', async ({ mobile, status, kind }) => {
    vi.useFakeTimers()
    const trip = kind === 'legacy'
      ? { tripType: 'internal' as const, startDate: '2026-09-01', startTime: '09:00',
        endDate: '2026-09-02', endTime: '18:00', confirmedEffectiveDays: '2.0', policyConfirmed: true }
      : { tripType: 'same_city_project' as const, startDate: '2026-09-01', startTime: '09:00',
        endDate: '2026-09-02', endTime: '18:00', attendanceDates: ['2026-09-01', '2026-09-02'] }
    serverDraft = makeDraft({ status: 'LOCKED', lockedAt: '2026-09-04T00:01:00Z',
      relatedApprovalCount: 1, relatedApprovals: [structuredClone(linkedApproval)],
      input: { ...structuredClone(baseInput), trip, items: [{ ...baseInput.items[0]!, receiptCount: 2 }] },
      totals: { ...makeDraft().totals, subsidyTotal: '200.00', totalAmount: '244.89', receiptCount: 2 } })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status }))
    vi.mocked(getOaReimbursementSubmission).mockResolvedValue(submissionResult({ status }))
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile, true)
    try {
      expense.attendanceCalendar = { years: [], days: {} }
      await openReviewStep(wrapper, mobile)
      await vi.advanceTimersByTimeAsync(650)
      expect(expense.calculationsCurrent).toBe(true)
      expect(wrapper.get('.grand-total strong').text()).toBe('¥244.89')
      expect(wrapper.findAll('.totals-grid > div')[1]!.get('strong').text()).toBe('¥200.00')
      expect(wrapper.findAll('.totals-grid > div')[2]!.get('strong').text()).toBe('2 张')
      if (mobile) expect(wrapper.get('.mobile-footer-total strong').text()).toBe('¥244.89')
      expect(wrapper.findAll('button').some((button) => button.text().trim() === '重新计算')).toBe(false)
      const preview = vi.spyOn(drafts, 'readAttachmentPreview').mockResolvedValue(undefined)
      await wrapper.get<HTMLButtonElement>(`[data-testid="${mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'}"]`).trigger('click')
      await flushPromises()
      expect(preview).toHaveBeenCalledExactlyOnceWith('excel', expect.any(AbortSignal))
      expect(calculateTotals).not.toHaveBeenCalled()
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('recalculates and permits confirmation again after a total-change rejection, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    serverDraft.input = canonicalNoSubsidyInput()
    serverDraft.input.accountingSourceVerified = true
    serverDraft.relatedApprovals = [structuredClone(linkedApproval)]
    serverDraft.relatedApprovalCount = 1
    const { wrapper, expense } = await mountView(undefined, false, mobile, true)
    try {
      serverDraft.totals = { ...serverDraft.totals, subsidyTotal: '300.00', totalAmount: '344.89' }
      expense.includeSubsidy = true
      vi.mocked(calculateTotals).mockResolvedValue(serverDraft.totals)
      await expense.refreshCalculations()
      await openReviewStep(wrapper, mobile)
      vi.mocked(submitOaReimbursement).mockImplementationOnce(async () => {
        serverDraft.input.accountingSourceVerified = true
        serverDraft.totals = { ...serverDraft.totals, subsidyTotal: '600.00', totalAmount: '644.89' }
        vi.mocked(calculateTotals).mockResolvedValue(serverDraft.totals)
        throw { isAxiosError: true, response: { status: 409,
          data: { error: { code: 'REIMBURSEMENT_TOTAL_CHANGED', message: '报销金额已更新，请重新计算并核对最新金额后提交' } } } }
      })
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('报销金额已更新，请重新计算并核对最新金额后提交')
      expect(wrapper.get('.grand-total strong').text()).toBe('¥644.89')
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
      expect(vi.mocked(submitOaReimbursement).mock.calls[0]?.[3]?.expectedTotalAmount).toBe('344.89')
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(submitOaReimbursement).toHaveBeenCalledTimes(2)
      expect(vi.mocked(submitOaReimbursement).mock.calls[1]?.[3]?.expectedTotalAmount).toBe('644.89')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('requires current subsidy totals and recovers after recalculation, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    serverDraft.input = canonicalNoSubsidyInput()
    serverDraft.input.accountingSourceVerified = true
    serverDraft.relatedApprovals = [structuredClone(linkedApproval)]
    serverDraft.relatedApprovalCount = 1
    const { wrapper, expense } = await mountView(undefined, false, mobile, true)
    try {
      vi.mocked(calculateTotals).mockRejectedValue(new Error('synthetic calculator unavailable'))
      expense.includeSubsidy = true
      await openReviewStep(wrapper, mobile)
      await nextTick()
      expect(visibleButton(wrapper, '提交 OA').element.disabled).toBe(true)
      await vi.advanceTimersByTimeAsync(300)
      await flushPromises()
      expect(expense.calculationError).toBeTruthy()
      expect(wrapper.get('.grand-total strong').text()).toBe('待计算')
      if (mobile) expect(wrapper.get('.mobile-footer-total strong').text()).toBe('待计算')
      expect(visibleButton(wrapper, '提交 OA').element.disabled).toBe(true)
      expect(wrapper.get<HTMLButtonElement>(`[data-testid="${mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'}"]`).element.disabled).toBe(true)
      expect(confirm).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()

      serverDraft.totals = { ...serverDraft.totals, subsidyTotal: '300.00', totalAmount: '344.89' }
      vi.mocked(calculateTotals).mockResolvedValue(serverDraft.totals)
      await visibleButton(wrapper, '重新计算').trigger('click')
      await flushPromises()
      expect(wrapper.get('.grand-total strong').text()).toBe('¥344.89')
      expect(visibleButton(wrapper, '提交 OA').element.disabled).toBe(false)
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('requires another confirmation when server review changes the totals, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    serverDraft.input = canonicalNoSubsidyInput()
    serverDraft.input.accountingSourceVerified = true
    serverDraft.relatedApprovals = [structuredClone(linkedApproval)]
    serverDraft.relatedApprovalCount = 1
    const { wrapper } = await mountView(undefined, false, mobile, true)
    try {
      vi.mocked(markReimbursementDraftReviewReady).mockImplementationOnce(async () => {
        serverDraft = { ...serverDraft, status: 'REVIEW_READY', revision: serverDraft.revision + 1,
          totals: { ...serverDraft.totals, expenseTotal: '50.00', totalAmount: '50.00' } }
        serverDraft.input.accountingSourceVerified = true
        serverDraft.input.items[0]!.amount = '50.00'
        return serverDraft
      })
      await openReviewStep(wrapper, mobile)
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('报销金额已更新，请核对最新金额后重新提交')
      expect(wrapper.get('.grand-total strong').text()).toBe('¥50.00')
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows accounting and approved dates before submission and links back to approvals, mobile=%s', async (mobile) => {
    serverDraft.input = canonicalNoSubsidyInput()
    serverDraft.relatedApprovals = [structuredClone(linkedApproval)]
    serverDraft.relatedApprovalCount = 1
    const { wrapper } = await mountView(undefined, false, mobile)
    if (mobile) await wrapper.findAll('.mobile-step-nav button')[3]!.trigger('click')
    const overview = wrapper.get('[data-testid="review-overview"]')
    expect(overview.text()).toContain(options.companyOptions[0]!.label)
    expect(overview.text()).toContain(options.budgetCodeOptions[0]!.label)
    expect(overview.text()).toContain(serverDraft.relatedApprovals[0]!.startDate)
    expect(overview.text()).toContain(serverDraft.relatedApprovals[0]!.endDate)
    expect(overview.text()).toContain('已关联 1 张审批')
    await overview.get('button').trigger('click')
    if (mobile) expect(wrapper.findAll('.mobile-step-nav button')[0]!.attributes('aria-current')).toBe('step')
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })
  it.each([false, true])('shows settings only to administrators and links the correct presentation (mobile=%s)', async (mobile) => {
    let authority!: ReturnType<typeof useAuthStore>
    const { wrapper } = await mountView((auth) => { authority = auth; auth.session!.isAdmin = false }, false, mobile)
    expect(wrapper.find('.hero-links a').exists()).toBe(false)
    expect(wrapper.get('.hero-links').findAll('button, a').map((item) => item.text()))
      .toEqual(['报销记录', '新开一笔'])
    authority.session!.isAdmin = true; await nextTick()
    expect(wrapper.get('.hero-links').findAll('button, a').map((item) => item.text()))
      .toEqual(['系统设置', '报销记录', '新开一笔'])
    const settings = wrapper.get('.hero-links a.hero-link')
    expect(settings.attributes('data-to')).toBe(mobile ? '/m/settings' : '/admin/settings')
    const history = wrapper.get('.hero-links button[aria-haspopup="dialog"]')
    expect(history.text()).toBe('报销记录')
    expect(history.attributes('aria-haspopup')).toBe('dialog')
    wrapper.unmount()
  })

  it.each([false, true])('prepares a blank form when the expired current was removed by cleanup, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'EXPIRED', input: canonicalNoSubsidyInput() })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    vi.mocked(createReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('报销已被清理'), {
      isAxiosError: true, response: { status: 404, data: { error: { code: 'REIMBURSEMENT_DRAFT_NOT_FOUND', message: '报销已被清理' } } },
    }))
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('draft-created')
    expect(expense.items).toEqual([])
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(createReimbursementDraft).toHaveBeenCalledTimes(2)
    expect(vi.mocked(createReimbursementDraft).mock.calls[1]![1]).toEqual(expect.objectContaining({ reuseExisting: true }))
    expect(vi.mocked(createReimbursementDraft).mock.calls[1]![1]).not.toHaveProperty('replaceCurrent')
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })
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
    vi.clearAllMocks()
    personalSession = authSessionFixture({ canDelegateReimbursements: true })
    delegatedSession = authSessionFixture({ ...personalSession, operator: personalSession.user, user: coworker,
      departments: [coworkerDepartment], selectedDepartment: coworkerDepartment,
      reimbursementContext: 'synthetic-signed-delegation' })
    serverDraft = makeDraft()
    serverFiles = [reimbursementFileFixture(activeFile)]
    installServerMocks()
  })

  afterEach(() => {
    restoreObservedScroll?.(); restoreObservedScroll = undefined
    document.body.innerHTML = ''
    window.sessionStorage.clear()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it.each([false, true])('saves the original draft and restores its receipts on return, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ input: canonicalNoSubsidyInput() })
    const coworkerDraft = makeDraft({
      id: 'synthetic-delegate-draft', department: coworkerDepartment,
      input: { ...canonicalNoSubsidyInput(), items: [] },
    })
    vi.mocked(listReimbursementEmployees).mockResolvedValue([
      { name: coworker.name, userId: 'synthetic-same-name', departmentNames: ['合成采购部'] },
      { ...coworker, departmentNames: [coworkerDepartment.name, '合成项目部'] },
    ])
    vi.mocked(prepareReimbursementContext).mockImplementation(async (userId) => {
      expect(serverDraft.input.items[0]?.description).toBe('切换前保存的费用说明')
      return userId ? delegatedSession : personalSession
    })
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async (request) => ({
      items: [request?.reimbursementContext ? coworkerDraft : serverDraft], total: 1,
    }))
    vi.mocked(getReimbursementDraft).mockImplementation(async (id, request) => {
      if (id === coworkerDraft.id) {
        expect(request?.reimbursementContext).toBe(delegatedSession.reimbursementContext)
        return coworkerDraft
      }
      return serverDraft
    })
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id) => id === coworkerDraft.id
      ? { draftId: coworkerDraft.id, revision: coworkerDraft.revision, items: [] }
      : { draftId: serverDraft.id, revision: serverDraft.revision, items: serverFiles })
    const { wrapper, expense, drafts } = await mountView((auth) => { auth.session = personalSession }, false, mobile)
    try {
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('为本人报销')
      expect(drafts.files).toEqual([activeFile])
      expense.items[0]!.description = '切换前保存的费用说明'
      await nextTick()
      await wrapper.get('[data-testid="select-reimbursement-employee"]').trigger('click')
      await wrapper.get('input[aria-label="员工姓名或 userId"]').setValue(coworker.name)
      await wrapper.get('.employee-search').trigger('submit')
      await flushPromises()
      const matches = wrapper.findAll('.employee-match')
      expect(matches).toHaveLength(2)
      expect(matches[0]!.text()).toContain('合成采购部')
      expect(matches[0]!.text()).toContain('synthetic-same-name')
      expect(matches[1]!.text()).toContain('合成同事部门、合成项目部')
      expect(matches[1]!.text()).toContain(coworker.userId)
      await matches[1]!.trigger('click')
      await flushPromises()
      expect(prepareReimbursementContext).toHaveBeenCalledWith(coworker.userId, expect.any(AbortSignal))
      expect(updateReimbursementDraft).toHaveBeenCalledWith(
        serverDraft.id, 1, expect.objectContaining({ items: [expect.objectContaining({ description: '切换前保存的费用说明' })] }),
        expect.anything(),
      )
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('正在为合成同事报销')
      expect(wrapper.getComponent(TravelApprovalSelectorStub).props('delegated')).toBe(true)
      expect(drafts.currentDraft?.id).toBe(coworkerDraft.id)
      expect(drafts.files).toEqual([])
      await wrapper.get('[data-testid="return-to-personal-reimbursement"]').trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('为本人报销')
      expect(wrapper.getComponent(TravelApprovalSelectorStub).props('delegated')).toBe(false)
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(drafts.files).toEqual([activeFile])
      expect(expense.items[0]?.description).toBe('切换前保存的费用说明')
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['unchanged', 'department', 'renamed', 'replaced'].map(state => ({ mobile, state }))))(
    'adopts a consistent employee workspace across department changes and rejects replacement, mobile=$mobile state=$state',
    async ({ mobile, state }) => {
      serverDraft = makeDraft({ input: canonicalNoSubsidyInput() })
      const first = { id: '300', name: '合成同事原部门' }
      const second = { id: '400', name: '合成同事新部门' }
      const targetSession = { ...delegatedSession, departments: [first, second], selectedDepartment: first }
      const targetFile = { ...activeFile, id: 'synthetic-coworker-source' }
      const initial = makeDraft({
        id: 'synthetic-coworker-current', department: first,
        input: { ...canonicalNoSubsidyInput(), items: [{ ...canonicalNoSubsidyInput().items[0]!, sourceFileId: targetFile.id }] },
        relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
      })
      const latest = {
        ...initial, revision: state === 'unchanged' ? 1 : 2,
        department: state === 'department' ? second : state === 'renamed' ? { ...first, name: '合成同事更名部门' } : first,
        workspaceRetired: state === 'replaced',
      }
      vi.mocked(listReimbursementEmployees).mockResolvedValue([coworker])
      vi.mocked(prepareReimbursementContext).mockResolvedValue(targetSession)
      vi.mocked(listWorkspaceReimbursements).mockImplementation(async request => ({
        items: [request?.reimbursementContext ? initial : serverDraft], total: 1,
      }))
      vi.mocked(getReimbursementDraft).mockImplementation(async (id, request) => {
        if (id !== initial.id) return serverDraft
        expect(request?.reimbursementContext).toBe(targetSession.reimbursementContext)
        return latest
      })
      vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id, request) => {
        if (id !== initial.id) return { draftId: id, revision: serverDraft.revision, items: serverFiles }
        expect(request?.reimbursementContext).toBe(targetSession.reimbursementContext)
        return { draftId: id, revision: latest.revision, items: [targetFile] }
      })
      const { wrapper, drafts, expense } = await mountView(auth => { auth.session = personalSession }, false, mobile)
      try {
        await selectCoworker(wrapper)
        if (state === 'replaced') {
          expect(useAuthStore().session?.user.userId).toBe(personalSession.user.userId)
          expect(drafts.currentDraft?.id).toBe(serverDraft.id)
          expect(drafts.files).toEqual(serverFiles)
          expect(wrapper.text()).toContain('目标报销已发生变化，请重新选择报销人')
        } else {
          expect(useAuthStore().session?.user.userId).toBe(coworker.userId)
          expect(drafts.currentDraft).toMatchObject({
            id: initial.id, revision: latest.revision, department: latest.department,
            input: latest.input, relatedApprovals: initial.relatedApprovals,
          })
          expect(drafts.files).toEqual([targetFile])
          expect(expense.items[0]?.sourceFileId).toBe(targetFile.id)
          expect(expense.items[0]?.description).toBe(initial.input.items[0]!.description)
          expect(wrapper.text()).not.toContain('目标报销已发生变化，请重新选择报销人')
        }
        expect(openReimbursementWorkspace).not.toHaveBeenCalled()
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(correctReimbursementDepartment).not.toHaveBeenCalled()
        expect(submitOaReimbursement).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('shows workspace loading in the title while delegation is disabled, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ input: canonicalNoSubsidyInput() })
    const workspace = deferred<Awaited<ReturnType<typeof listWorkspaceReimbursements>>>()
    vi.mocked(listWorkspaceReimbursements).mockReturnValueOnce(workspace.promise)
    const { wrapper } = await mountView((auth) => { auth.session = personalSession }, false, mobile)
    try {
      const selector = wrapper.get('[data-testid="select-reimbursement-employee"]')
      const status = wrapper.get('[data-testid="autosave-status"]')
      expect(wrapper.find('.content-card[aria-busy="true"]').exists()).toBe(true)
      expect(status.text()).toBe('加载中')
      expect(selector.attributes('disabled')).toBeDefined()
      expect(wrapper.find('.reimbursement-subject .reimbursement-switch-note').exists()).toBe(false)

      workspace.resolve({ items: [serverDraft], total: 1 })
      await flushPromises()
      expect(status.text()).toBe('已保存')
      expect(selector.attributes('disabled')).toBeUndefined()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('holds a switch during upload and keeps the original when target loading fails, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ input: canonicalNoSubsidyInput() })
    vi.mocked(listReimbursementEmployees).mockResolvedValue([coworker])
    vi.mocked(prepareReimbursementContext).mockResolvedValue(delegatedSession)
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async (request) => {
      if (request?.reimbursementContext) throw new Error('目标报销不可用')
      return { items: [serverDraft], total: 1 }
    })
    const { wrapper, drafts } = await mountView((auth) => { auth.session = personalSession }, false, mobile)
    try {
      drafts.processingFiles = true
      await nextTick()
      const delegate = wrapper.get('[data-testid="select-reimbursement-employee"]')
      expect(delegate.attributes('disabled')).toBeDefined()
      expect(delegate.text()).toBe('材料处理中')
      expect(wrapper.find('.reimbursement-subject .reimbursement-switch-note').exists()).toBe(false)
      drafts.processingFiles = false
      await nextTick()
      await selectCoworker(wrapper)
      expect(wrapper.text()).toContain('目标报销不可用')
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('为本人报销')
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(drafts.files).toEqual([activeFile])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows the autosave after materials without an extra delegation row, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ input: canonicalNoSubsidyInput() })
    const { wrapper, drafts, expense } = await mountView(auth => { auth.session = personalSession }, false, mobile)
    const save = deferred<void>()
    const persist = vi.mocked(updateReimbursementDraft).getMockImplementation()!
    vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (...args) => {
      await save.promise
      return persist(...args)
    })
    vi.useFakeTimers()
    try {
      drafts.processingFiles = true
      await nextTick()
      expect(wrapper.get('[data-testid="select-reimbursement-employee"]').text()).toBe('材料处理中')
      expense.items[0]!.description = '材料处理后更新说明'
      drafts.processingFiles = false
      await vi.advanceTimersByTimeAsync(650)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('保存中')
      expect(wrapper.find('.reimbursement-subject .reimbursement-switch-note').exists()).toBe(false)
      save.resolve()
      await flushPromises()
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    } finally { save.resolve(); wrapper.unmount() }
  })

  it.each([false, true])('shows return progress in the header and a separate failure, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ department: coworkerDepartment, input: canonicalNoSubsidyInput() })
    const returning = deferred<never>()
    vi.mocked(prepareReimbursementContext).mockReturnValueOnce(returning.promise)
    vi.mocked(fetchReadiness).mockRejectedValueOnce(new Error('合成服务失败'))
    const { wrapper } = await mountView(auth => { auth.session = delegatedSession }, false, mobile)
    try {
      const button = wrapper.get('[data-testid="return-to-personal-reimbursement"]')
      await button.trigger('click')
      expect(wrapper.get('.save-indicator').text()).toBe('切换中')
      expect(wrapper.find('.reimbursement-subject .reimbursement-switch-note').exists()).toBe(false)
      returning.reject(new Error('合成返回本人失败'))
      await flushPromises()
      const notice = mobile ? '[data-testid="mobile-workspace-notice"]' : '.reimbursement-switch-error'
      expect(wrapper.get(notice).text()).toContain('合成返回本人失败')
      expect(button.attributes('disabled')).toBeUndefined()
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('正在为合成同事报销')
      await wrapper.get(`${notice} [aria-label="收起提示"]`).trigger('click')
      if (!mobile) expect(wrapper.find(notice).exists()).toBe(false)
      const service = wrapper.get('.workspace-service-status.actionable-alert--compact')
      expect(service.text()).toContain('服务暂不可用')
      expect(service.get('button').text()).toBe('重新检查服务')
      expect(button.attributes('disabled')).toBeUndefined()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('blocks a switch when the original input cannot be saved, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ input: canonicalNoSubsidyInput() })
    vi.mocked(listReimbursementEmployees).mockResolvedValue([coworker])
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('合成保存失败'), {
      isAxiosError: true, response: { status: 422, data: { error: { message: '合成保存失败' } } },
    }))
    const { wrapper, expense, drafts } = await mountView((auth) => { auth.session = personalSession }, false, mobile)
    try {
      expense.items[0]!.description = '待保存的合成说明'
      await nextTick()
      await selectCoworker(wrapper)
      expect(wrapper.text()).toContain('合成保存失败')
      expect(prepareReimbursementContext).not.toHaveBeenCalled()
      expect(expense.items[0]?.description).toBe('待保存的合成说明')
      expect(drafts.files).toEqual([activeFile])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('preserves edits until returning from a revoked delegate is confirmed, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ id: 'revoked-delegate', department: coworkerDepartment, input: canonicalNoSubsidyInput() })
    const ownDraft = makeDraft({ id: 'own-draft', input: canonicalNoSubsidyInput() })
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async request => ({
      items: [request?.reimbursementContext === null ? ownDraft : serverDraft], total: 1,
    }))
    vi.mocked(getReimbursementDraft).mockImplementation(async id => id === ownDraft.id ? ownDraft : serverDraft)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({
      draftId: id, revision: 1, items: id === ownDraft.id ? [] : [activeFile],
    }))
    vi.mocked(prepareReimbursementContext).mockResolvedValue(personalSession)
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('合成撤权'), {
      isAxiosError: true, response: { status: 403, data: { error: { code: 'REIMBURSEMENT_DELEGATION_FORBIDDEN' } } },
    }))
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
      .mockResolvedValue('confirm' as never)
    const { wrapper, expense, drafts } = await mountView(auth => { auth.session = delegatedSession }, false, mobile)
    try {
      await nextTick()
      expense.items[0]!.description = '撤权前未保存的说明'
      await nextTick()
      const returnButton = wrapper.get('[data-testid="return-to-personal-reimbursement"]')
      await returnButton.trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(prepareReimbursementContext).not.toHaveBeenCalled()
      expect(expense.items[0]?.description).toBe('撤权前未保存的说明')
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(drafts.files).toEqual([activeFile])
      expect(wrapper.text()).toContain('代报权限已失效，请返回本人报销')
      vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('合成本人草稿读取失败'))
      await returnButton.trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(prepareReimbursementContext).toHaveBeenCalledOnce()
      expect(wrapper.text()).toContain('合成本人草稿读取失败')
      expect(expense.items[0]?.description).toBe('撤权前未保存的说明')
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(drafts.files).toEqual([activeFile])
      await returnButton.trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(3)
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      expect(prepareReimbursementContext).toHaveBeenCalledWith(null, expect.anything())
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('为本人报销')
      expect(drafts.currentDraft?.id).toBe(ownDraft.id)
      expect(serverDraft.input.items[0]?.description).toBe('机场至酒店')
    } finally { wrapper.unmount() }
  })

  it.each([
    { mobile: false, blocker: 'conflict' },
    { mobile: true, blocker: 'conflict' },
    { mobile: false, blocker: 'ocr' },
    { mobile: true, blocker: 'ocr' },
  ])('checks delegation before bypassing $blocker on return, mobile=$mobile', async ({ mobile, blocker }) => {
    serverDraft = makeDraft({ id: 'blocked-delegate', department: coworkerDepartment, input: canonicalNoSubsidyInput() })
    const ownDraft = makeDraft({ id: 'own-draft', input: canonicalNoSubsidyInput() })
    const delegatedFile = blocker === 'ocr' ? { ...activeFile, ocrStatus: 'RUNNING' as const } : activeFile
    const ownSession = blocker === 'conflict' ? {
      ...personalSession,
      departments: [...personalSession.departments, coworkerDepartment],
      selectedDepartment: null,
    } : personalSession
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async request => ({
      items: [request?.reimbursementContext === null ? ownDraft : serverDraft], total: 1,
    }))
    vi.mocked(getReimbursementDraft).mockImplementation(async id => id === ownDraft.id ? ownDraft : serverDraft)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({
      draftId: id, revision: 1, items: id === ownDraft.id ? [] : [delegatedFile],
    }))
    vi.mocked(getMe).mockResolvedValueOnce(delegatedSession)
      .mockRejectedValueOnce(Object.assign(new Error('合成撤权'), {
        isAxiosError: true,
        response: {
          status: 403, data: { error: { code: blocker === 'conflict'
            ? 'REIMBURSEMENT_CONTEXT_INVALID' : 'REIMBURSEMENT_DELEGATION_FORBIDDEN' } },
        },
      }))
    vi.mocked(prepareReimbursementContext).mockResolvedValue(ownSession)
    vi.mocked(openReimbursementWorkspace).mockResolvedValue({ selectedDepartment: ownDraft.department })
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, expense, drafts } = await mountView(auth => { auth.session = delegatedSession }, false, mobile)
    try {
      await nextTick()
      expense.items[0]!.description = '必须确认的未保存说明'
      if (blocker === 'conflict') drafts.revisionConflict = true
      await nextTick()
      const returnButton = wrapper.get('[data-testid="return-to-personal-reimbursement"]')
      await returnButton.trigger('click')
      await flushPromises()
      expect(getMe).toHaveBeenCalledWith(delegatedSession.reimbursementContext, expect.any(AbortSignal))
      expect(prepareReimbursementContext).not.toHaveBeenCalled()
      expect(confirm).not.toHaveBeenCalled()
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(expense.items[0]?.description).toBe('必须确认的未保存说明')
      await returnButton.trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('为本人报销')
      expect(drafts.currentDraft?.id).toBe(ownDraft.id)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('returns to an existing personal draft during an OA option outage, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ id: 'delegate-draft', department: coworkerDepartment, input: canonicalNoSubsidyInput() })
    const ownDraft = makeDraft({ id: 'own-draft', input: canonicalNoSubsidyInput() })
    const ownFile = { ...activeFile, id: 'own-file', name: '本人票据.png' }
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async request => ({
      items: [request?.reimbursementContext === null ? ownDraft : serverDraft], total: 1,
    }))
    vi.mocked(getReimbursementDraft).mockImplementation(async id => id === ownDraft.id ? ownDraft : serverDraft)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({
      draftId: id, revision: 1, items: id === ownDraft.id ? [ownFile] : [activeFile],
    }))
    vi.mocked(prepareReimbursementContext).mockResolvedValue(personalSession)
    vi.mocked(getOaReimbursementOptions).mockImplementation(async request => {
      if (request?.reimbursementContext === null) throw new Error('合成 OA 选项暂时不可用')
      return options
    })
    const { wrapper, drafts } = await mountView(auth => { auth.session = delegatedSession }, false, mobile)
    try {
      await wrapper.get('[data-testid="return-to-personal-reimbursement"]').trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-testid="reimbursement-subject-name"]').text()).toBe('为本人报销')
      expect(drafts.currentDraft?.id).toBe(ownDraft.id)
      expect(drafts.files).toEqual([ownFile])
      expect(drafts.reimbursementOptionsError).toBe('合成 OA 选项暂时不可用')
      expect(wrapper.get('[data-attention-target="options"]').get('.el-alert--error').text()).toContain('暂时无法读取报销表单')
      expect(wrapper.get('[data-testid="reimbursement-attention"]').element
        .closest('.attention-notice')?.classList.contains('attention-notice--warning')).toBe(false)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      await visibleButton(wrapper, '刷新表单与审批').trigger('click')
      await flushPromises()
      expect(drafts.reimbursementOptionsError).toBe('')
      expect(drafts.currentDraft?.id).toBe(ownDraft.id)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('loads categories when delegating before choosing a personal department, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ id: 'cold-delegate', department: coworkerDepartment, input: canonicalNoSubsidyInput() })
    const categories = [{ id: 'local_transport', name: '市内交通费', order: 1, manualSelectable: true }]
    vi.mocked(getExpenseCategories).mockResolvedValue(categories)
    vi.mocked(listReimbursementEmployees).mockResolvedValue([coworker])
    vi.mocked(prepareReimbursementContext).mockResolvedValue(delegatedSession)
    const { wrapper, expense, drafts } = await mountView(auth => {
      auth.session = { ...personalSession, departments: [...personalSession.departments, coworkerDepartment],
        selectedDepartment: null }
      auth.status = 'department_required'
    }, false, mobile)
    try {
      expense.categories = []
      expect(getExpenseCategories).not.toHaveBeenCalled()
      await selectCoworker(wrapper)
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(getExpenseCategories).toHaveBeenCalledOnce()
      expect(expense.manualCategories).toEqual(categories)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('accepts exact userId after DingTalk denies name search, mobile=%s', async (mobile) => {
    vi.mocked(listReimbursementEmployees).mockRejectedValueOnce(Object.assign(new Error('姓名搜索需要钉钉权限'), {
      isAxiosError: true, response: { status: 502, data: { error: { code: 'REIMBURSEMENT_EMPLOYEE_SEARCH_UNAVAILABLE' } } },
    })).mockResolvedValueOnce([coworker])
    const { wrapper } = await mountView((auth) => { auth.session = personalSession }, false, mobile)
    try {
      await wrapper.get('[data-testid="select-reimbursement-employee"]').trigger('click')
      const query = wrapper.get('input[aria-label="员工姓名或 userId"]')
      const form = wrapper.get('.employee-search')
      await query.setValue(coworker.name)
      await form.trigger('submit')
      await flushPromises()
      expect(wrapper.text()).toContain('请输入准确的员工 userId 后重试')
      await query.setValue(coworker.userId)
      await form.trigger('submit')
      await flushPromises()
      expect(listReimbursementEmployees).toHaveBeenLastCalledWith(coworker.userId, expect.any(AbortSignal))
      expect(wrapper.get('.employee-match').text()).toContain(coworker.name)
    } finally { wrapper.unmount() }
  })

  async function saveCurrent(wrapper: VueWrapper): Promise<void> {
    await wrapper.findComponent(ExpenseSummaryCardStub).props('beforePreview')!()
    await flushPromises()
  }

  it('shows the current userId unobtrusively in the page header', async () => {
    const { wrapper } = await mountView()

    expect(wrapper.find('.current-user-id').text()).toContain('synthetic-user')
    wrapper.unmount()
  })

  it('renders the /m presentation as four mobile steps while reusing the same expense editor', async () => {
    const { wrapper } = await mountView(undefined, false, true)

    expect(wrapper.find('.current-user-id').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('基础服务已就绪')
    expect(wrapper.get('.hero-links').text()).toContain('系统设置')
    expect(wrapper.get('.hero-links a').attributes('data-to')).toBe('/m/settings')
    expect(wrapper.findAll('.mobile-step-nav button').map((button) => button.text())).toEqual([
      '1关联审批', '2范围补助', '3费用材料', '4核对提交',
    ])
    expect(wrapper.get('[data-testid="mobile-approval-step"]').isVisible()).toBe(true)
    expect(wrapper.get('[data-testid="expense-items"]').attributes('data-mobile')).toBe('true')
    expect(wrapper.findComponent(TravelApprovalSelectorStub).props('mobile')).toBe(true)
    expect(wrapper.findComponent(TripSubsidyCardStub).props('mobile')).toBe(true)

    await wrapper.findAll('.mobile-step-nav button')[2]!.trigger('click')

    expect(wrapper.get('[data-testid="mobile-approval-step"]').isVisible()).toBe(false)
    expect(wrapper.get('[data-testid="mobile-material-step"]').isVisible()).toBe(true)
    expect(wrapper.find('.mobile-step-footer').text()).toContain('¥44.89')
    wrapper.unmount()
  })

  it('switches all four mobile steps without forcing the heading to the top', async () => {
    const { wrapper } = await mountView(undefined, false, true)
    const scrollIntoView = vi.fn()
    for (const heading of wrapper.findAll('.mobile-step-heading')) {
      Object.defineProperty(heading.element, 'scrollIntoView', { value: scrollIntoView })
    }
    const buttons = wrapper.findAll('.mobile-step-nav button')
    for (const index of [1, 2, 3, 0, 0]) {
      await buttons[index]!.trigger('click')
      await flushPromises()
      expect(buttons[index]!.attributes('aria-current')).toBe('step')
      expect(wrapper.get(`#reimbursement-step-${index}`).isVisible()).toBe(true)
      expect(scrollIntoView).not.toHaveBeenCalled()
    }
    await buttons[1]!.trigger('click')
    await visibleButton(wrapper, '下一步：费用材料').trigger('click')
    expect(buttons[2]!.attributes('aria-current')).toBe('step')
    await visibleButton(wrapper, '上一步').trigger('click')
    expect(buttons[1]!.attributes('aria-current')).toBe('step')
    expect(scrollIntoView).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('reserves the measured height of the fixed mobile footer', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ height: 128 } as DOMRect)
    const { wrapper } = await mountView(undefined, false, true)

    expect(wrapper.get('.page-shell--mobile').attributes('style')).toContain('--mobile-footer-height: 128px')
    expect(wrapper.get('.mobile-step-footer-dock').find('.mobile-step-footer').exists()).toBe(true)
    wrapper.unmount()
  })

  it.each(['success', 'failure'] as const)('clears slow uploaded files without autosaving deleted references (%s)', async (outcome) => {
    vi.useFakeTimers()
    serverFiles = [activeFile, { ...activeFile, id: 'file-2', name: '第二张发票.pdf' }]
    serverDraft.input.items.push({ ...baseInput.items[0]!, sourceFileId: 'file-2' })
    const lastDeletion = deferred<void>()
    const invalidReferences: string[] = []
    const errorMessage = '费用明细引用的票据文件无效，请刷新后重试'
    vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, input) => {
      const live = new Set(serverFiles.map((file) => file.id))
      const references = [...input.items.flatMap((item) => [item.sourceFileId,
        ...(item.itineraryFileIds ?? []), ...(item.paymentProofFileIds ?? [])]), ...(input.dismissedOcrFileIds ?? [])]
      const missing = references.filter((id): id is string => Boolean(id) && !live.has(id!))
      if (missing.length) {
        invalidReferences.push(...missing)
        throw new Error(errorMessage)
      }
      serverDraft = { ...serverDraft, revision: revision + 1, input: structuredClone(input) }
      return serverDraft
    })
    vi.mocked(clearReimbursementDraftFiles).mockImplementation(async (draftId, revision) => {
      serverFiles = serverFiles.filter((file) => file.id === 'file-2').map((file) => ({ ...file, status: 'DELETING' }))
      serverDraft = { ...serverDraft, revision: revision + 1, input: {
        ...serverDraft.input, items: [],
      } }
      await lastDeletion.promise
      serverFiles = []
      return { draftId, deletedFileIds: ['file-1', 'file-2'], revision: revision + 1 }
    })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue({} as never)
    const { wrapper, drafts, expense } = await mountView(undefined, true)
    try {
      await visibleButton(wrapper, '清空文件').trigger('click')
      await flushPromises()
      expect(clearReimbursementDraftFiles).toHaveBeenCalledOnce()
      expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
      expect(drafts.processingFiles).toBe(true)
      // The save timer fires while the last DELETE still owns the mutation queue.
      await vi.advanceTimersByTimeAsync(650)
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      await expect(saveCurrent(wrapper)).rejects.toThrow('请等待材料处理完成')
      if (outcome === 'success') lastDeletion.resolve()
      else lastDeletion.reject(new Error('删除连接中断'))
      await flushPromises()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(drafts.files.map((file) => file.id)).toEqual(outcome === 'success' ? [] : ['file-2'])
      expect(expense.items).toEqual([])
      expect(invalidReferences).toEqual([])
      expect(drafts.mutationError).toBe('')
      expect(wrapper.text()).not.toContain(errorMessage)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    } finally { lastDeletion.resolve(); wrapper.unmount() }
  })

  it.each(['mock_required', 'department_required'] as const)(
    'does not calculate before authentication and department selection (%s), then calculates after login',
    async (status) => {
      vi.useFakeTimers()
      const { wrapper, expense } = await mountView((auth) => {
        auth.status = status
        if (status === 'mock_required') auth.session = null
        else auth.session!.selectedDepartment = null
      })
      expense.reset()
      await nextTick()
      await vi.advanceTimersByTimeAsync(300)
      expect(calculateTotals).not.toHaveBeenCalled()
      const auth = useAuthStore()
      auth.session = {
        user: { userId: 'synthetic-user', name: '测试用户' },
        departments: [{ id: '100', name: '测试部门' }],
        selectedDepartment: { id: '100', name: '测试部门' },
        isAdmin: true, csrfToken: 'new-csrf',
      }
      auth.status = 'authenticated'
      await flushPromises()
      await vi.advanceTimersByTimeAsync(300)
      expect(calculateTotals).toHaveBeenCalledOnce()
      wrapper.unmount()
    },
  )

  it.each([false, true])(
    'derives a multi-department user scope from the selected travel approval without showing a submission-stage state (mobile=%s)',
    async (mobile) => {
    const businessDepartment = { id: '200', name: '示例业务部门' }
    serverDraft = { ...serverDraft, department: businessDepartment, relatedApprovals: [linkedApproval] }
    const { wrapper } = await mountView((auth) => {
      auth.status = 'department_required'
      auth.session!.selectedDepartment = null
      auth.session!.departments = [
        { id: '100', name: '示例管理部门' },
        businessDepartment,
      ]
    }, false, mobile)
    const departmentResolution = deferred<Awaited<ReturnType<typeof selectDepartmentFromTravelApproval>>>()
    vi.mocked(selectDepartmentFromTravelApproval).mockReturnValue(departmentResolution.promise)
    const resolvedDepartment = {
      selectedDepartment: businessDepartment,
      reservedDraftId: serverDraft.id,
      selectionRequired: false,
      departments: [
        { id: '100', name: '示例管理部门' },
        businessDepartment,
      ],
    }

    expect(wrapper.text()).not.toContain('选择本次报销部门')
    expect(wrapper.text()).not.toContain('确认部门')
    const headerActions = () => wrapper.get('.hero-links').findAll('button').map(button => button.text())
    expect(headerActions()).toEqual(['报销记录', '新开一笔'])
    const selector = wrapper.findComponent(TravelApprovalSelectorStub)
    expect(selector.props('single')).toBe(true)
    selector.vm.$emit('update:modelValue', [selection])
    await nextTick()
    await vi.waitFor(() => expect(selectDepartmentFromTravelApproval).toHaveBeenCalledOnce())

    expect(selector.props('busy')).toBe(true)
    expect(selector.props('readonly')).toBe(false)

    departmentResolution.resolve(resolvedDepartment)
    await flushPromises()

    expect(selectDepartmentFromTravelApproval).toHaveBeenCalledWith(selection, undefined, false, undefined, true)
    expect(useAuthStore().session?.selectedDepartment).toEqual({
      id: '200', name: '示例业务部门',
    })
    expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
    expect(headerActions()).toEqual(['报销记录', '新开一笔'])
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
      .mockRejectedValueOnce('cancel')
      .mockResolvedValueOnce(undefined as never)
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledWith(expect.any(String), '新开一笔报销', expect.anything())
    expect(wrapper.find('[data-testid="reimbursement-department-gate"]').exists()).toBe(false)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(useReimbursementDraftStore().currentDraft?.id).toBe('draft-created')
    expect(wrapper.findComponent(TravelApprovalSelectorStub).props('modelValue')).toEqual([])
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()
    expect(correctReimbursementDepartment).toHaveBeenLastCalledWith(
      'draft-created', expect.any(Number), undefined, selection,
    )
    expect(confirm).toHaveBeenCalledTimes(2)
    await visibleButton(wrapper, '报销记录').trigger('click')
    await flushPromises()
    expect(listReimbursementSubmissionHistory).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
    })
    wrapper.unmount()
    },
  )

  it.each([false, true].flatMap(mobile => [false, true].map(removed => ({ mobile, removed }))))(
    'adopts the authoritative first travel draft without resaving approvals, mobile=$mobile removed=$removed',
    async ({ mobile, removed }) => {
    const department = { id: '200', name: '示例业务部门' }
    vi.mocked(listWorkspaceReimbursements).mockResolvedValueOnce({ items: [], total: 0 })
    const { wrapper, drafts } = await mountView(auth => {
      auth.status = 'department_required'
      auth.session!.selectedDepartment = null
      auth.session!.departments = [{ id: '100', name: '测试部门' }, department]
    }, false, mobile)
    try {
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      vi.mocked(selectDepartmentFromTravelApproval).mockImplementationOnce(async () => {
        serverDraft = makeDraft({
          department, revision: removed ? 2 : 1,
          relatedApprovals: removed ? [] : [{ ...linkedApproval, processInstanceId: selection.processInstanceId }],
        })
        return {
          selectedDepartment: department, selectionRequired: false, reservedDraftId: serverDraft.id,
          departments: [{ id: '100', name: '测试部门' }, department],
        }
      })
      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(selectDepartmentFromTravelApproval).toHaveBeenCalledExactlyOnceWith(selection, undefined, false, undefined, true)
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(drafts.currentDraft?.relatedApprovals.map(approval => approval.processInstanceId))
        .toEqual(removed ? [] : [selection.processInstanceId])
      expect(getOaReimbursementOptions).toHaveBeenLastCalledWith({
        reuseRecent: true, signal: expect.any(AbortSignal),
      })
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile =>
    ['REIMBURSEMENT_CURRENT_EXISTS', 'REIMBURSEMENT_DEPARTMENT_CORRECTION_REQUIRED', 'lost-response', 'read-error']
      .map(scenario => ({ mobile, scenario })),
  ))('recovers the current draft through reads after first travel selection, mobile=$mobile scenario=$scenario', async ({ mobile, scenario }) => {
    const department = { id: '200', name: '示例业务部门' }
    const { wrapper, drafts } = await mountView(auth => {
      auth.status = 'department_required'
      auth.session!.selectedDepartment = null
      auth.session!.departments = [{ id: '100', name: '测试部门' }, department]
    }, false, mobile)
    try {
      serverDraft = makeDraft({ department, id: 'existing-travel', revision: 2, relatedApprovals: [] })
      const uncertain = scenario === 'lost-response' || scenario === 'read-error'
      vi.mocked(selectDepartmentFromTravelApproval).mockRejectedValueOnce(
        uncertain ? new Error('合成响应丢失') : {
          isAxiosError: true, response: { status: 409, data: { error: { code: scenario, message: '已有当前报销' } } },
        },
      )
      if (scenario === 'read-error') {
        vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('合成读取失败'))
      }
      vi.mocked(listWorkspaceReimbursements).mockResolvedValueOnce({ items: [serverDraft], total: 1 })
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      if (scenario === 'read-error') {
        expect(wrapper.getComponent(TravelApprovalSelectorStub).props('busy')).toBe(true)
        await visibleButton(wrapper, '重新加载报销').trigger('click')
        await flushPromises()
      }
      expect(openReimbursementWorkspace).toHaveBeenCalledOnce()
      expect(drafts.currentDraft).toMatchObject({ id: 'existing-travel', revision: 2, relatedApprovals: [] })
      expect(selectDepartmentFromTravelApproval).toHaveBeenCalledOnce()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])(
    'asks for a filtered current department when the approval department is historical (mobile=%s)',
    async (mobile) => {
      const { wrapper } = await mountView((auth) => {
        auth.status = 'department_required'
        auth.session!.selectedDepartment = null
        auth.session!.departments = [
          { id: 'other', name: '其他临时部门' },
          { id: '100', name: '示例管理部门' },
          { id: '300', name: '示例管理部门' },
          { id: '400', name: '产品开发部' },
        ]
      }, false, mobile)
      vi.mocked(selectDepartmentFromTravelApproval).mockImplementation(
        async (_selection, selectedDepartmentId) => selectedDepartmentId
          ? {
              selectedDepartment: { id: '400', name: '产品开发部' },
              reservedDraftId: serverDraft.id,
              selectionRequired: false,
              departments: [
                { id: '100', name: '示例管理部门' },
                { id: '400', name: '产品开发部' },
              ],
            }
          : {
              selectedDepartment: null,
              selectionRequired: true,
              departments: [
                { id: 'other', name: '其他临时部门' },
                { id: '100', name: '示例管理部门' },
                { id: '300', name: '示例管理部门' },
                { id: '400', name: '产品开发部' },
              ],
            },
      )

      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit(
        'update:modelValue',
        [selection],
      )
      await flushPromises()

      const dialog = wrapper.findAllComponents({ name: 'ElDialog' }).find(
        (component) => component.props('title') === '确认本次报销部门',
      )!
      expect(dialog.props('modelValue')).toBe(true)
      expect(wrapper.findAllComponents({ name: 'ElOption' }).map(
        (option) => option.props('label'),
      )).toEqual(['示例管理部门', '产品开发部'])
      wrapper.findComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', '400')
      await nextTick()
      serverDraft = { ...serverDraft, department: { id: '400', name: '产品开发部' },
        relatedApprovals: [linkedApproval] }
      await visibleButton(wrapper, '确认部门').trigger('click')
      await flushPromises()

      expect(selectDepartmentFromTravelApproval).toHaveBeenNthCalledWith(
        1,
        selection,
        undefined,
        false,
        undefined,
        true,
      )
      expect(selectDepartmentFromTravelApproval).toHaveBeenNthCalledWith(
        2,
        selection,
        '400',
        false,
        undefined,
        true,
      )
      expect(useAuthStore().session?.selectedDepartment).toEqual({
        id: '400',
        name: '产品开发部',
      })
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
      wrapper.unmount()
    },
  )

  it.each([false, true])('verifies the travel approval before correcting the current department, mobile=%s', async mobile => {
    const target = { id: '200', name: '第二部门' }
    const { wrapper, drafts, expense } = await mountView(auth => { auth.session!.departments.push(target) }, false, mobile)
    const pending = deferred<Awaited<ReturnType<typeof correctReimbursementDepartment>>>()
    vi.mocked(correctReimbursementDepartment).mockReturnValueOnce(pending.promise)
    try {
      const before = JSON.parse(JSON.stringify(drafts.files))
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(correctReimbursementDepartment).toHaveBeenCalledWith('draft-1', expect.any(Number), undefined, selection)
      expect(useAuthStore().session?.selectedDepartment?.id).toBe('100')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      serverDraft = { ...serverDraft, revision: 2, department: target, relatedApprovals: [linkedApproval] }
      pending.resolve({ draft: serverDraft, selectedDepartment: target }); await flushPromises()
      expect(useAuthStore().session?.selectedDepartment).toEqual(target)
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(drafts.files).toEqual(before)
      expect(expense.items).toHaveLength(1)
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
      expect(selectDepartmentFromTravelApproval).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it('cancels a pending calculation when authentication ends', async () => {
    vi.useFakeTimers()
    const { wrapper, expense } = await mountView()
    await vi.advanceTimersByTimeAsync(300)
    vi.mocked(calculateTotals).mockClear()
    expense.items[0]!.amount = '45.00'
    await nextTick()
    useAuthStore().session = null
    useAuthStore().status = 'unauthorized'
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    expect(calculateTotals).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).flatMap(kind => ['remove', 'retry'].map(resolution => ({ mobile, kind, resolution })))))(
    'blocks incomplete local uploads until $resolution without losing existing material, mobile=$mobile kind=$kind', async ({ mobile, kind, resolution }) => {
      const proof = { ...activeFile, id: 'existing-payment', name: '已有付款凭证.pdf', role: 'ATTACHMENT_ONLY' as const, attachmentKind: 'payment_proof' as const, ocrStatus: 'NOT_REQUESTED' as const }
      const input = canonicalNoSubsidyInput()
      input.accountingSourceVerified = true
      input.items[0]!.amount = '600.00'; input.items[0]!.paymentProofFileIds = [proof.id]
      serverDraft = makeDraft({ kind, input, relatedApprovals: kind === 'travel' ? [linkedApproval] : [], relatedApprovalCount: kind === 'travel' ? 1 : 0,
        totals: { expenseTotal: '600.00', subsidyTotal: '0.00', totalAmount: '600.00', receiptCount: 1, uppercaseAmount: '陆佰元整', subsidy: null } })
      serverFiles = [activeFile, proof]
      vi.mocked(calculateTotals).mockResolvedValue(serverDraft.totals)
      vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('合成补传网络失败'))
      if (kind === 'general') {
        serverDraft.input.items[0]!.subjectValue = 'synthetic-local'
        vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [], subjectOptions: [
          { value: 'synthetic-local', label: '交通费', categoryId: 'local_transport', key: null },
        ] })
      }
      vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, value) => {
        serverDraft = { ...serverDraft, revision: revision + 1, input: { ...structuredClone(value), ...(kind === 'travel' ? { accountingSourceVerified: true } : {}) } }
        return serverDraft
      })
      const { wrapper, drafts, router } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = kind }, true, mobile)
      try {
        await wrapper.findAll('button').find(button => button.text() === '关联付款凭证')!.trigger('click')
        await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
        const fileInput = wrapper.get<HTMLInputElement>('[data-testid="durable-payment-proof-input"]')
        Object.defineProperty(fileInput.element, 'files', { configurable: true, value: [new File(['synthetic'], '待重试付款.pdf', { type: 'application/pdf' })] })
        await fileInput.trigger('change'); await flushPromises()
        await wrapper.get('.material-association-footer .el-button:not(.el-button--primary)').trigger('click')
        await openReviewStep(wrapper, mobile); await flushPromises()
        expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('尚未上传成功')
        expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
        await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
        expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled(); expect(submitOaReimbursement).not.toHaveBeenCalled()
        expect(wrapper.get('[data-testid="local-upload-failure"]').text()).toContain('去处理失败文件')
        const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); expect(event.defaultPrevented).toBe(true)
        await router.push(mobile ? '/m/settings' : '/admin/settings'); expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
        await visibleButton(wrapper, '去处理失败文件').trigger('click'); await flushPromises()
        const row = wrapper.findAll('[data-testid="batch-file"]').find(entry => entry.text().includes('待重试付款.pdf'))!
        if (resolution === 'remove') await row.findAll('button').find(button => button.text() === '移除')!.trigger('click')
        else {
          vi.mocked(uploadReimbursementDraftFile).mockImplementationOnce(async (id, revision) => {
            serverDraft = { ...serverDraft, revision: revision + 1 }
            const file = { ...proof, id: 'retried-payment', name: '待重试付款.pdf' }; serverFiles = [...serverFiles, file]
            return { draftId: id, revision: revision + 1, file }
          })
          await row.findAll('button').find(button => button.text() === '重试上传')!.trigger('click'); await flushPromises()
          expect(serverDraft.input.items[0]?.paymentProofFileIds).toEqual([proof.id])
          await selectPaymentProofs(wrapper, [proof.id, 'retried-payment'])
          await vi.waitFor(() => expect(serverDraft.input.items[0]?.paymentProofFileIds).toEqual([proof.id, 'retried-payment']))
        }
        await openReviewStep(wrapper, mobile)
        await vi.waitFor(() => expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe(''))
        expect(drafts.files.some(file => file.id === proof.id)).toBe(true)
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled(); expect(submitOaReimbursement).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    })

  it.each([false, true].flatMap(mobile => [
    { category: 'office' as const, amount: '500.01', transportType: 'other' as const },
    { category: 'lodging' as const, amount: '50.00', transportType: 'other' as const },
    { category: 'local_transport' as const, amount: '50.00', transportType: 'ride_hailing' as const },
  ].map(item => ({ ...item, mobile }))))(
    'allows ordinary Excel preview with missing $category evidence while protecting submission and unlinked materials, mobile=$mobile',
    async ({ mobile, category, amount, transportType }) => {
      serverDraft = makeDraft({ kind: 'general', input: { ...baseInput, items: [{
        category, subjectValue: 'synthetic-subject', date: '2026-09-01', displayDate: '9月1日',
        description: '费用字段完整但证明待补', amount, receiptCount: 1, transportType,
        requiresItinerary: transportType === 'ride_hailing',
      }] } })
      serverFiles = [{ ...activeFile, role: 'ATTACHMENT_ONLY', attachmentKind: 'other' }]
      vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [], subjectOptions: [
        { value: 'synthetic-subject', label: '合成科目', key: null, categoryId: category },
      ] })
      const { wrapper, drafts } = await mountView(() => { useReimbursementDraftStore().reimbursementKind = 'general' }, false, mobile)
      try {
        await openReviewStep(wrapper, mobile)
        expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('')
        expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
        expect(submitOaReimbursement).not.toHaveBeenCalled()
        drafts.files[0]!.attachmentKind = 'payment_proof'
        await flushPromises()
        expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('待关联材料')
      } finally { wrapper.unmount() }
    })

  it.each([false, true])('keeps editing and preview available while the OA worker is disabled, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, expense } = await mountView(() => {
      useReimbursementSubmissionStore().oaSubmissionEnabled = false
    }, false, mobile)
    try {
      const status = wrapper.get('.submission-status.actionable-alert')
      expect(status.text()).toContain('OA 提交服务未开启，可继续填写')
      expect(status.find('.el-alert__icon').exists()).toBe(true)
      expect(status.element.closest('[data-testid="mobile-review-step"]')).toBeTruthy()
      expect(status.isVisible()).toBe(!mobile)
      await openReviewStep(wrapper, mobile)
      await flushPromises()
      expect(status.isVisible()).toBe(true)
      expect(wrapper.text()).not.toContain('基础服务已就绪')
      expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('')
      expense.items[0]!.amount = '46.00'
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(updateReimbursementDraft).toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      const refresh = visibleButton(wrapper, '刷新服务状态')
      const refreshButton = refresh.element as HTMLButtonElement
      refreshButton.focus()
      vi.mocked(getPublicConfig).mockRejectedValueOnce(new Error('读取 OA 服务状态超时'))
      await refresh.trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-testid="oa-service-refresh-error"]').text()).toContain('读取 OA 服务状态超时')
      expect(status.text()).toContain('OA 提交服务未开启')
      expect(document.activeElement).toBe(refreshButton)
      const submit = visibleButton(wrapper, '提交 OA').element
      if (mobile) {
        const footer = wrapper.get('.mobile-step-footer-dock').element
        vi.spyOn(footer, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 400, 320, 160))
      }
      vi.spyOn(submit, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, mobile ? 440 : 100, 100, 32))
      await refresh.trigger('click')
      await flushPromises()
      expect(getPublicConfig).toHaveBeenCalledTimes(2)
      expect(wrapper.find('[data-testid="oa-service-refresh-error"]').exists()).toBe(false)
      expect(wrapper.find('.submission-status.actionable-alert').exists()).toBe(false)
      expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeUndefined()
      expect(document.activeElement).toBe(submit)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps the OA service notice with a tracked submission, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult())
    const { wrapper } = await mountView(() => {
      useReimbursementSubmissionStore().oaSubmissionEnabled = false
    }, false, mobile)
    try {
      const status = wrapper.get('[data-testid="oa-service-notice"]')
      expect(status.isVisible()).toBe(true)
      expect(status.element.closest('[data-testid="mobile-review-step"]')).toBeNull()
      expect(status.text()).toContain('请保留本次提交并稍后核对')
      expect(wrapper.get('[data-testid="submission-status"]').isVisible()).toBe(true)
    } finally { wrapper.unmount() }
  })

  it('shows a per-expense material checklist and keeps preview/editing available until proofs are attached', async () => {
    const { wrapper, expense, drafts } = await mountView()
    expense.items[0]!.amount = '600.00'
    await nextTick()
    expect(wrapper.get('[data-testid="material-checklist"]').text()).toContain('还有 1 笔费用需补材料')
    expect(wrapper.get('[data-testid="material-checklist"]').text()).toContain('付款凭证')
    expect(visibleButton(wrapper, '去补齐').exists()).toBe(true)
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('')
    drafts.files.push({ ...activeFile, id: 'payment-1', role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof', status: 'WRITING' })
    expense.items[0]!.paymentProofFileIds = ['payment-1']
    await nextTick()
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
    drafts.files[1]!.status = 'ACTIVE'
    await nextTick()
    expect(wrapper.find('[data-testid="material-checklist"]').exists()).toBe(false)
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeUndefined()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('blocks preview and submission for unconfirmed material purposes, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    await openReviewStep(wrapper, mobile)
    drafts.files.push({ ...activeFile, id: 'unknown-1', role: 'ATTACHMENT_ONLY', attachmentKind: 'other',
      materialClassification: { status: 'needs_confirmation', kind: 'unknown', reason: '请确认用途', pageCount: 1 } })
    await nextTick()
    expect(wrapper.get('[data-testid="material-checklist"]').text()).toContain('1 份材料待处理，处理后才能预览报销单或提交 OA。')
    expect(wrapper.get('[data-testid="material-checklist"]').text()).toContain('材料用途待确认')
    expect(wrapper.get('[data-testid="material-checklist"]').text()).not.toContain('请先处理上面列出的材料，再提交 OA。')
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('请先处理全部待确认或未完成的材料')
    expect(expense.items).toHaveLength(1)
    drafts.files[1]!.materialClassification!.status = 'confirmed'
    await nextTick()
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1000)
    await flushPromises()
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('')
    wrapper.unmount()
  })

  it.each([false, true])('blocks preview and submission for a terminal OCR source with no disposition, mobile=%s', async (mobile) => {
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    await openReviewStep(wrapper, mobile)
    drafts.files.push({
      ...activeFile,
      id: 'unresolved-1',
      name: '待处理票据.pdf',
      ocrStatus: 'FAILED',
    })
    await nextTick()

    const checklist = wrapper.get('[data-testid="material-checklist"]')
    expect(checklist.text()).toContain('1 份材料待处理，处理后才能预览报销单或提交 OA。')
    expect(checklist.text()).toContain('待处理票据.pdf')
    expect(checklist.text()).toContain('票据尚未加入费用明细')
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('请先处理全部待确认或未完成的材料')
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => [
    ['itinerary', 'itineraryFileIds'], ['payment_proof', 'paymentProofFileIds'], ['hotel_bill', 'hotelBillFileIds'],
  ].map(([kind, field]) => ({ mobile, kind, field }))))('blocks unassociated $kind for preview and submit until associated (mobile=$mobile)', async ({ mobile, kind, field }) => {
    vi.useFakeTimers()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile, true)
    await openReviewStep(wrapper, mobile)
    drafts.files.push({ ...activeFile, id: 'unlinked-proof', role: 'ATTACHMENT_ONLY',
      attachmentKind: kind as 'itinerary' | 'payment_proof' | 'hotel_bill' })
    await nextTick()
    const checklist = wrapper.get('[data-testid="material-checklist"]')
    expect(checklist.get('.el-alert--warning').text()).toContain('尚未关联费用')
    const excel = wrapper.get<HTMLButtonElement>(`[data-testid="${mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'}"]`)
    expect(excel.attributes('disabled')).toBeDefined()
    const descriptionId = excel.attributes('aria-describedby')
    expect(descriptionId).toBeTruthy()
    expect(checklist.get(`[id="${descriptionId}"]`).text()).toContain('处理后才能预览报销单')
    expect(wrapper.find('.excel-download-action .field-error').exists()).toBe(false)
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeDefined()
    Object.assign(expense.items[0]!, { [field!]: ['unlinked-proof'] })
    await vi.advanceTimersByTimeAsync(1000)
    await flushPromises()
    expect(wrapper.find('[data-testid="material-checklist"]').exists()).toBe(false)
    expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeUndefined()
    expect(excel.attributes('disabled')).toBeUndefined()
    expect(excel.attributes('aria-describedby')).toBeUndefined()
    wrapper.unmount()
  })

  it('restores queued work without polling a disabled worker and refreshes safely after service recovery', async () => {
    vi.useFakeTimers()
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult())
    vi.mocked(getOaReimbursementSubmission).mockResolvedValue(submissionResult())
    const { wrapper } = await mountView(() => {
      useReimbursementSubmissionStore().oaSubmissionEnabled = false
    })
    expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('等待 OA 提交服务开启，尚未发起审批')
    expect(wrapper.find('[data-testid="autosave-status"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="workspace-status"]').text()).toBe('已锁定')
    expect(wrapper.text()).not.toContain('返回报销')
    expect(wrapper.text()).not.toContain('重新填写')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(getOaReimbursementSubmission).not.toHaveBeenCalled()
    await visibleButton(wrapper, '刷新提交进度').trigger('click')
    await flushPromises()
    expect(getPublicConfig).toHaveBeenCalledOnce()
    expect(getOaReimbursementSubmission).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(getOaReimbursementSubmission).toHaveBeenCalledTimes(2)
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('loads DingTalk budget choices and restores one form without project or draft management', async () => {
    const { wrapper, expense, drafts } = await mountView()
    expect(getOaReimbursementOptions).toHaveBeenCalledOnce()
    expect(drafts.reimbursementOptions).toEqual(options)
    expect(expense.manualProjectText).toBe('DEMO-001 · 示例项目')
    expect(expense.items).toHaveLength(1)
    expect(wrapper.get('[data-testid="derived-accounting-summary"]').findAll('dt').map(label => label.text())).toContain('预算代码')
    expect(wrapper.text()).not.toContain('草稿')
    expect(wrapper.text()).not.toContain('内部项目')
    expect(wrapper.text()).not.toContain('项目管理')
    const basics = wrapper.get('[data-testid="reimbursement-basics-card"]')
    expect(basics.text()).toContain('北京分公司')
    expect(basics.text()).toContain('DEMO-001 · 示例项目')
    expect(wrapper.findAllComponents({ name: 'ElSelect' })).toHaveLength(0)
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => [false, true].map(optionsFirst => ({ mobile, optionsFirst }))))(
    'queries first-entry approvals once after workspace and options are ready, mobile=$mobile optionsFirst=$optionsFirst',
    async ({ mobile, optionsFirst }) => {
      const optionsRead = deferred<typeof options>()
      const workspaceRead = deferred<{ items: []; total: number }>()
      const result: OaTravelApprovalList = {
        templateConfigVersion: 12, reimbursementOptions: options, queryWindow: selection.queryWindow,
        items: [{ ...linkedApproval, profileDisplayName: '合成出差', createdAt: '2026-09-01T08:00:00Z', finishedAt: '2026-09-01T09:00:00Z',
          travelTypeOption: { value: 'business', label: '出差', key: null },
          companyOption: { value: '北京', label: '北京分公司', key: null },
          budgetCodeOption: { value: 'DEMO-001', label: '示例项目', key: null } }],
      }
      vi.mocked(getOaReimbursementOptions).mockReturnValueOnce(optionsRead.promise)
      vi.mocked(listWorkspaceReimbursements).mockReturnValueOnce(workspaceRead.promise)
      vi.mocked(listOaTravelApprovals).mockResolvedValue(result)
      const { wrapper, drafts } = await mountView(auth => {
        auth.session!.selectedDepartment = null
        auth.status = 'department_required'
      }, false, mobile, false, true)
      try {
        expect(listOaTravelApprovals).not.toHaveBeenCalled()
        expect(wrapper.find('[aria-label="正在恢复当前报销"]').exists()).toBe(true)
        if (optionsFirst) optionsRead.resolve(options)
        else workspaceRead.resolve({ items: [], total: 0 })
        await flushPromises()
        expect(listOaTravelApprovals).not.toHaveBeenCalled()
        if (optionsFirst) workspaceRead.resolve({ items: [], total: 0 })
        else optionsRead.resolve(options)
        await flushPromises()
        expect(listOaTravelApprovals).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ reuseRecentOptions: true }),
        )
        const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
        expect(gate.text()).toContain(linkedApproval.title)
        expect(gate.text()).not.toContain('当前查询范围内没有')
        expect(drafts.travelApprovals.map(a => a.processInstanceId)).toEqual([linkedApproval.processInstanceId])
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => ['workspace', 'options'].map(failedRead => ({ mobile, failedRead }))))(
    'retries first-entry initialization before querying approvals, mobile=$mobile failedRead=$failedRead',
    async ({ mobile, failedRead }) => {
      const message = '合成初始化失败，请重试'
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
      if (failedRead === 'workspace') vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error(message))
      else vi.mocked(getOaReimbursementOptions).mockRejectedValueOnce(new Error(message))
      const { wrapper } = await mountView(auth => {
        auth.session!.selectedDepartment = null
        auth.status = 'department_required'
      }, false, mobile, false, true)
      try {
        const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
        expect(gate.text()).toContain(message)
        expect(listOaTravelApprovals).not.toHaveBeenCalled()
        await gate.get('.workspace-alert button').trigger('click')
        await flushPromises()
        expect(listOaTravelApprovals).toHaveBeenCalledTimes(1)
        expect(gate.text()).not.toContain(message)
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('silently updates queried budgets while retaining unsaved expenses, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ input: canonicalNoSubsidyInput() })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      expense.items[0]!.description = '本页尚未保存的合成说明'
      const latest = {
        ...structuredClone(options),
        budgetCodeOptions: [{ value: 'DEMO-001', label: 'DEMO-001 · 更新后的预算名称', key: null }],
      }
      vi.mocked(listOaTravelApprovals).mockResolvedValueOnce({
        templateConfigVersion: 12, queryWindow: selection.queryWindow, items: [],
        reimbursementOptions: latest,
      })
      const id = drafts.currentDraft!.id
      await drafts.loadTravelApprovals()
      await nextTick()
      expect(wrapper.get('[data-testid="reimbursement-basics-card"]').text()).toContain('更新后的预算名称')
      expect(expense.items[0]!.description).toBe('本页尚未保存的合成说明')
      expect(drafts.currentDraft!.id).toBe(id)
      expect(drafts.files).toEqual([activeFile])
      expect(wrapper.text()).not.toContain('请前往系统设置确认 OA 表单')
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('refreshes options once when returning to the foreground and stops after leaving, mobile=%s', async (mobile) => {
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    const initialCalls = vi.mocked(getOaReimbursementOptions).mock.calls.length
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    try {
      const latest = { ...structuredClone(options), budgetCodeOptions: [{ value: 'DEMO-001', label: '返回前台后的预算名称', key: null }] }
      vi.mocked(getOaReimbursementOptions).mockResolvedValue(latest)
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      await flushPromises()
      expect(getOaReimbursementOptions).toHaveBeenCalledTimes(initialCalls + 1)
      expect(getOaReimbursementOptions).toHaveBeenLastCalledWith({
        background: true, signal: expect.any(AbortSignal),
      })
      expect(drafts.reimbursementOptions).toEqual(latest)
      expect(expense.items).toHaveLength(1)
      wrapper.unmount()
      window.dispatchEvent(new Event('focus'))
      await flushPromises()
      expect(getOaReimbursementOptions).toHaveBeenCalledTimes(initialCalls + 1)
    } finally {
      if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
      else Reflect.deleteProperty(document, 'visibilityState')
    }
  })

  it.each([false, true])('keeps the form editable when foreground option sync hits the API quota, mobile=%s', async (mobile) => {
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    const initialCalls = vi.mocked(getOaReimbursementOptions).mock.calls.length
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    vi.mocked(getOaReimbursementOptions).mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 503, data: { error: {
        code: 'DINGTALK_API_QUOTA_EXCEEDED', message: '钉钉企业 API 调用额度已达上限',
      } } },
    })
    try {
      window.dispatchEvent(new Event('focus'))
      await flushPromises()

      expect(getOaReimbursementOptions).toHaveBeenCalledTimes(initialCalls + 1)
      expect(drafts.reimbursementOptions).toEqual(options)
      expect(wrapper.getComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(expense.items).toHaveLength(1)
    } finally {
      wrapper.unmount()
      if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
      else Reflect.deleteProperty(document, 'visibilityState')
    }
  })

  it.each([false, true])('keeps ordinary expenses when a budget changes and prompts only if it disappears, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ kind: 'general', input: { ...baseInput,
      items: [{ ...baseInput.items[0]!, subjectValue: 'synthetic-traffic' }],
    } })
    const generalOptions = { ...options, travelProfiles: [], subjectOptions: [
      { value: 'synthetic-traffic', label: '交通费', key: null, categoryId: 'local_transport' as const },
    ] }
    vi.mocked(getOaReimbursementOptions).mockResolvedValue(generalOptions)
    const { wrapper, drafts, expense } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = 'general'
    }, false, mobile)
    try {
      const basics = wrapper.get('[data-testid="reimbursement-basics-card"]')
      const renamed = { value: 'DEMO-001', label: '日常预算新名称', key: null }
      const added = { value: 'DEMO-002', label: '新预算', key: null }
      vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...generalOptions, budgetCodeOptions: [renamed, added] })
      await drafts.loadReimbursementOptions({ background: true })
      await flushPromises()
      expect(basics.text()).toContain(renamed.label)
      expect(basics.text()).not.toContain('原预算代码已停用')
      vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...generalOptions, budgetCodeOptions: [added] })
      await drafts.loadReimbursementOptions({ background: true })
      await flushPromises()
      await vi.waitFor(() => expect(basics.text()).toContain('原预算代码已停用，请重新选择'))
      expect(expense.items[0]?.description).toBe(baseInput.items[0]?.description)
      expect(drafts.files).toEqual([activeFile])
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      basics.findAllComponents({ name: 'ElSelect' })[1]!.vm.$emit('update:modelValue', added.value)
      await nextTick()
      expect(basics.text()).not.toContain('原预算代码已停用')
      expect(basics.text()).toContain(added.label)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => (['attachment', 'payment_proof'] as const).flatMap((kind) => [false, true].map((timeout) => ({ mobile, kind, timeout })))))(
    'keeps native file selection and proof target during budget refresh, mobile=$mobile kind=$kind timeout=$timeout', async ({ mobile, kind, timeout }) => {
    serverDraft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovals: [linkedApproval], relatedApprovalCount: 1 })
    if (kind === 'payment_proof') serverDraft.input.items[0]!.amount = '600.00'
    const { wrapper, drafts, expense } = await mountView(undefined, true, mobile)
    const pendingOptions = deferred<Awaited<ReturnType<typeof getOaReimbursementOptions>>>()
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    const selectedFile = new File(['synthetic-proof'], 'native-selected.pdf', { type: 'application/pdf' })
    vi.mocked(getOaReimbursementOptions).mockReturnValueOnce(pendingOptions.promise)
    vi.mocked(uploadReimbursementDraftFile).mockImplementationOnce(async (id, revision) => {
      const file = { ...activeFile, id: 'native-selected', name: selectedFile.name,
        role: 'ATTACHMENT_ONLY' as const, ocrStatus: 'NOT_REQUESTED' as const,
        attachmentKind: kind === 'payment_proof' ? 'payment_proof' as const : 'other' as const }
      serverDraft = { ...serverDraft, revision: revision + 1 }
      serverFiles = [...serverFiles, file]
      return { draftId: id, revision: revision + 1, file }
    })
    try {
      if (kind === 'payment_proof') {
        await wrapper.findAll('button').find((button) => button.text() === '关联付款凭证')!.trigger('click')
        await wrapper.get('[data-testid="proof-picker-upload"]').trigger('click')
      }
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      if (timeout) {
        pendingOptions.reject(new Error('Synthetic background network timeout'))
        await flushPromises()
      }
      const input = wrapper.get<HTMLInputElement>(kind === 'payment_proof'
        ? '[data-testid="durable-payment-proof-input"]' : '[data-testid="durable-attachment-input"]')
      Object.defineProperty(input.element, 'files', { configurable: true, value: [selectedFile] })
      await input.trigger('change')
      await flushPromises()
      expect(uploadReimbursementDraftFile).toHaveBeenCalledOnce()
      expect(drafts.files.some((file) => file.name === selectedFile.name)).toBe(true)
      if (kind === 'payment_proof') {
        expect(expense.items[0]!.paymentProofFileIds ?? []).toEqual([])
        const picker = wrapper.findAllComponents({ name: 'ElDialog' }).find(dialog => dialog.props('title') === '关联付款凭证')!
        expect(picker.props('modelValue')).toBe(true)
        expect(picker.findComponent({ name: 'ElCheckboxGroup' }).props('modelValue')).toEqual(['native-selected'])
        await wrapper.get('.material-association-footer .el-button--primary').trigger('click')
        expect(expense.items[0]!.paymentProofFileIds).toEqual(['native-selected'])
      }
    } finally {
      pendingOptions.resolve(options)
      await flushPromises()
      wrapper.unmount()
      if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
      else Reflect.deleteProperty(document, 'visibilityState')
    }
  })

  it('automatically provisions an empty form before company, budget or receipts are entered', async () => {
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
    const { wrapper, drafts } = await mountView()
    expect(createReimbursementDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        companyValue: '', budgetCodeValue: '', items: [], trip: null,
        editingState: expect.objectContaining({ includeSubsidy: false }),
      }),
      { signal: expect.any(AbortSignal), reuseExisting: true, expectedDepartment: { id: '100', name: '测试部门' } },
    )
    expect(drafts.currentDraft?.id).toBe('draft-created')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(wrapper.text()).not.toContain('创建')
    wrapper.unmount()
  })

  it.each([false, true])('keeps approval selection editable after a canonical server save of an unbound trip, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, input) => {
      // Pydantic emits null for the optional relatedApprovalId in editingState.trip.
      const canonicalInput = JSON.parse(JSON.stringify({
        ...input,
        editingState: {
          ...input.editingState,
          trip: { ...input.editingState!.trip, relatedApprovalId: input.editingState!.trip.relatedApprovalId ?? null },
        },
      })) as ReimbursementDraftInput
      serverDraft = { ...serverDraft, revision: revision + 1, input: canonicalInput }
      return serverDraft
    })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '选择审批前已保存的说明'
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalled()
    const selector = wrapper.findComponent(TravelApprovalSelectorStub)
    for (const selections of [[selection], [], [selection]]) {
      selector.vm.$emit('update:modelValue', selections)
      await flushPromises()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(wrapper.text()).not.toContain('报销内容已更新，请核对最新报销内容')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(expense.items[0]?.description).toBe('选择审批前已保存的说明')
    }
    expect(serverDraft.relatedApprovals.map((approval) => approval.processInstanceId)).toEqual([selection.processInstanceId])
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => [
    { mobile, entered: '100', canonical: '100.00' },
    { mobile, entered: '12.3', canonical: '12.30' },
    { mobile, entered: '999999999999999.9', canonical: '999999999999999.90' },
  ]))('accepts canonical decimal precision in saved original currency, $entered mobile=$mobile', async ({ mobile, entered, canonical }) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, input) => {
      const canonicalInput = structuredClone(input)
      canonicalInput.items[0]!.originalAmount = canonical
      serverDraft = { ...serverDraft, revision: revision + 1, input: canonicalInput }
      return serverDraft
    })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expense.upsertManualItem({ ...expense.items[0]!, originalCurrency: 'USD', originalAmount: entered,
      originalDetailsEdited: true, cnyAmountConfirmed: true })
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(serverDraft.input.items[0]?.originalAmount).toBe(canonical)
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()
    expect(wrapper.text()).not.toContain('报销内容已更新，请核对最新报销内容')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(expense.items[0]?.originalAmount).toBe(entered)
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => ['100.000', '0100.00'].map((invalid) => ({ mobile, invalid }))))(
    'does not skip server validation for unsupported original amount format, $invalid mobile=$mobile', async ({ mobile, invalid }) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    Object.assign(serverDraft.input.items[0]!, { originalCurrency: 'USD', originalAmount: '100.00',
      originalDetailsEdited: true, cnyAmountConfirmed: true, requiresCnyConfirmation: true })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    vi.mocked(updateReimbursementDraft).mockClear()
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(new Error('原币金额格式不符合要求'))
    expense.upsertManualItem({ ...expense.items[0]!, originalAmount: invalid })
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(wrapper.text()).toContain('原币金额格式不符合要求')
    expect(expense.items[0]?.originalAmount).toBe(invalid)
    wrapper.unmount()
  })

  it.each([false, true])('keeps editing after completed manual receipt clearing loses its response, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    delete serverDraft.input.items[0]!.sourceFileId
    serverDraft.input.items[0]!.receiptAttachmentFileIds = ['file-1']
    serverFiles = [{ ...activeFile, role: 'ATTACHMENT_ONLY', ocrStatus: 'NOT_REQUESTED' }]
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    vi.mocked(clearReimbursementDraftFiles).mockImplementationOnce(async () => {
      const input = structuredClone(serverDraft.input)
      delete input.items[0]!.receiptAttachmentFileIds
      serverDraft = { ...serverDraft, revision: serverDraft.revision + 1, input }
      serverFiles = []
      throw new Error('删除响应连接中断')
    })
    const { wrapper, expense, drafts } = await mountView(undefined, true, mobile)
    if (mobile) await wrapper.findAll('.mobile-step-nav button')[2]!.trigger('click')
    await visibleButton(wrapper, '清空文件').trigger('click')
    await flushPromises()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(clearReimbursementDraftFiles).toHaveBeenCalledOnce()
    expect(drafts.revisionConflict).toBe(false)
    expect(wrapper.text()).not.toContain('报销内容已更新，请核对最新报销内容')
    expect(visibleButton(wrapper, '手动添加').attributes('disabled')).toBeUndefined()
    expect(expense.items[0]?.receiptAttachmentFileIds ?? []).toEqual([])
    expect(serverDraft.input.items[0]?.amount).toBe('44.89')
    wrapper.unmount()
  })

  it('derives read-only accounting from approvals and clears it without losing expenses or subsidy edits', async () => {
    serverDraft.input = { ...serverDraft.input, companyValue: '', budgetCodeValue: '' }
    const { wrapper, expense } = await mountView()
    const selector = wrapper.findComponent(TravelApprovalSelectorStub)
    const basics = wrapper.get('[data-testid="reimbursement-basics-card"]')
    expect(basics.findComponent(TravelApprovalSelectorStub).exists()).toBe(true)
    expect(basics.text().indexOf('基本信息')).toBeLessThan(basics.text().indexOf('关联出差审批'))
    selector.vm.$emit('update:modelValue', [selection])
    await vi.waitFor(() => expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledTimes(1), { timeout: 2000 })
    await flushPromises()
    expect(wrapper.get('[data-testid="derived-accounting-summary"]').text()).toContain('北京分公司')
    expect(wrapper.get('[data-testid="derived-accounting-summary"]').text()).toContain('DEMO-001 · 示例项目')
    const items = JSON.parse(JSON.stringify(expense.items))
    expense.includeSubsidy = true
    expense.trip.startDate = '2026-09-01'
    expense.trip.endDate = ''
    selector.vm.$emit('update:modelValue', [])
    await vi.waitFor(() => expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledTimes(2), { timeout: 2000 })
    await flushPromises()
    expect(wrapper.get('[data-testid="derived-accounting-summary"]').text()).toContain('选择出差审批后自动填入')
    expect(expense.items).toEqual(items)
    expect(expense.includeSubsidy).toBe(true)
    expect(expense.trip.startDate).toBe('2026-09-01')
    await saveCurrent(wrapper)
    expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    wrapper.unmount()
  })

  it.each([false, true])(
    'shows all approval-derived fields immediately while the server verifies them (mobile=%s)',
    async (mobile) => {
      vi.useFakeTimers()
      serverDraft.input = { ...serverDraft.input, companyValue: '', budgetCodeValue: '' }
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      drafts.travelApprovals = [{
        ...linkedApproval,
        originatorDepartmentId: '100',
        profileDisplayName: '境内出差',
        travelTypeOption: { value: 'business', label: '境内出差', key: null },
        companyOption: options.companyOptions[0]!,
        budgetCodeOption: options.budgetCodeOptions[0]!,
        unavailableReason: null,
        createdAt: '2026-08-30T00:00:00Z',
        finishedAt: '2026-08-31T00:00:00Z',
      }]
      const pendingSave = deferred<ReimbursementDraft>()
      vi.mocked(replaceReimbursementRelatedApprovals).mockReturnValueOnce(pendingSave.promise)

      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await nextTick()
      await Promise.resolve()

      const summary = wrapper.get('[data-testid="derived-accounting-summary"]')
      expect(summary.text()).toContain('北京分公司')
      expect(summary.text()).toContain('DEMO-001 · 示例项目')
      expect(summary.text()).toContain('境内出差')
      expect(summary.text()).toContain('2026-08-31')
      expect(summary.text()).toContain('2026-09-02')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(true)
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('readonly')).toBe(false)
      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()

      serverDraft = makeDraft({
        revision: 2,
        relatedApprovalCount: 1,
        input: {
          ...serverDraft.input,
          companyValue: '北京',
          budgetCodeValue: 'DEMO-001',
          accountingSourceVerified: true,
        },
        relatedApprovals: [linkedApproval],
        relatedApprovalSummary: {
          count: 1,
          startDate: linkedApproval.startDate,
          endDate: linkedApproval.endDate,
        },
      })
      pendingSave.resolve(serverDraft)
      await flushPromises()

      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)
      expect(summary.find('[data-testid="related-approval-verification-status"]').exists()).toBe(false)
      wrapper.unmount()
    },
  )

  it.each([false, true])(
    'restores the authoritative approval fields when immediate verification fails (mobile=%s)',
    async (mobile) => {
      serverDraft.input = { ...serverDraft.input, companyValue: '', budgetCodeValue: '' }
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      drafts.travelApprovals = [{
        ...linkedApproval,
        originatorDepartmentId: '100',
        profileDisplayName: '境内出差',
        travelTypeOption: { value: 'business', label: '境内出差', key: null },
        companyOption: options.companyOptions[0]!,
        budgetCodeOption: options.budgetCodeOptions[0]!,
        unavailableReason: null,
        createdAt: '2026-08-30T00:00:00Z',
        finishedAt: '2026-08-31T00:00:00Z',
      }]
      vi.mocked(replaceReimbursementRelatedApprovals).mockRejectedValueOnce(
        new Error('网络中断'),
      )

      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()

      const summary = wrapper.get('[data-testid="derived-accounting-summary"]')
      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
      expect(drafts.currentDraft?.relatedApprovals).toEqual([])
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('modelValue')).toEqual([])
      expect(summary.text()).not.toContain('北京分公司')
      expect(summary.text()).not.toContain('DEMO-001 · 示例项目')
      expect(summary.text()).not.toContain('网络中断')
      expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('网络中断')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)
      wrapper.unmount()
    },
  )

  it.each([false, true])(
    'switches all approval-derived fields to authoritative values after verification (mobile=%s)',
    async (mobile) => {
      vi.useFakeTimers()
      serverDraft.input = { ...serverDraft.input, companyValue: '', budgetCodeValue: '' }
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      drafts.reimbursementOptions = {
        ...options,
        travelProfiles: [{
          ...options.travelProfiles[0]!,
          travelTypeMappings: {
            internal: { value: 'internal', label: '公司内部出差', key: null },
          },
          subsidyTripTypeMappings: { internal: 'internal' },
        }],
      }
      drafts.travelApprovals = [{
        ...linkedApproval,
        startDate: '2026-08-31',
        endDate: '2026-09-02',
        originatorDepartmentId: '100',
        profileDisplayName: '境内出差',
        travelTypeOption: { value: 'business', label: '查询时的出差类别', key: null },
        companyOption: options.companyOptions[0]!,
        budgetCodeOption: options.budgetCodeOptions[0]!,
        unavailableReason: null,
        createdAt: '2026-08-30T00:00:00Z',
        finishedAt: '2026-08-31T00:00:00Z',
      }]
      const pendingSave = deferred<ReimbursementDraft>()
      vi.mocked(replaceReimbursementRelatedApprovals).mockReturnValueOnce(pendingSave.promise)

      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await nextTick()

      const summary = wrapper.get('[data-testid="derived-accounting-summary"]')
      expect(summary.text()).toContain('查询时的出差类别')
      expect(summary.text()).toContain('2026-08-31')
      expect(summary.text()).toContain('2026-09-02')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(true)
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('readonly')).toBe(false)

      const authoritativeApproval: ReimbursementRelatedApproval = {
        ...linkedApproval,
        sourceTravelTypeValue: 'internal',
        startDate: '2026-09-05',
        endDate: '2026-09-06',
      }
      serverDraft = makeDraft({
        revision: 2,
        relatedApprovalCount: 1,
        input: {
          ...serverDraft.input,
          companyValue: '北京',
          budgetCodeValue: 'DEMO-001',
          accountingSourceVerified: true,
        },
        relatedApprovals: [authoritativeApproval],
        relatedApprovalSummary: {
          count: 1,
          startDate: authoritativeApproval.startDate,
          endDate: authoritativeApproval.endDate,
        },
      })
      pendingSave.resolve(serverDraft)
      await flushPromises()

      expect(summary.text()).toContain('公司内部出差')
      expect(summary.text()).toContain('2026-09-05')
      expect(summary.text()).toContain('2026-09-06')
      expect(summary.text()).not.toContain('查询时的出差类别')
      expect(summary.text()).not.toContain('2026-08-31')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)
      wrapper.unmount()
    },
  )

  it.each([false, true])(
    'accepts the reloaded server result when approval verification succeeded but its response was lost (mobile=%s)',
    async (mobile) => {
      serverDraft.input = { ...serverDraft.input, companyValue: '', budgetCodeValue: '' }
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      drafts.travelApprovals = [{
        ...linkedApproval,
        originatorDepartmentId: '100',
        profileDisplayName: '境内出差',
        travelTypeOption: { value: 'business', label: '境内出差', key: null },
        companyOption: options.companyOptions[0]!,
        budgetCodeOption: options.budgetCodeOptions[0]!,
        unavailableReason: null,
        createdAt: '2026-08-30T00:00:00Z',
        finishedAt: '2026-08-31T00:00:00Z',
      }]
      serverDraft = makeDraft({
        revision: 2,
        relatedApprovalCount: 1,
        input: {
          ...serverDraft.input,
          companyValue: '北京',
          budgetCodeValue: 'DEMO-001',
          accountingSourceVerified: true,
        },
        relatedApprovals: [linkedApproval],
        relatedApprovalSummary: {
          count: 1,
          startDate: linkedApproval.startDate,
          endDate: linkedApproval.endDate,
        },
      })
      vi.mocked(replaceReimbursementRelatedApprovals).mockRejectedValueOnce(
        new Error('响应丢失'),
      )

      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()

      const summary = wrapper.get('[data-testid="derived-accounting-summary"]')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('modelValue')).toEqual([selection])
      expect(summary.text()).toContain('北京分公司')
      expect(summary.text()).toContain('DEMO-001 · 示例项目')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)
      expect(summary.text()).not.toContain('响应丢失')
      expect(wrapper.get('[data-testid="autosave-status"]').text()).not.toContain('保存失败')
      expect(drafts.mutationError).toBe('')
      wrapper.unmount()
    },
  )

  it.each([false, true])(
    'reconciles a lost response from explicit approval reconfirmation (mobile=%s)',
    async (mobile) => {
      serverDraft = makeDraft({
        relatedApprovalCount: 1,
        input: { ...serverDraft.input, accountingSourceVerified: false },
        relatedApprovals: [linkedApproval],
        relatedApprovalSummary: {
          count: 1,
          startDate: linkedApproval.startDate,
          endDate: linkedApproval.endDate,
        },
      })
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      await openReviewStep(wrapper, mobile)
      const recovery = wrapper.get('[data-testid="accounting-options-recovery"]')
      expect(recovery.isVisible()).toBe(true)
      expect(visibleButton(wrapper, '提交 OA').attributes()).toHaveProperty('disabled')
      serverDraft = makeDraft({
        revision: 2,
        relatedApprovalCount: 1,
        input: { ...serverDraft.input, accountingSourceVerified: true },
        relatedApprovals: [linkedApproval],
        relatedApprovalSummary: {
          count: 1,
          startDate: linkedApproval.startDate,
          endDate: linkedApproval.endDate,
        },
      })
      vi.mocked(replaceReimbursementRelatedApprovals).mockRejectedValueOnce(
        new Error('重新核验响应丢失'),
      )

      await visibleButton(wrapper, '重新确认出差审批').trigger('click')
      await flushPromises()

      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)
      expect(wrapper.text()).not.toContain('重新核验响应丢失')
      expect(drafts.mutationError).toBe('')
      wrapper.unmount()
    },
  )

  it.each([false, true])(
    'keeps a later ordinary-input save failure visible after approval verification (mobile=%s)',
    async (mobile) => {
      vi.useFakeTimers()
      serverDraft.input = { ...serverDraft.input, companyValue: '', budgetCodeValue: '' }
      const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
      drafts.travelApprovals = [{
        ...linkedApproval,
        originatorDepartmentId: '100',
        profileDisplayName: '境内出差',
        travelTypeOption: { value: 'business', label: '境内出差', key: null },
        companyOption: options.companyOptions[0]!,
        budgetCodeOption: options.budgetCodeOptions[0]!,
        unavailableReason: null,
        createdAt: '2026-08-30T00:00:00Z',
        finishedAt: '2026-08-31T00:00:00Z',
      }]
      expense.items[0]!.description = '尚未保存的说明'
      vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(
        new Error('普通输入保存失败'),
      )

      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()

      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)

      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()

      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      await vi.waitFor(() => expect(drafts.mutationError).toContain('普通输入保存失败'))
      expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('保存失败')
      wrapper.unmount()
    },
  )

  it.each([
    { processCode: 'PROC-OLD', configVersion: 12 },
    { processCode: 'PROC-REIMBURSEMENT', configVersion: 11 },
  ])('requires confirmation before replacing an outdated unlocked form (%j)', async (template) => {
    serverDraft.template = { ...serverDraft.template, ...template }
    const oldDraft = serverDraft
    const oldFiles = [...serverFiles]
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
      .mockRejectedValueOnce('cancel')
      .mockResolvedValueOnce(undefined as never)
    const { wrapper, drafts } = await mountView()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(visibleButton(wrapper, '提交 OA').attributes()).toHaveProperty('disabled')
    await visibleButton(wrapper, '按新表单重新填写').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(drafts.currentDraft?.id).toBe('draft-1')
    await visibleButton(wrapper, '按新表单重新填写').trigger('click')
    await flushPromises()
    expect(createReimbursementDraft).toHaveBeenCalledOnce()
    expect(drafts.currentDraft?.id).toBe('draft-created')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(oldDraft.input.items).toEqual(baseInput.items)
    expect(oldFiles).toEqual([activeFile])
    expect(deleteReimbursementDraft).not.toHaveBeenCalled()
    expect(deleteReimbursementDraftFile).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])(
    'treats omitted and explicit input defaults as the same saved form (mobile=%s)',
    async (mobile) => {
      vi.useFakeTimers()
      serverDraft.input = canonicalNoSubsidyInput()
      const { wrapper } = await mountView(undefined, false, mobile)
      await vi.advanceTimersByTimeAsync(1_000)
      await flushPromises()

      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      const indicator = wrapper.get('.hero-title [data-testid="autosave-status"]')
      expect(indicator.text()).toBe('已保存')
      expect(indicator.attributes('data-state')).toBe('saved')
      wrapper.unmount()
    },
  )

  it.each([false, true])(
    'shows template replacement beside submission instead of an endless save wait (mobile=%s)',
    async (mobile) => {
      vi.useFakeTimers()
      serverDraft.input = canonicalNoSubsidyInput()
      serverDraft.template.configVersion = 11
      const { wrapper } = await mountView(undefined, false, mobile)
      await vi.advanceTimersByTimeAsync(1_000)
      await flushPromises()

      expect(wrapper.find('[data-testid="autosave-status"]').exists()).toBe(false)
      const recovery = wrapper.get('[data-testid="template-recovery-panel"]')
      expect(recovery.isVisible()).toBe(true)
      expect(recovery.text()).toContain('OA 表单已更新')
      expect(recovery.text()).toContain('此单已无法保存或提交')
      expect(recovery.find('button').text()).toBe('按新表单重新填写')

      if (mobile) {
        await wrapper.findAll('.mobile-step-nav button')[3]!.trigger('click')
        expect(wrapper.get('.mobile-step-footer .el-button--primary').text())
          .toBe('按新表单重新填写')
      }
      wrapper.unmount()
    },
  )

  it.each(['locked', 'tracked'] as const)('cancels template replacement if the old form becomes %s during confirmation', async (state) => {
    serverDraft.template.configVersion = 11
    const confirmation = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    vi.spyOn(ElMessageBox, 'confirm').mockReturnValueOnce(confirmation.promise)
    const { wrapper, drafts } = await mountView()
    await visibleButton(wrapper, '按新表单重新填写').trigger('click')
    await vi.waitFor(() => expect(ElMessageBox.confirm).toHaveBeenCalledOnce())
    if (state === 'locked') drafts.currentDraft = { ...drafts.currentDraft!, status: 'LOCKED' }
    else {
      const submission = useReimbursementSubmissionStore()
      submission.activeDraftId = 'draft-1'
      submission.idempotencyKey = 'pending-submit-key'
    }
    confirmation.resolve(undefined as never)
    await flushPromises()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(drafts.currentDraft?.id).toBe('draft-1')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    wrapper.unmount()
  })

  it.each([false, true])('restores the actual submission if another page locks the outdated form, mobile=%s', async (mobile) => {
    serverDraft.template.configVersion = 11
    vi.spyOn(ElMessageBox, 'confirm').mockImplementationOnce(async () => {
      serverDraft = makeDraft({ status: 'LOCKED', revision: 5, template: serverDraft.template })
      return 'confirm' as never
    })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'VERIFYING' }))
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    await visibleButton(wrapper, '按新表单重新填写').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.status).toBe('LOCKED')
    expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('审批已发起，正在核验')
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each(['outdated template'] as const)(
    'retains the previous form when creating its replacement fails (%s)',
    async (reason) => {
      serverDraft.relatedApprovals = [linkedApproval]
      serverDraft.relatedApprovalCount = 1
      if (reason === 'outdated template') serverDraft.template.configVersion = 11
      else {
        serverDraft.status = 'LOCKED'
        vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
          status: 'FAILED_FINAL', pollAfterMs: 0,
        }))
      }
      const pending = deferred<ReimbursementDraft>()
      vi.mocked(createReimbursementDraft).mockReturnValueOnce(pending.promise)
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
      const { wrapper, drafts, expense } = await mountView()
      const previousItems = JSON.parse(JSON.stringify(expense.items))
      const previousTrip = { ...expense.trip }
      const previousSelections = wrapper.findComponent(TravelApprovalSelectorStub).props('modelValue')
      await visibleButton(wrapper, reason === 'outdated template' ? '按新表单重新填写' : '重新填写').trigger('click')
      await vi.waitFor(() => expect(createReimbursementDraft).toHaveBeenCalledOnce())
      expect(expense.items).toEqual(previousItems)
      expect(createReimbursementDraft).toHaveBeenCalledWith(expect.objectContaining({
        companyValue: '', budgetCodeValue: '', items: [], trip: null,
      }), { signal: expect.any(AbortSignal), reuseExisting: true, replaceCurrent: { id: 'draft-1', revision: 1 }, expectedDepartment: { id: '100', name: '测试部门' } })
      pending.reject(new Error('创建连接失败'))
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(drafts.files).toEqual([activeFile])
      expect(expense.items).toEqual(previousItems)
      expect(expense.trip).toEqual(previousTrip)
      expect(wrapper.get('[data-testid="derived-accounting-summary"]').text()).toContain('北京分公司')
      expect(wrapper.get('[data-testid="derived-accounting-summary"]').text()).toContain('DEMO-001 · 示例项目')
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('modelValue')).toEqual(previousSelections)
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      wrapper.unmount()
    },
  )

  it.each([false, true].flatMap(mobile => ['readonly', 'materials'].map(block => ({ mobile, block }))))(
    'pauses scheduled autosave when the form becomes $block and retains live edits, mobile=$mobile', async ({ mobile, block }) => {
      vi.useFakeTimers()
      serverDraft.input = canonicalNoSubsidyInput()
      const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      vi.mocked(updateReimbursementDraft).mockClear()
      expense.items[0]!.amount = '95.00'
      await nextTick()
      await vi.advanceTimersByTimeAsync(200)
      if (block === 'readonly') drafts.reimbursementOptionsError = '合成 OA 模板读取故障'
      else drafts.processingFiles = true
      await nextTick()
      await vi.advanceTimersByTimeAsync(700)
      await flushPromises()
      expect(updateReimbursementDraft).not.toHaveBeenCalled()
      expect(expense.items[0]!.amount).toBe('95.00')
      expect(wrapper.text()).not.toContain('保存失败')
      drafts.reimbursementOptionsError = ''
      drafts.processingFiles = false
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      expect(vi.mocked(updateReimbursementDraft).mock.calls[0]![2].items[0]!.amount).toBe('95.00')
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
      wrapper.unmount()
    },
  )

  it('automatically saves incomplete subsidy dates and unfinished OCR amounts', async () => {
    const { wrapper, expense } = await mountView()
    vi.mocked(updateReimbursementDraft).mockClear()
    expense.includeSubsidy = true
    expense.trip.startDate = '2026-09-01'
    expense.trip.endDate = ''
    expense.items[0]!.amount = ''
    await nextTick()
    await vi.waitFor(() => expect(updateReimbursementDraft).toHaveBeenCalledOnce(), { timeout: 2000 })
    const sent = vi.mocked(updateReimbursementDraft).mock.calls[0]![2]
    expect(sent.trip).toBeNull()
    expect(sent.editingState).toEqual(expect.objectContaining({
      includeSubsidy: true, trip: expect.objectContaining({ startDate: '2026-09-01', endDate: '' }),
    }))
    expect(sent.items[0]?.amount).toBeNull()
    expect(sent).not.toHaveProperty('project')
    await flushPromises()
    expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    wrapper.unmount()
  })

  it.each([false, true])('autosaves exclusions and retains unfinished ranges across reload and subsidy toggles, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expense.includeSubsidy = true
    Object.assign(expense.trip, {
      startDate: '2026-09-01', endDate: '2026-09-03', excludedPeriods: [{
        startDate: '2026-09-01', startTime: '09:00', endDate: '2026-09-02', endTime: '18:00',
      }],
    })
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    vi.mocked(updateReimbursementDraft).mockClear()
    expense.trip.excludedPeriods[0]!.endDate = '2026-09-03'
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(vi.mocked(updateReimbursementDraft).mock.calls[0]![2].trip?.excludedPeriods?.[0]?.endDate)
      .toBe('2026-09-03')
    vi.mocked(updateReimbursementDraft).mockClear()
    expense.trip.excludedPeriods[0]!.endDate = ''
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    const sent = vi.mocked(updateReimbursementDraft).mock.calls[0]![2]
    expect(sent.trip).toBeNull()
    expect(sent.editingState?.trip.excludedPeriods?.[0]?.endDate).toBe('')
    wrapper.unmount()
    const restored = await mountView(undefined, false, mobile)
    expect(restored.expense.includeSubsidy).toBe(true)
    expect(restored.expense.trip.excludedPeriods[0]?.endDate).toBe('')
    expect(restored.expense.policyInputError).toContain('请补齐每个非补助时段')
    restored.expense.setSubsidyIncluded(false)
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    const disabled = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
    expect(disabled.trip).toBeNull()
    expect(disabled.editingState?.includeSubsidy).toBe(false)
    expect(disabled.editingState?.trip.excludedPeriods?.[0]?.endDate).toBe('')
    restored.wrapper.unmount()
    const reopened = await mountView(undefined, false, mobile)
    expect(reopened.expense.includeSubsidy).toBe(false)
    expect(reopened.expense.trip.excludedPeriods[0]?.startDate).toBe('2026-09-01')
    expect(reopened.expense.trip.excludedPeriods[0]?.endDate).toBe('')
    reopened.expense.setSubsidyIncluded(true)
    expect(reopened.expense.policyInputError).toContain('请补齐每个非补助时段')
    reopened.wrapper.unmount()
  })

  it.each([false, true])('persists matching half-day times for restored per-approval subsidies, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId,
      tripType: 'business' as const,
      startDate: '2026-09-01', startTime: '08:00', endDate: '2026-09-03', endTime: '21:00',
      excludedPeriods: [{ startDate: '2026-09-01', startTime: '09:00', endDate: '2026-09-03', endTime: '18:00' }],
    }
    serverDraft = makeDraft({
      input: {
        ...baseInput, trips: [trip],
        editingState: { includeSubsidy: true, trip, trips: [trip] },
      },
      relatedApprovalCount: 1,
      relatedApprovals: [{ ...linkedApproval, startDate: trip.startDate, endDate: trip.endDate }],
    })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    await vi.advanceTimersByTimeAsync(650)
    const sent = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
    expect(sent.trips?.[0]).toMatchObject({ startTime: '09:00', endTime: '18:00', excludedPeriods: trip.excludedPeriods })
    expect(sent.editingState?.trips?.[0]).toMatchObject({ startTime: '09:00', endTime: '18:00' })
    expense.subsidyTrips[0]!.excludedPeriods![0]!.endDate = ''
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    const incomplete = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
    expect(incomplete.trips).toEqual([])
    expect(incomplete.editingState?.trips?.[0]).toMatchObject({
      startTime: '08:00', excludedPeriods: [expect.objectContaining({ endDate: '' })],
    })
    wrapper.unmount()
  })

  it.each([false, true])('waits for exclusion edits to save before opening settings and restores them, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense, router } = await mountView(undefined, false, mobile)
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pending.promise)
    expense.includeSubsidy = true
    expense.trip.excludedPeriods.push({ startDate: '2026-09-01', startTime: '09:00', endDate: '', endTime: '18:00' })
    await nextTick()
    const home = mobile ? '/m' : '/'
    const leaving = router.push(mobile ? '/m/settings' : '/admin/settings')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe(home)
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    const input = vi.mocked(updateReimbursementDraft).mock.calls[0]![2]
    serverDraft = makeDraft({ revision: 2, input })
    pending.resolve(serverDraft)
    await leaving
    expect(router.currentRoute.value.path).toContain('/settings')
    await router.push(home)
    await flushPromises()
    expect(expense.trip.excludedPeriods[0]?.endDate).toBe('')
    expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    wrapper.unmount()
  })

  it.each([false, true])('retains edits on the form when saving before navigation fails or materials are busy, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const warning = vi.spyOn(shortNotice, 'warning')
    const { wrapper, expense, drafts, router } = await mountView(undefined, false, mobile)
    expense.trip.excludedPeriods.push({ startDate: '', startTime: '09:00', endDate: '', endTime: '18:00' })
    await nextTick()
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(new Error('连接暂时中断'))
    const settings = mobile ? '/m/settings' : '/admin/settings'
    const home = mobile ? '/m' : '/'
    await router.push(settings)
    expect(router.currentRoute.value.path).toBe(home)
    expect(wrapper.text()).toContain('连接暂时中断')
    expect(expense.trip.excludedPeriods).toHaveLength(1)
    vi.mocked(updateReimbursementDraft).mockClear()
    drafts.processingFiles = true
    await router.push(settings)
    expect(router.currentRoute.value.path).toBe(home)
    expect(warning).toHaveBeenCalledWith('请等待材料处理完成后重试')
    expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('连接暂时中断')
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    drafts.processingFiles = false
    await router.push(settings)
    expect(router.currentRoute.value.path).toBe(settings)
    wrapper.unmount()
  })

  it.each([false, true])('resumes autosave after waiting to leave during a local upload, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { request, readback } = savedExpenseReadbackFixture()
    serverDraft.input = canonicalNoSubsidyInput()
    vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision) => {
      serverDraft = { ...serverDraft, revision: revision + 1, input: readback }
      return serverDraft
    })
    const { wrapper, expense, drafts, router } = await mountView(undefined, false, mobile)
    const settings = mobile ? '/m/settings' : '/admin/settings'
    try {
      expense.items[0]!.amount = request.items[0]!.amount!
      expense.items[0]!.description = request.items[0]!.description
      drafts.processingFiles = true
      await nextTick()
      await router.push(settings)
      expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
      expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toContain('待保存')
      await vi.advanceTimersByTimeAsync(650)
      expect(updateReimbursementDraft).not.toHaveBeenCalled()

      serverFiles.push(reimbursementFileFixture({
        id: 'proof-1', role: 'ATTACHMENT_ONLY', attachmentKind: 'payment_proof', ocrStatus: 'COMPLETE',
      }))
      await drafts.refreshCurrentFiles()
      drafts.processingFiles = false
      await vi.advanceTimersByTimeAsync(650)
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      expect(vi.mocked(updateReimbursementDraft).mock.calls[0]?.[2].items[0]?.description).toBe(request.items[0]!.description)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
      await router.push(settings)
      expect(router.currentRoute.value.path).toBe(settings)
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('opens settings from a locked draft without attempting to rewrite it, mobile=%s', async (mobile) => {
    serverDraft.status = 'LOCKED'
    const { wrapper, router } = await mountView(undefined, false, mobile)
    await router.push(mobile ? '/m/settings' : '/admin/settings')
    expect(router.currentRoute.value.path).toContain('/settings')
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('previews frozen locked subsidies with historical overlaps without saving, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId, tripType: 'business' as const,
      startDate: '2026-09-01', startTime: '09:00', endDate: '2026-09-03', endTime: '18:00',
      excludedPeriods: [
        { startDate: '2026-09-01', startTime: '18:00', endDate: '2026-09-03', endTime: '09:00' },
        { startDate: '2026-09-02', startTime: '18:00', endDate: '2026-09-03', endTime: '09:00' },
      ],
    }
    serverDraft = makeDraft({
      status: 'LOCKED', lockedAt: '2026-09-04T00:01:00Z', relatedApprovalCount: 1,
      relatedApprovals: [{ ...linkedApproval, startDate: trip.startDate, endDate: trip.endDate }],
      input: {
        ...baseInput, trips: [trip],
        editingState: { includeSubsidy: true, trip, trips: [trip] },
      },
      totals: { ...makeDraft().totals, subsidyTotal: '200.00', totalAmount: '244.89' },
    })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile, true)
    const preview = vi.spyOn(drafts, 'readAttachmentPreview')
      .mockResolvedValue(undefined)
    await openReviewStep(wrapper, mobile)
    await vi.advanceTimersByTimeAsync(650)
    expect(expense.tripPayloads()).toEqual([])
    expect(wrapper.get('.grand-total strong').text()).toBe('¥244.89')
    if (mobile) expect(wrapper.get('.mobile-footer-total strong').text()).toBe('¥244.89')
    expect(wrapper.findComponent({ name: 'ExpenseSummaryCard' }).props('previewDisabledReason')).toBe('')
    expect(wrapper.findComponent({ name: 'ExpenseSummaryCard' }).props('beforePreview')).toBeUndefined()
    await wrapper.get<HTMLButtonElement>(`[data-testid="${mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'}"]`).trigger('click')
    await flushPromises()
    expect(preview).toHaveBeenCalledExactlyOnceWith('excel', expect.any(AbortSignal))
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    expect(calculateTotals).not.toHaveBeenCalled()
    expect(expense.displaySubsidyTotal).toBe('200.00')
    wrapper.unmount()
  })

  it.each([false, true])('previews locked attendance dates without reformatting, recalculating or saving, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId, tripType: 'same_city_project' as const,
      startDate: linkedApproval.startDate, startTime: '09:00', endDate: linkedApproval.endDate, endTime: '18:00',
      attendanceDates: [linkedApproval.startDate, linkedApproval.endDate],
    }
    serverDraft = makeDraft({
      status: 'LOCKED', lockedAt: '2026-09-04T00:01:00Z', relatedApprovalCount: 1,
      relatedApprovals: [linkedApproval],
      input: { ...structuredClone(baseInput), trip: null, trips: [trip], editingState: { includeSubsidy: true, trip, trips: [trip] } },
      totals: { ...makeDraft().totals, subsidyTotal: '100.00', totalAmount: '144.89' },
    })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile, true)
    const preview = vi.spyOn(drafts, 'readAttachmentPreview').mockResolvedValue(undefined)
    await openReviewStep(wrapper, mobile)
    await vi.advanceTimersByTimeAsync(650)
    expect(expense.subsidyTrips[0]!.attendanceDates).toEqual(trip.attendanceDates)
    expect(wrapper.findComponent({ name: 'ExpenseSummaryCard' }).props('previewDisabledReason')).toBe('')
    expect(wrapper.findComponent({ name: 'ExpenseSummaryCard' }).props('beforePreview')).toBeUndefined()
    await wrapper.get<HTMLButtonElement>(`[data-testid="${mobile ? 'mobile-excel-preview-button' : 'excel-preview-button'}"]`).trigger('click')
    await flushPromises()
    expect(preview).toHaveBeenCalledExactlyOnceWith('excel', expect.any(AbortSignal))
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    expect(calculateTotals).not.toHaveBeenCalled()
    expect(expense.displaySubsidyTotal).toBe('100.00')
    expect(expense.subsidyTrips[0]!.attendanceDates).toEqual(trip.attendanceDates)
    wrapper.unmount()
  })

  it.each([false, true])('autosaves and restores overlapping exclusion input for correction, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expense.includeSubsidy = true
    Object.assign(expense.trip, {
      startDate: '2026-09-01', endDate: '2026-09-03', excludedPeriods: [
        { startDate: '2026-09-01', startTime: '18:00', endDate: '2026-09-03', endTime: '09:00' },
        { startDate: '2026-09-02', startTime: '18:00', endDate: '2026-09-03', endTime: '09:00' },
      ],
    })
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    const sent = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
    expect(sent.trip).toBeNull()
    expect(sent.editingState?.trip.excludedPeriods).toHaveLength(2)
    wrapper.unmount()
    const restored = await mountView(undefined, false, mobile)
    expect(restored.expense.trip.excludedPeriods).toHaveLength(2)
    expect(restored.expense.policyInputError).toContain('非补助时段 1 与时段 2 重叠')
    restored.expense.trip.excludedPeriods.pop()
    expect(restored.expense.policyInputError).toBe('')
    restored.wrapper.unmount()
  })

  it.each([false, true])('explains invalid subsidy ranges beside Excel preview until repaired, mobile=%s', async (mobile) => {
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expense.includeSubsidy = true
    Object.assign(expense.trip, {
      startDate: '2026-09-01', endDate: '2026-09-03', excludedPeriods: [{
        startDate: '2026-09-01', startTime: '09:00', endDate: '', endTime: '18:00',
      }],
    })
    await nextTick()
    const summary = wrapper.findComponent(ExpenseSummaryCardStub)
    expect(summary.props('previewDisabledReason')).toBe('请补齐每个非补助时段的日期和出发时段')
    expense.trip.excludedPeriods[0]!.endDate = '2026-09-04'
    await nextTick()
    expect(summary.props('previewDisabledReason')).toBe('非补助时段必须在本项出差时段内')
    expense.trip.excludedPeriods[0]!.endDate = '2026-09-03'
    await nextTick()
    expect(summary.props('previewDisabledReason')).not.toContain('非补助时段')
    expect(expense.tripPayload()?.excludedPeriods).toHaveLength(1)
    expense.trip.excludedPeriods.push({
      startDate: '2026-09-02', startTime: '18:00', endDate: '2026-09-03', endTime: '09:00',
    })
    await nextTick()
    expect(summary.props('previewDisabledReason')).toContain('非补助时段 1 与时段 2 重叠')
    expect(expense.tripPayloads()).toEqual([])
    expense.trip.excludedPeriods.pop()
    await nextTick()
    expect(summary.props('previewDisabledReason')).not.toContain('重叠')
    wrapper.unmount()
  })

  it.each([false, true])('autosaves an updated subsidy window with retained conflicting absences and restores them for manual repair, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const absence = { startDate: linkedApproval.startDate, startTime: '09:00', endDate: linkedApproval.startDate, endTime: '09:00' }
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId, tripType: 'business' as const,
      startDate: linkedApproval.startDate, startTime: '09:00',
      endDate: linkedApproval.endDate, endTime: '18:00', excludedPeriods: [absence],
    }
    serverDraft = makeDraft({
      relatedApprovalCount: 1, relatedApprovals: [linkedApproval],
      input: {
        ...structuredClone(baseInput), trip: null, trips: [trip],
        editingState: { includeSubsidy: true, trip, trips: [trip] },
      },
    })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    const group = groupOverlappingSubsidyTrips(expense.subsidyTrips)[0]!
    expect(updateSubsidyWindow(group, 'startDate', linkedApproval.endDate)).toBe('')
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    const sent = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
    expect(sent.trips).toEqual([])
    expect(sent.editingState?.trips?.[0]?.excludedPeriods).toEqual([
      absence,
      { type: 'late_departure', endDate: linkedApproval.endDate, endTime: '09:00' },
    ])
    expect(expense.policyInputError).not.toBe('')
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).not.toBe('')
    wrapper.unmount()
    const restored = await mountView(undefined, false, mobile)
    const saved = restored.expense.subsidyTrips[0]!
    expect(saved.excludedPeriods).toEqual(sent.editingState!.trips![0]!.excludedPeriods)
    expect(restored.expense.policyInputError).not.toBe('')
    saved.excludedPeriods![0]!.startDate = linkedApproval.endDate
    saved.excludedPeriods![0]!.endDate = linkedApproval.endDate
    await nextTick()
    expect(restored.expense.policyInputError).toBe('')
    expect(restored.expense.tripPayloads()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(650)
    expect(vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2].trips).toHaveLength(1)
    restored.wrapper.unmount()
  })

  it.each([false, true])('autosaves and restores exact attendance dates after changing only a day selection, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const cityOptions = { ...structuredClone(options), attendanceCalendar: { years: [2026], days: { [linkedApproval.startDate]: { working: false, name: "合成休息日" } } } }
    cityOptions.travelProfiles[0]!.travelTypeOption = { value: 'city', label: '境内市内项目出差（长/短期）', key: null }
    vi.mocked(getOaReimbursementOptions).mockResolvedValue(cityOptions)
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId, tripType: 'same_city_project' as const,
      startDate: linkedApproval.startDate, startTime: '09:00', endDate: linkedApproval.endDate, endTime: '18:00',
      attendanceDates: [linkedApproval.startDate, linkedApproval.endDate],
    }
    serverDraft = makeDraft({ relatedApprovalCount: 1, relatedApprovals: [linkedApproval], input: {
      ...structuredClone(baseInput), trip: null, trips: [trip], editingState: { includeSubsidy: true, trip, trips: [trip] },
    } })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expect(expense.attendanceCalendar).toEqual(cityOptions.attendanceCalendar)
    expect(expense.subsidyTrips[0]!.attendanceDates).toContain(linkedApproval.startDate)
    expense.subsidyTrips[0]!.attendanceDates = [linkedApproval.endDate]
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    const sent = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)![2]
    expect(sent.trips![0]!.attendanceDates).toEqual([linkedApproval.endDate])
    expect(sent.editingState!.trips![0]!.attendanceDates).toEqual([linkedApproval.endDate])
    wrapper.unmount()
    const restored = await mountView(undefined, false, mobile)
    expect(restored.expense.subsidyTrips[0]!.attendanceDates).toEqual([linkedApproval.endDate])
    restored.wrapper.unmount()
  })

  it('restores incomplete editing state after reload without turning the subsidy switch off', async () => {
    serverDraft.input = {
      ...serverDraft.input,
      trip: null,
      editingState: {
        includeSubsidy: true,
        trip: { tripType: 'project', startDate: '2026-09-01', startTime: '09:00', endDate: '', endTime: '18:00' },
      },
      items: [{ ...baseInput.items[0]!, amount: null }],
    }
    const { wrapper, expense } = await mountView()
    expect(expense.includeSubsidy).toBe(true)
    expect(expense.trip.startDate).toBe('2026-09-01')
    expect(expense.trip.endDate).toBe('')
    expect(expense.items[0]?.amount).toBe('')
    wrapper.unmount()
  })

  it('keeps edits enabled during a slow autosave and persists the newer edit next', async () => {
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pending.promise)
    const { wrapper, expense } = await mountView()
    expense.items[0]!.description = '请求中的说明'
    const saving = saveCurrent(wrapper)
    await vi.waitFor(() => expect(updateReimbursementDraft).toHaveBeenCalledOnce())
    const input = vi.mocked(updateReimbursementDraft).mock.calls[0]![2]
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expense.items[0]!.description = '请求发出后的新说明'
    pending.resolve(makeDraft({ revision: 2, input }))
    await saving
    expect(expense.items[0]?.description).toBe('请求发出后的新说明')
    expect(updateReimbursementDraft).toHaveBeenCalledTimes(2)
    expect(vi.mocked(updateReimbursementDraft).mock.calls[1]?.[1]).toBe(2)
    expect(vi.mocked(updateReimbursementDraft).mock.calls[1]?.[2].items[0]?.description).toBe('请求发出后的新说明')
    expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    wrapper.unmount()
  })

  it('does not revive an OCR row deleted while a save is in flight', async () => {
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pending.promise)
    const { wrapper, expense } = await mountView()
    const saving = saveCurrent(wrapper)
    await vi.waitFor(() => expect(updateReimbursementDraft).toHaveBeenCalledOnce())
    const input = vi.mocked(updateReimbursementDraft).mock.calls[0]![2]
    expense.removeItem('ocr-file-1')
    pending.resolve(makeDraft({ revision: 2, input }))
    await saving
    expect(expense.items).toEqual([])
    expect(vi.mocked(updateReimbursementDraft).mock.lastCall?.[2]).toEqual(expect.objectContaining({
      items: [], dismissedOcrFileIds: ['file-1'],
    }))
    wrapper.unmount()
  })

  it.each([false, true])('keeps autosave errors visible without scrolling or losing edits, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    const scroll = observeScrollIntoView()
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('自动保存暂时中断'), {
      isAxiosError: true,
      response: { status: 503, data: { error: { message: '自动保存暂时中断' }, requestId: 'synthetic-save-id' } },
    }))
    expense.items[0]!.description = '失败后仍在编辑的内容'
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(wrapper.get('[data-testid="reimbursement-attention"]').text()).toContain('保存失败')
    const alert = wrapper.get('[data-testid="autosave-error"]')
    expect(alert.find('.el-alert__icon').exists()).toBe(true)
    expect(alert.get('.save-error-detail').text()).toContain('自动保存暂时中断')
    expect(alert.get('.request-reference').text()).toContain('synthetic-save-id')
    expect(alert.find('button[aria-label="复制请求编号"]').exists()).toBe(true)
    expect(alert.text()).not.toContain('（请求编号')
    expect(scroll).not.toHaveBeenCalled()
    expect(expense.items[0]?.description).toBe('失败后仍在编辑的内容')
    await visibleButton(wrapper, '查看并处理').trigger('click')
    await flushPromises()
    expect(scroll.mock.contexts.at(-1)).toBe(wrapper.get('[data-attention-target="save"]').element)
    await visibleButton(wrapper, '重试保存').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="reimbursement-attention"]').exists()).toBe(false)
    expect(expense.items[0]?.description).toBe('失败后仍在编辑的内容')
    wrapper.unmount()
  })

  it.each([false, true])('announces background submission failures without interrupting the page, mobile=%s', async (mobile) => {
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    const scroll = observeScrollIntoView()
    const submission = useReimbursementSubmissionStore()
    submission.activeDraftId = 'another-draft'
    submission.submission = submissionResult({ draftId: 'another-draft', status: 'FAILED_FINAL', pollAfterMs: 0 })
    await flushPromises()
    expect(wrapper.find('[data-testid="reimbursement-attention"]').exists()).toBe(false)
    drafts.currentDraft = { ...drafts.currentDraft!, status: 'LOCKED', revision: 5 }
    submission.activeDraftId = drafts.currentDraft.id
    submission.submission = submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 })
    await flushPromises()
    expect(wrapper.get('[data-testid="reimbursement-attention"]').text()).toContain('审批未发起')
    expect(scroll).not.toHaveBeenCalled()
    await visibleButton(wrapper, '查看并处理').trigger('click')
    await flushPromises()
    expect(scroll.mock.contexts.at(-1)).toBe(wrapper.get('[data-attention-target="submission"]').element)
    wrapper.unmount()
  })

  it.each([false, true])('locates an explicit submission validation failure, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true }, relatedApprovalCount: 1, relatedApprovals: [linkedApproval] })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    vi.mocked(markReimbursementDraftReviewReady).mockRejectedValueOnce(new Error('服务器复核暂时失败'))
    const { wrapper } = await mountView(undefined, false, mobile)
    const scroll = observeScrollIntoView()
    await openReviewStep(wrapper, mobile)
    await visibleButton(wrapper, '提交 OA').trigger('click')
    await flushPromises()
    expect(markReimbursementDraftReviewReady).toHaveBeenCalledOnce()
    expect(wrapper.get('[data-attention-target="workspace"]').text()).toContain('服务器复核暂时失败')
    expect(scroll.mock.contexts.at(-1)).toBe(wrapper.get('[data-attention-target="workspace"]').element)
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(createReimbursementDraft).toHaveBeenCalledOnce()
    expect(wrapper.find('[data-attention-target="workspace"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="reimbursement-attention"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('uses the returned submission phase directly after confirming, mobile=%s', async mobile => {
    serverDraft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovalCount: 1, relatedApprovals: [linkedApproval] })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    vi.mocked(submitOaReimbursement).mockResolvedValueOnce(submissionResult({
      status: 'VERIFYING', processInstanceId: 'synthetic-oa', pollAfterMs: 0,
    }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      await openReviewStep(wrapper, mobile)
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
      expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('审批已发起，正在核验')
      expect(document.body.textContent).not.toContain('正在生成材料并提交 OA')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('locates incomplete fee input instead of leaving the user on review, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true }, relatedApprovalCount: 1, relatedApprovals: [linkedApproval] })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    const scroll = observeScrollIntoView()
    expense.items[0]!.amount = ''
    await openReviewStep(wrapper, mobile)
    await visibleButton(wrapper, '提交 OA').trigger('click')
    await flushPromises()
    expect(scroll).toHaveBeenCalled()
    expect((scroll.mock.contexts.at(-1) as HTMLElement).closest('#reimbursement-step-2')).not.toBeNull()
    if (mobile) expect(wrapper.findAll('.mobile-step-nav button')[2]!.attributes('aria-current')).toBe('step')
    expect(expense.items[0]?.amount).toBe('')
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('shows save failure and retries without losing the current edit', async () => {
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(new Error('连接暂时中断'))
    const { wrapper, expense } = await mountView()
    expense.items[0]!.description = '本页的新内容'
    await expect(saveCurrent(wrapper)).rejects.toThrow('连接暂时中断')
    await nextTick()
    const error = wrapper.get('[data-testid="autosave-error"]')
    expect(error.text()).toContain('保存失败')
    expect(error.text()).toContain('连接暂时中断')
    expect(wrapper.find('[data-testid="autosave-status"]').exists()).toBe(false)
    expect(expense.items[0]?.description).toBe('本页的新内容')
    await error.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    expect(updateReimbursementDraft).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('offers an in-page retry when locked-submission discovery fails before an idempotency key exists', async () => {
    const { wrapper } = await mountView()
    const submission = useReimbursementSubmissionStore()
    submission.activeDraftId = 'draft-1'
    submission.idempotencyKey = null
    submission.submission = null
    submission.requestError = '提交记录恢复失败，请稍后重试'
    submission.requestAction = 'discover'
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult())
    await nextTick()

    await visibleButton(wrapper, '重新查找提交记录').trigger('click')
    await flushPromises()

    expect(getOaReimbursementSubmissionForDraft).toHaveBeenCalledWith(
      'draft-1',
      { signal: expect.any(AbortSignal) },
    )
    expect((submission.submission as ReimbursementSubmission | null)?.submissionId).toBe('submission-1')
    wrapper.unmount()
  })

  it('does not turn an ordinary failed save into an endless automatic retry loop', async () => {
    vi.useFakeTimers()
    const { wrapper, expense } = await mountView()
    vi.mocked(updateReimbursementDraft).mockRejectedValue(new Error('连接暂时中断'))
    expense.items[0]!.description = '需要保留的修改'
    await nextTick()
    await vi.advanceTimersByTimeAsync(3000)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('保存失败')
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => [false, true].map((withMaterials) => ({ mobile, withMaterials }))))(
    'shows and submits the correct files for a subsidy-only claim, mobile=$mobile, materials=$withMaterials',
    async ({ mobile, withMaterials }) => {
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
      const restoredTrip = {
        relatedApprovalId: linkedApproval.processInstanceId, tripType: 'business' as const,
        startDate: linkedApproval.startDate, startTime: '09:00',
        endDate: linkedApproval.endDate, endTime: '18:00', policyConfirmed: false,
      }
      const totals = {
        expenseTotal: '0.00', subsidyTotal: '300.00', totalAmount: '300.00', receiptCount: 0,
        uppercaseAmount: '叁佰元整', subsidy: null, subsidies: [{
          relatedApprovalId: linkedApproval.processInstanceId, tripType: 'business' as const,
          calendarDays: 3, effectiveDays: '3.0', dailyRate: '100.00', total: '300.00',
        }],
      }
      serverDraft = makeDraft({
        input: {
          ...structuredClone(baseInput), accountingSourceVerified: true, items: [], trip: null, trips: [restoredTrip],
          editingState: { includeSubsidy: true, trip: restoredTrip, trips: [restoredTrip] },
        },
        totals, relatedApprovalCount: 1, relatedApprovals: [linkedApproval],
      })
      serverFiles = withMaterials ? [{ ...activeFile, role: 'ATTACHMENT_ONLY', ocrStatus: 'NOT_REQUESTED' }] : []
      vi.mocked(calculateTotals).mockResolvedValue(totals)
      const { wrapper, expense, router, drafts } = await mountView(undefined, false, mobile)
      await expense.refreshCalculations()
      await flushPromises()
      await openReviewStep(wrapper, mobile)
      expect(expense.items).toHaveLength(0)
      const attachments = wrapper.get('[data-testid="submission-attachments"]')
      expect(attachments.findAll('li').map((row) => row.text()))
        .toEqual(withMaterials ? ['票据汇总.pdf', '报销单.xlsx'] : ['报销单.xlsx'])
      drafts.pendingUploads = [{ id: 'uploading', name: '演示材料.pdf', status: 'WRITING' }]
      await nextTick()
      expect(wrapper.get('[data-testid="material-checklist"]').text()).toContain('还有 1 份材料尚未完成上传，暂不能预览报销单或提交 OA。')
      expect(visibleButton(wrapper, '去查看上传进度').exists()).toBe(true)
      expect(attachments.text()).not.toContain('材料上传完成后会显示附件清单。')
      expect(attachments.findAll('li')).toHaveLength(0)
      drafts.pendingUploads = []
      const savedFiles = drafts.files
      drafts.files = [...savedFiles, { ...activeFile, id: 'server-upload', status: 'WRITING' }]
      await nextTick()
      expect(attachments.text()).toContain('材料上传完成后会显示附件清单。')
      expect(attachments.findAll('li')).toHaveLength(0)
      drafts.files = savedFiles
      await nextTick()
      expense.categoryLoadError = '费用类别暂不可用'
      expense.categories = []
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledWith(
        expect.stringContaining(withMaterials ? '生成票据汇总 PDF 和报销单 Excel' : '生成报销单 Excel'),
        '提交报销申请', expect.anything(),
      )
      expect(markReimbursementDraftReviewReady).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).toHaveBeenCalledOnce()
      expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
      wrapper.unmount()
    },
  )

  it.each([false, true])('rejects an empty zero-subsidy submission, mobile=%s', async (mobile) => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    serverDraft = makeDraft({
      input: { ...structuredClone(baseInput), items: [] },
      relatedApprovalCount: 1, relatedApprovals: [linkedApproval],
      totals: { ...makeDraft().totals, expenseTotal: '0.00', totalAmount: '0.00', receiptCount: 0 },
    })
    serverFiles = []
    const { wrapper } = await mountView(undefined, false, mobile)
    await openReviewStep(wrapper, mobile)
    const attachments = wrapper.get('[data-testid="submission-attachments"]')
    expect(attachments.findAll('li')).toHaveLength(0)
    expect(attachments.text()).toContain('填写费用明细或核对出差补助')
    await visibleButton(wrapper, '提交 OA').trigger('click')
    await flushPromises()
    expect(confirm).not.toHaveBeenCalled()
    expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('saves input and travel selections before review and submits only once on double click', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const { wrapper } = await mountView()
    vi.mocked(updateReimbursementDraft).mockClear()
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()
    const submit = visibleButton(wrapper, '提交 OA')
    await Promise.all([submit.trigger('click'), submit.trigger('click')])
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    expect(updateReimbursementDraft).toHaveBeenCalled()
    expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledWith('draft-1', expect.any(Number), [selection], { signal: expect.any(AbortSignal) })
    expect(markReimbursementDraftReviewReady).toHaveBeenCalledWith('draft-1', expect.any(Number), { signal: expect.any(AbortSignal) })
    expect(submitOaReimbursement).toHaveBeenCalledOnce()
    expect(vi.mocked(submitOaReimbursement).mock.calls[0]?.[0]).toBe('draft-1')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    wrapper.unmount()
  })

  it('derives one subsidy period directly from each selected approval', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const { wrapper, expense, drafts } = await mountView()
    drafts.travelApprovals = [{
      ...linkedApproval,
      profileDisplayName: '境内出差',
      travelTypeOption: { value: 'business', label: '境内出差', key: null },
      companyOption: options.companyOptions[0]!,
      budgetCodeOption: options.budgetCodeOptions[0]!,
      unavailableReason: null,
      createdAt: '2026-08-30T00:00:00Z',
      finishedAt: '2026-08-31T00:00:00Z',
    }]
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    expense.includeSubsidy = true
    await flushPromises()

    expect(wrapper.findComponent(TravelApprovalSelectorStub).props()).toMatchObject({
      requiredStartDate: '',
      requiredEndDate: '',
    })
    expect(expense.subsidyTrips).toEqual([expect.objectContaining({
      relatedApprovalId: 'travel-instance-1',
      startDate: '2026-08-31',
      endDate: '2026-09-02',
    })])
    serverDraft.totals = { ...serverDraft.totals, subsidyTotal: '300.00', totalAmount: '344.89' }
    vi.mocked(calculateTotals).mockResolvedValue(serverDraft.totals)
    await expense.refreshCalculations()
    await visibleButton(wrapper, '提交 OA').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true])(
    'renders multiple travel periods as separate responsive rows (mobile=%s)',
    async (mobile) => {
      const { wrapper, expense } = await mountView(undefined, false, mobile)
      expense.subsidyTrips = [
        {
          relatedApprovalId: 'travel-instance-1', tripType: 'business',
          startDate: '2026-06-30', startTime: '09:00', endDate: '2026-07-03', endTime: '18:00',
        },
        {
          relatedApprovalId: 'travel-instance-2', tripType: 'business',
          startDate: '2026-07-04', startTime: '09:00', endDate: '2026-07-07', endTime: '18:00',
        },
      ]
      await nextTick()

      const summary = wrapper.get('[data-testid="derived-accounting-summary"]')
      expect(summary.findAll('dl')).toHaveLength(1)
      expect(summary.get('dl').classes().includes('derived-accounting-list--desktop')).toBe(!mobile)
      expect(summary.get('.travel-periods__count').text()).toBe('共 2 个时间段')
      const rows = summary.get('[data-testid="travel-periods"]').findAll('.travel-periods__item')
      expect(rows.map(row => row.text())).toEqual([
        '2026-06-30至2026-07-03',
        '2026-07-04至2026-07-07',
      ])
      expect(rows[1]?.attributes('aria-label')).toBe('2026-07-04 至 2026-07-07')

      expense.subsidyTrips = [{ ...expense.subsidyTrips[0]!, endDate: '2026-06-30' }]
      await nextTick()
      expect(summary.find('.travel-periods__count').exists()).toBe(false)
      expect(summary.get('[data-testid="travel-periods"]').findAll('time')).toHaveLength(1)
      wrapper.unmount()
    },
  )

  it('recalculates restored per-approval subsidies after workspace initialization', async () => {
    vi.useFakeTimers()
    const restoredTrip = {
      relatedApprovalId: linkedApproval.processInstanceId,
      tripType: 'business' as const,
      startDate: linkedApproval.startDate,
      startTime: '09:00',
      endDate: linkedApproval.endDate,
      endTime: '18:00',
      policyConfirmed: false,
    }
    serverDraft = makeDraft({
      input: {
        ...structuredClone(baseInput),
        trip: null,
        trips: [],
        editingState: {
          includeSubsidy: true,
          trip: { ...restoredTrip },
          trips: [{ ...restoredTrip }],
        },
      },
      relatedApprovalCount: 1,
      relatedApprovals: [linkedApproval],
    })
    vi.mocked(calculateTotals).mockResolvedValue({
      ...serverDraft.totals,
      subsidyTotal: '300.00',
      totalAmount: '344.89',
      subsidy: {
        relatedApprovalId: linkedApproval.processInstanceId,
        tripType: 'business', calendarDays: 3, effectiveDays: '3.0',
        dailyRate: '100.00', total: '300.00',
      },
      subsidies: [{
        relatedApprovalId: linkedApproval.processInstanceId,
        tripType: 'business', calendarDays: 3, effectiveDays: '3.0',
        dailyRate: '100.00', total: '300.00',
      }],
    })

    const { wrapper, expense } = await mountView()
    vi.mocked(calculateTotals).mockClear()
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()

    expect(calculateTotals).toHaveBeenCalledWith(
      [expect.objectContaining({ relatedApprovalId: linkedApproval.processInstanceId })],
      expect.any(Array),
    )
    expect(expense.totals?.subsidyTotal).toBe('300.00')
    wrapper.unmount()
    vi.useRealTimers()
  })

  it('recalculates when a per-approval departure or return period changes', async () => {
    vi.useFakeTimers()
    serverDraft = makeDraft({
      relatedApprovalCount: 1,
      relatedApprovals: [linkedApproval],
    })
    const { wrapper, expense } = await mountView()
    expense.setSubsidyIncluded(true)
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()
    vi.mocked(calculateTotals).mockClear()

    expense.subsidyTrips[0]!.startTime = '18:00'
    await nextTick()
    await vi.advanceTimersByTimeAsync(300)
    await flushPromises()

    expect(calculateTotals).toHaveBeenCalledWith(
      [expect.objectContaining({
        relatedApprovalId: linkedApproval.processInstanceId,
        startTime: '18:00',
      })],
      expect.any(Array),
    )
    wrapper.unmount()
    vi.useRealTimers()
  })

  it('blocks ride-hailing without a linked itinerary and foreign expenses without RMB confirmation', async () => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const { wrapper, expense } = await mountView()
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    expense.items[0]!.requiresItinerary = true
    await nextTick()
    await visibleButton(wrapper, '提交 OA').trigger('click')
    expect(confirm).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    expense.items[0]!.requiresItinerary = false
    expense.items[0]!.originalCurrency = 'VND'
    expense.items[0]!.originalAmount = '97600000'
    expense.items[0]!.cnyAmountConfirmed = false
    await nextTick()
    await visibleButton(wrapper, '提交 OA').trigger('click')
    expect(confirm).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([
    { amount: '500.00', category: 'office', railType: 'unknown', kind: 'other', linked: false, blocked: false },
    { amount: '500.01', category: 'office', railType: 'unknown', kind: 'other', linked: false, blocked: true },
    { amount: '900.00', category: 'rail_fare', railType: 'high_speed', kind: 'other', linked: false, blocked: false },
    { amount: '900.00', category: 'rail_fare', railType: 'emu', kind: 'other', linked: false, blocked: false },
    { amount: '900.00', category: 'rail_fare', railType: 'regular', kind: 'other', linked: false, blocked: false },
    { amount: '900.00', category: 'office', railType: 'unknown', kind: 'itinerary', linked: true, blocked: true },
    { amount: '900.00', category: 'office', railType: 'unknown', kind: 'payment_proof', linked: true, blocked: false },
  ] as const)('checks payments for single source tickets before review: %j', async ({ amount, category, railType, kind, linked, blocked }) => {
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    const { wrapper, expense } = await mountView()
    const drafts = useReimbursementDraftStore()
    expense.categories.push({ id: 'rail_fare', name: '火车票', order: 2, manualSelectable: true })
    Object.assign(expense.items[0]!, { category, amount, railType, receiptCount: 10, paymentProofFileIds: linked ? ['proof-1'] : [] })
    serverDraft.totals = { ...serverDraft.totals, expenseTotal: amount, totalAmount: amount, receiptCount: 1 }
    drafts.files.push({ ...activeFile, id: 'proof-1', role: 'ATTACHMENT_ONLY', attachmentKind: kind, ocrResult: null })
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()
    await visibleButton(wrapper, '提交 OA').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(blocked ? 0 : 1)
    expect(markReimbursementDraftReviewReady).toHaveBeenCalledTimes(blocked ? 0 : 1)
    expect(submitOaReimbursement).toHaveBeenCalledTimes(blocked ? 0 : 1)
    wrapper.unmount()
  })

  it('autosaves payment and itinerary associations through the existing save queue', async () => {
    vi.useFakeTimers()
    const { wrapper, expense } = await mountView()
    expense.items[0]!.paymentProofFileIds = ['payment-1']
    expense.items[0]!.itineraryFileIds = ['itinerary-1']
    expense.items[0]!.railType = 'unknown'
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(vi.mocked(updateReimbursementDraft).mock.calls[0]?.[2].items[0]).toMatchObject({
      paymentProofFileIds: ['payment-1'], itineraryFileIds: ['itinerary-1'], railType: 'unknown',
    })
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => [false, true].map(hydrated => ({ mobile, hydrated }))))(
    'waits for all persisted OCR before saving after reopening, mobile=$mobile hydrated=$hydrated', async ({ mobile, hydrated }) => {
      vi.useFakeTimers()
      const input = canonicalNoSubsidyInput()
      const originalItem = input.items[0]!
      serverDraft.input = { ...input, items: [] }
      const complete = ['file-1', 'file-2'].map((id, sortOrder) => reimbursementFileFixture({
        id, sortOrder, ocrStatus: 'COMPLETE',
        ocrResult: {
          fileId: id, type: 'invoice', categoryId: originalItem.category, categoryName: '其他',
          date: originalItem.date, description: originalItem.description, amount: originalItem.amount,
          receiptCount: 1, source: 'ocr', confidence: '0.95', warnings: [], status: 'recognized', error: null,
        },
      }))
      const running = complete.map(file => reimbursementFileFixture({
        id: file.id, sortOrder: file.sortOrder, role: 'ATTACHMENT_ONLY', ocrStatus: 'RUNNING',
        materialClassification: { status: 'pending', kind: 'unknown', reason: null, pageCount: 1 },
      }))
      serverFiles = [hydrated ? complete[0]! : running[0]!, running[1]!]
      const savedFiles = hydrated ? complete.slice(0, 1) : complete
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision) => {
        serverDraft = {
          ...serverDraft, revision: revision + 1,
          input: { ...serverDraft.input, items: savedFiles.map(file => ({ ...originalItem, sourceFileId: file.id })) },
        }
        return serverDraft
      })
      const { wrapper, expense, router } = await mountView(undefined, true, mobile)
      try {
        serverFiles = [complete[0]!, running[1]!]
        await vi.advanceTimersByTimeAsync(3200)
        expect(expense.items.map(item => item.sourceFileId)).toEqual(hydrated ? ['file-1'] : [])
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
        if (hydrated) {
          await router.push(mobile ? '/m/settings' : '/admin/settings')
          expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
          expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
          expect(wrapper.get('[data-testid="autosave-status"]').text()).toContain('待保存')
        }

        serverFiles = hydrated ? [complete[0]!, { ...running[1]!, ocrStale: true }] : complete
        await vi.advanceTimersByTimeAsync(3200)
        expect(updateReimbursementDraft).toHaveBeenCalledOnce()
        const savedInput = vi.mocked(updateReimbursementDraft).mock.calls[0]?.[2]
        expect(savedInput?.items.map(item => item.sourceFileId)).toEqual(savedFiles.map(file => file.id))
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('autosaves receipt-only edits and restores manual attachments (mobile=%s)', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    delete serverDraft.input.items[0]!.sourceFileId
    serverFiles = [{ ...activeFile, role: 'ATTACHMENT_ONLY', attachmentKind: 'other', ocrStatus: 'NOT_REQUESTED', ocrResult: null }]
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    await vi.advanceTimersByTimeAsync(650)
    vi.mocked(updateReimbursementDraft).mockClear()
    expense.items[0]!.receiptAttachmentFileIds = ['file-1']
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(serverDraft.input.items[0]?.receiptAttachmentFileIds).toEqual(['file-1'])
    expect(serverDraft.input.items[0]?.amount).toBe('44.89')
    wrapper.unmount()
    const restored = await mountView(undefined, false, mobile)
    expect(restored.expense.items[0]?.receiptAttachmentFileIds).toEqual(['file-1'])
    vi.mocked(updateReimbursementDraft).mockClear()
    restored.expense.items[0]!.receiptAttachmentFileIds = []
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(serverDraft.input.items[0]?.receiptAttachmentFileIds ?? []).toEqual([])
    restored.wrapper.unmount()
  })

  it('keeps interactions locked during confirmation and reopens editing after cancellation', async () => {
    const confirmation = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    vi.spyOn(ElMessageBox, 'confirm').mockReturnValueOnce(confirmation.promise)
    const { wrapper } = await mountView()
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()
    void visibleButton(wrapper, '提交 OA').trigger('click')
    await vi.waitFor(() => expect(ElMessageBox.confirm).toHaveBeenCalledOnce())
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(wrapper.findComponent(TravelApprovalSelectorStub).props('readonly')).toBe(true)
    confirmation.reject('cancel')
    await flushPromises()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => (['excel_only', 'bundle_and_excel'] as const)
    .map((attachmentMode) => ({ mobile, attachmentMode }))))(
    'restores the frozen attachment summary after cleanup, mobile=$mobile, mode=$attachmentMode',
    async ({ mobile, attachmentMode }) => {
      const trip = {
        relatedApprovalId: linkedApproval.processInstanceId, tripType: 'same_city_project' as const,
        startDate: linkedApproval.startDate, startTime: '09:00',
        endDate: linkedApproval.endDate, endTime: '18:00', policyConfirmed: false,
        attendanceDates: [linkedApproval.startDate],
      }
      serverDraft = makeDraft({
        status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z', attachmentMode,
        input: {
          ...structuredClone(baseInput), items: [], trip: null, trips: [trip],
          editingState: { includeSubsidy: true, trip, trips: [trip] },
        },
        totals: {
          expenseTotal: '0.00', subsidyTotal: '300.00', totalAmount: '300.00', receiptCount: 0,
          uppercaseAmount: '叁佰元整', subsidy: null, subsidies: [],
        },
        relatedApprovalCount: 1, relatedApprovals: [linkedApproval],
      })
      serverFiles = attachmentMode === 'bundle_and_excel' ? [{ ...activeFile, status: 'PURGED' }] : []
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
        status: 'SUBMITTED', statusVersion: 8, processInstanceId: 'oa-process-1', pollAfterMs: 0,
      }))
      const { wrapper } = await mountView(undefined, false, mobile, true)
      expect(wrapper.get('.submitted-receipt').text()).toContain('¥300.00')
      expect(wrapper.get('.receipt-attachment-summary').text()).toBe(attachmentMode === 'excel_only'
        ? 'OA 附件：报销单.xlsx'
        : 'OA 附件：票据汇总.pdf、报销单.xlsx')
      const actions = wrapper.get('.submitted-receipt-actions')
      expect(actions.findAll('button').map((button) => button.text()))
        .toEqual(mobile ? ['打开 Excel'] : ['预览 Excel'])
      expect(wrapper.get('.hero-links').element.contains(visibleButton(wrapper, '新开一笔').element)).toBe(true)
      expect(wrapper.findAll('button').filter((button) => button.text() === '新开一笔')).toHaveLength(1)
      expect(wrapper.get('.submitted-receipt-toolbar').find('.receipt-attachment-summary').exists()).toBe(!mobile)
      expect(wrapper.findComponent(TripSubsidyCardStub).props('approvalTripType')).toBe('same_city_project')
      expect(calculateTotals).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      wrapper.unmount()
    },
  )

  it.each([false, true])('loads and retries the locked receipt before enabling Excel, mobile=%s', async (mobile) => {
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
    serverDraft = makeDraft({
      input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
    })
    vi.mocked(submitOaReimbursement).mockImplementationOnce(async (_draftId, revision) => {
      serverDraft = {
        ...serverDraft, status: 'LOCKED', revision: revision + 1, attachmentMode: 'bundle_and_excel',
        totals: { ...serverDraft.totals, subsidyTotal: '100.00', totalAmount: '144.89' },
        submittedDetails: { employeeName: '提交时姓名', companyLabel: '提交时公司',
          budgetLabel: '提交时预算', travelTypeLabel: '提交时出差类别' },
      }
      vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('回执暂时读取失败'))
      return submissionResult({ status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0 })
    })
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile, true)
    await openReviewStep(wrapper, mobile)
    await visibleButton(wrapper, '提交 OA').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-testid="submitted-receipt-loading"]').get('.el-alert--error').text()).toContain('回执暂时读取失败')
    expect(wrapper.find('.submitted-receipt').exists()).toBe(false)
    expect(wrapper.find('.editor-fieldset').exists()).toBe(false)
    await visibleButton(wrapper, '重新读取回执').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.revision).toBe(serverDraft.revision)
    expect(expense.totals?.subsidyTotal).toBe('100.00')
    const receipt = wrapper.get('.submitted-receipt')
    for (const value of ['¥144.89', '提交时姓名', '提交时公司', '提交时预算', '提交时出差类别']) {
      expect(receipt.text()).toContain(value)
    }
    const approvalDetails = receipt.get('.receipt-approvals')
    for (const value of ['审批编号', linkedApproval.businessId,
      linkedApproval.startDate, linkedApproval.endDate, '提交时出差类别']) {
      expect(approvalDetails.text()).toContain(value)
    }
    expect(approvalDetails.get('[aria-label="出差日期"]').text()).toContain(linkedApproval.startDate)
    expect(approvalDetails.get('[aria-label="出差类别"]').text()).toContain('提交时出差类别')
    expect(approvalDetails.get('.approval-accounting-line').text()).toBe('提交时公司 · 提交时预算')
    expect(approvalDetails.get('[aria-label="所属公司"]').text()).toBe('提交时公司')
    expect(approvalDetails.get('[aria-label="预算代码与项目"]').text()).toBe('提交时预算')
    expect(visibleButton(wrapper, mobile ? '打开 Excel' : '预览 Excel').attributes('disabled')).toBeUndefined()
    wrapper.findComponent(ExpenseItemsCardStub).vm.$emit('refresh-draft')
    await flushPromises()
    expect(getReimbursementDraft).toHaveBeenCalledTimes(4)
    expect(submitOaReimbursement).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true])('keeps the materials step mounted when saved content fails to reload and can retry, mobile=%s', async mobile => {
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      const materials = wrapper.getComponent(ExpenseItemsCardStub)
      const card = materials.element
      expect(materials.isVisible()).toBe(true)
      const read = deferred<ReimbursementDraft>()
      vi.mocked(getReimbursementDraft).mockReturnValueOnce(read.promise)
      drafts.mutationError = '重新识别后需要读取已保存报销'
      materials.vm.$emit('refresh-draft')
      await nextTick()
      expect(materials.props('refreshingDraft')).toBe(true)
      expect(materials.props('readonly')).toBe(true)
      expect(card.isConnected).toBe(true)
      read.reject(new Error('读取已保存报销失败，请重试'))
      await flushPromises()
      expect(materials.props('draftRefreshError')).toContain('读取已保存报销失败')
      expect(materials.props('refreshingDraft')).toBe(false)
      expect(materials.isVisible()).toBe(true)
      drafts.mutationError = ''
      drafts.mutationError = '另一份材料需要读取已保存报销'
      await nextTick()
      expect(materials.props('draftRefreshError')).toBe('')
      materials.vm.$emit('refresh-draft')
      await flushPromises()
      expect(card.isConnected).toBe(true)
      expect(materials.props('draftRefreshError')).toBe('')
      expect(materials.props('readonly')).toBe(false)
      expect(materials.isVisible()).toBe(true)
      expect(drafts.mutationError).toBe('')
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('preserves the local upload retry when material status reports a newer draft, mobile=%s', async mobile => {
    serverDraft.input = canonicalNoSubsidyInput()
    vi.mocked(uploadReimbursementDraftFile).mockRejectedValueOnce(new Error('合成上传失败'))
    const { wrapper, drafts } = await mountView(undefined, true, mobile)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      const file = new File(['synthetic'], '待重试的票据.pdf', { type: 'application/pdf' })
      const input = wrapper.get<HTMLInputElement>('[data-testid="durable-expense-input"]')
      Object.defineProperty(input.element, 'files', { configurable: true, value: [file] })
      await input.trigger('change')
      await flushPromises()
      const retry = () => visibleButton(wrapper, '重试上传').element
      const originalRetry = retry()
      const pending = { id: 'pending', name: '另一份上传.pdf', status: 'WRITING' as const }
      drafts.pendingUploads = [pending]
      await nextTick()
      const newerFiles = { draftId: serverDraft.id, revision: serverDraft.revision + 1, items: serverFiles }
      vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce(newerFiles)
      const read = deferred<ReimbursementDraft>()
      vi.mocked(getReimbursementDraft).mockReturnValueOnce(read.promise)
      const refresh = visibleButton(wrapper, '刷新材料状态')
      const refreshButton = refresh.element as HTMLButtonElement
      refreshButton.focus()
      await refresh.trigger('click')
      await nextTick()
      expect(retry()).toBe(originalRetry)
      expect(document.activeElement).toBe(refresh.element)
      read.reject(new Error('合成最新材料回读失败'))
      await flushPromises()
      expect(wrapper.text()).toContain('合成最新材料回读失败')
      expect(retry()).toBe(originalRetry)
      expect(document.activeElement).toBe(refresh.element)
      serverDraft = { ...serverDraft, revision: newerFiles.revision }
      vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce(newerFiles)
      await refresh.trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.revision).toBe(newerFiles.revision)
      expect(wrapper.text()).not.toContain('合成最新材料回读失败')
      expect(retry()).toBe(originalRetry)
      expect(visibleButton(wrapper, '重试上传').attributes('disabled')).toBeUndefined()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps all unuploaded files through a batch revision conflict, mobile=%s', async mobile => {
    serverDraft.input = canonicalNoSubsidyInput()
    const upload = vi.mocked(uploadReimbursementDraftFile)
    upload.mockRejectedValueOnce(new Error('合成首份上传失败')).mockImplementationOnce(async () => {
      serverDraft = { ...serverDraft, revision: serverDraft.revision + 1 }
      throw { isAxiosError: true, response: { status: 409, data: {
        error: { code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT', message: '报销内容已更新' },
      } } }
    })
    const { wrapper } = await mountView(undefined, true, mobile)
    try {
      if (mobile) await wrapper.findAll('.mobile-step-nav button').at(-2)!.trigger('click')
      const input = wrapper.get<HTMLInputElement>('[data-testid="durable-expense-input"]')
      const add = async (files: File[]) => {
        Object.defineProperty(input.element, 'files', { configurable: true, value: files })
        await input.trigger('change')
        await flushPromises()
      }
      const files = ['待重试原件.pdf', '遇到冲突的原件.pdf', '尚未上传的原件.pdf']
        .map(name => new File(['synthetic'], name, { type: 'application/pdf' }))
      await add([files[0]!])
      await add(files.slice(1))
      expect(upload).toHaveBeenCalledTimes(2)
      const failureRows = () => wrapper.findAll('.batch-file--upload-failed')
      expect(failureRows()).toHaveLength(3)
      await wrapper.get('[data-testid="autosave-error"] button').trigger('click')
      await flushPromises()
      expect(failureRows()).toHaveLength(3)
      const queued = failureRows().find(row => row.text().includes(files[2]!.name))!
      const retry = queued.findAll('button').find(button => button.text() === '重试上传')!
      expect(retry.attributes('disabled')).toBeUndefined()
      upload.mockRejectedValueOnce(new Error('合成重试仍未完成'))
      await retry.trigger('click')
      await flushPromises()
      expect(upload.mock.calls[2]?.[2]).toBe(files[2])
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('refreshes upload status without discarding edits and flags a changed revision, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '本页未保存的费用说明'
    drafts.pendingUploads = [{ id: 'pending', name: '演示材料.pdf', status: 'WRITING' }]
    await nextTick()
    const materials = wrapper.findComponent(ExpenseItemsCardStub)
    const refreshed = deferred<Awaited<ReturnType<typeof listReimbursementDraftFiles>>>()
    const readCount = vi.mocked(listReimbursementDraftFiles).mock.calls.length
    vi.mocked(listReimbursementDraftFiles).mockReturnValueOnce(refreshed.promise)
    materials.vm.$emit('refresh-material-status')
    materials.vm.$emit('refresh-material-status')
    await nextTick()
    expect(materials.props('refreshingMaterialStatus')).toBe(true)
    expect(listReimbursementDraftFiles).toHaveBeenCalledTimes(readCount + 1)
    refreshed.resolve({ draftId: serverDraft.id, revision: serverDraft.revision, items: [] })
    await flushPromises()
    expect(materials.props('refreshingMaterialStatus')).toBe(false)
    expect(drafts.pendingUploads).toHaveLength(0)
    expect(expense.items[0]?.description).toBe('本页未保存的费用说明')
    vi.mocked(listReimbursementDraftFiles).mockResolvedValueOnce({
      draftId: serverDraft.id, revision: serverDraft.revision + 1, items: [activeFile],
    })
    materials.vm.$emit('refresh-material-status')
    await flushPromises()
    expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('核对最新报销内容')
    expect(expense.items[0]?.description).toBe('本页未保存的费用说明')
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true])('defers a newer material revision while a fee editor is open, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, true, mobile)
    await vi.advanceTimersByTimeAsync(650)
    if (mobile) await wrapper.findAll('.mobile-step-nav button')[2]!.trigger('click')
    drafts.pendingUploads = [{ id: 'pending', name: '演示材料.pdf', status: 'WRITING' }]
    await nextTick()
    const refreshed = deferred<Awaited<ReturnType<typeof listReimbursementDraftFiles>>>()
    vi.mocked(listReimbursementDraftFiles).mockReturnValueOnce(refreshed.promise)
    await visibleButton(wrapper, '刷新材料状态').trigger('click')
    const row = wrapper.get(mobile ? '.expense-mobile-card' : '.el-table__row')
    await row.get('[data-testid="edit-expense-item"]').trigger('click')
    const editor = wrapper.get('.el-dialog textarea')
    await editor.setValue('刷新期间填写的费用说明')

    serverDraft = { ...serverDraft, revision: serverDraft.revision + 1 }
    refreshed.resolve({ draftId: serverDraft.id, revision: serverDraft.revision, items: serverFiles })
    await flushPromises()
    expect(wrapper.get<HTMLTextAreaElement>('.el-dialog textarea').element.value).toBe('刷新期间填写的费用说明')
    expect(drafts.currentDraft?.revision).toBe(serverDraft.revision - 1)
    await visibleButton(wrapper, '保存').trigger('click')
    await flushPromises()
    await vi.advanceTimersByTimeAsync(650)
    expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('核对最新报销内容')
    expect(expense.items[0]?.description).toBe('刷新期间填写的费用说明')
    expect(serverDraft.input.items[0]?.description).not.toBe('刷新期间填写的费用说明')
    wrapper.unmount()
  })

  it.each([false, true])('reads a newer revision when background OCR finishes, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    serverFiles = [{ ...activeFile, ocrStatus: 'RUNNING' }]
    const { wrapper, drafts } = await mountView(undefined, true, mobile)
    await vi.advanceTimersByTimeAsync(650)
    serverDraft = { ...serverDraft, revision: serverDraft.revision + 1 }
    serverFiles = [{ ...activeFile, ocrStatus: 'COMPLETE' }]

    await vi.advanceTimersByTimeAsync(2500)
    await flushPromises()
    expect(drafts.currentDraft?.revision).toBe(serverDraft.revision)
    expect(drafts.files[0]?.ocrStatus).toBe('COMPLETE')
    expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('offers save retry when changing department cannot save local edits, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts, expense } = await mountView((auth) => {
      auth.session!.departments.push({ id: '200', name: '另一演示部门' })
    }, false, mobile)
    drafts.travelApprovals = [{
      ...linkedApproval, originatorDepartmentId: '200', profileDisplayName: '境内出差',
      travelTypeOption: { value: 'business', label: '境内出差', key: null },
      companyOption: options.companyOptions[0]!, budgetCodeOption: options.budgetCodeOptions[0]!,
      unavailableReason: null, createdAt: '2026-08-30T00:00:00Z', finishedAt: '2026-08-31T00:00:00Z',
    }]
    expense.items[0]!.description = '切换部门前的本页输入'
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(new Error('保存连接中断'))
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()

    expect(selectDepartmentFromTravelApproval).not.toHaveBeenCalled()
    expect(wrapper.findAll('button').some((button) => button.text() === '重新加载')).toBe(false)
    expect(expense.items[0]?.description).toBe('切换部门前的本页输入')
    await visibleButton(wrapper, '重试保存').trigger('click')
    await flushPromises()
    expect(serverDraft.input.items[0]?.description).toBe('切换部门前的本页输入')
    wrapper.unmount()
  })

  it.each([false, true])('keeps dirty input when a template change makes the page readonly, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense, drafts, router } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '新版模板加载前的编辑'
    drafts.reimbursementOptions = { ...options, templateConfigVersion: options.templateConfigVersion + 1 }
    await nextTick()
    await router.push(mobile ? '/m/settings' : '/admin/settings')
    expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(expense.items[0]?.description).toBe('新版模板加载前的编辑')
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).map(kind => ({ mobile, kind }))))(
    'opens settings from an unconfigured blank workspace without a discard warning, mobile=$mobile kind=$kind',
    async ({ mobile, kind }) => {
      vi.useFakeTimers()
      const unavailable = Object.assign(new Error('请先配置 OA 表单'), {
        isAxiosError: true,
        response: { data: { error: { code: kind === 'general' ? 'OA_GENERAL_TEMPLATE_NOT_CONFIGURED' : 'OA_TEMPLATE_NOT_CONFIGURED' } } },
      })
      vi.mocked(getOaReimbursementOptions).mockRejectedValue(unavailable)
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
      const { wrapper, drafts, router } = await mountView(() => {
        useReimbursementDraftStore().reimbursementKind = kind
      }, false, mobile)
      try {
        expect(drafts.currentDraft).toBeNull()
        const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
        await router.push(mobile ? '/m/settings' : '/admin/settings')
        expect(confirm).not.toHaveBeenCalled()
        expect(router.currentRoute.value.path).toBe(mobile ? '/m/settings' : '/admin/settings')
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).map(kind => ({ mobile, kind }))))(
    'opens settings after switching to an unconfigured empty reimbursement type, mobile=$mobile kind=$kind',
    async ({ mobile, kind }) => {
      vi.useFakeTimers()
      const sourceKind = kind === 'general' ? 'travel' : 'general'
      serverDraft = makeDraft({ kind: sourceKind, input: canonicalNoSubsidyInput(),
        ...(sourceKind === 'travel' ? { relatedApprovals: [linkedApproval], relatedApprovalCount: 1 } : {}) })
      const unavailable = Object.assign(new Error('请先配置 OA 表单'), {
        isAxiosError: true,
        response: { data: { error: { code: kind === 'general' ? 'OA_GENERAL_TEMPLATE_NOT_CONFIGURED' : 'OA_TEMPLATE_NOT_CONFIGURED' } } },
      })
      vi.mocked(getOaReimbursementOptions).mockImplementation(async request => {
        if ((request?.kind ?? 'travel') === kind) throw unavailable
        return options
      })
      const { wrapper, drafts, router } = await mountView(() => {
        useReimbursementDraftStore().reimbursementKind = sourceKind
      }, false, mobile)
      try {
        expect(drafts.currentDraft?.id).toBe(serverDraft.id)
        await wrapper.get(`[data-testid="switch-${kind}"]`).trigger('click')
        await flushPromises()
        expect(drafts.reimbursementKind).toBe(kind)
        expect(drafts.currentDraft).toBeNull()
        const sourceInput = structuredClone(serverDraft.input)
        vi.mocked(updateReimbursementDraft).mockClear()
        const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
        await router.push(mobile ? '/m/settings' : '/admin/settings')
        expect(confirm).not.toHaveBeenCalled()
        expect(router.currentRoute.value.path).toBe(mobile ? '/m/settings' : '/admin/settings')
        expect(createReimbursementDraft).not.toHaveBeenCalled()
        expect(updateReimbursementDraft).not.toHaveBeenCalled()
        expect(serverDraft.input).toEqual(sourceInput)
        expect(serverFiles).toEqual([activeFile])
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).map(kind => ({ mobile, kind }))))('lets an administrator enter settings to repair unavailable OA templates after confirming unsaved input, mobile=$mobile kind=$kind', async ({ mobile, kind }) => {
    serverDraft = makeDraft({ kind, input: canonicalNoSubsidyInput() })
    const unavailable = Object.assign(new Error('请先确认 OA 表单'), {
      isAxiosError: true,
      response: { data: { error: { code: 'OA_TEMPLATE_CONFIRMATION_REQUIRED', message: '请先确认 OA 表单' } } },
    })
    vi.mocked(getOaReimbursementOptions).mockRejectedValue(unavailable)
    const { wrapper, expense, router } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = kind
    }, false, mobile)
    expense.items[0]!.description = '表单不可用时仍保留的本页说明'
    await nextTick()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValueOnce(undefined as never)
    await router.push(mobile ? '/m/settings' : '/admin/settings')
    expect(confirm).toHaveBeenCalledOnce()
    expect(router.currentRoute.value.path).toBe(mobile ? '/m/settings' : '/admin/settings')
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    expect(serverDraft.input.items[0]?.description).not.toBe('表单不可用时仍保留的本页说明')
    wrapper.unmount()
  })

  it.each([false, true])('opens template settings from a blocked restored draft without treating normalization as an edit, mobile=%s', async (mobile) => {
    const unavailable = Object.assign(new Error('请先确认 OA 表单'), {
      isAxiosError: true,
      response: { data: { error: { code: 'OA_TEMPLATE_CONFIRMATION_REQUIRED', message: '请先确认 OA 表单' } } },
    })
    vi.mocked(getOaReimbursementOptions).mockRejectedValue(unavailable)
    const { wrapper, router } = await mountView(undefined, false, mobile)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
    const warning = vi.spyOn(shortNotice, 'warning')
    await visibleButton(wrapper, '重新检查表单').trigger('click')
    await flushPromises()
    expect(getOaReimbursementOptions).toHaveBeenCalledTimes(2)
    expect(wrapper.get('[data-attention-target="options"]').text()).toContain('请前往系统设置确认 OA 表单')
    expect(warning).not.toHaveBeenCalled()
    await visibleButton(wrapper, '前往系统设置确认表单').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe(mobile ? '/m/settings' : '/admin/settings')
    expect(router.currentRoute.value.hash).toBe('#oa-template-catalog')
    expect(confirm).not.toHaveBeenCalled()
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    vi.mocked(getOaReimbursementOptions).mockResolvedValue(options)
    await router.push(mobile ? '/m' : '/')
    await flushPromises()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).map(kind => ({ mobile, kind }))))('keeps real unsaved input when the administrator cancels opening template settings, mobile=$mobile kind=$kind', async ({ mobile, kind }) => {
    serverDraft = makeDraft({ kind, input: canonicalNoSubsidyInput() })
    const { wrapper, expense, drafts, router } = await mountView(() => {
      useReimbursementDraftStore().reimbursementKind = kind
    }, false, mobile)
    expense.items[0]!.description = '需要保留的本页修改'
    drafts.reimbursementOptionsError = 'OA 表单需要确认'
    drafts.reimbursementOptionsErrorCode = 'OA_TEMPLATE_CONFIRMATION_REQUIRED'
    await nextTick()
    vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
    await router.push(mobile ? '/m/settings' : '/admin/settings')
    expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
    expect(expense.items[0]?.description).toBe('需要保留的本页修改')
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('asks a non-administrator to contact an administrator when OA confirmation is required, mobile=%s', async (mobile) => {
    const { wrapper, drafts } = await mountView((auth) => { auth.session!.isAdmin = false }, false, mobile)
    drafts.reimbursementOptionsError = 'OA 表单需要确认'
    drafts.reimbursementOptionsErrorCode = 'OA_TEMPLATE_CONFIRMATION_REQUIRED'
    await nextTick()
    expect(wrapper.text()).toContain('请联系管理员确认 OA 表单')
    expect(wrapper.findAll('button').some((button) => button.text() === '前往系统设置确认表单')).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('makes invalid accounting options actionable from the review step, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({
      input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
    })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    await openReviewStep(wrapper, mobile)
    drafts.reimbursementOptions = { ...options, budgetCodeOptions: [] }
    await nextTick()
    const recovery = wrapper.get('[data-testid="accounting-options-recovery"]')
    expect(recovery.isVisible()).toBe(true)
    expect(visibleButton(wrapper, '提交 OA').attributes()).toHaveProperty('disabled')
    await recovery.get('button').trigger('click')
    await flushPromises()
    expect(getOaReimbursementOptions).toHaveBeenCalledTimes(2)
    if (mobile) expect(wrapper.get('[data-testid="mobile-approval-step"]').isVisible()).toBe(true)
    wrapper.unmount()
  })

  it('restores completed OA without another POST and lets the employee start another reimbursement', async () => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z' })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'SUBMITTED', statusVersion: 8, processInstanceId: 'oa-process-1',
      businessId: 'OA-20260904001', approvalUrl: 'dingtalk://dingtalkclient/action/openapp?process=oa-process-1',
      pollAfterMs: 0, submittedAt: '2026-09-04T00:03:00Z',
    }))
    const { wrapper, drafts } = await mountView()
    expect(getOaReimbursementSubmissionForDraft).toHaveBeenCalledWith('draft-1', { signal: expect.any(AbortSignal) })
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('OA-20260904001')
    expect(wrapper.get('[data-testid="approval-link"]').attributes('href')).toContain('oa-process-1')
    expect(wrapper.find('[data-testid="autosave-status"]').exists()).toBe(false)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(wrapper.findComponent(ExpenseItemsCardStub).isVisible()).toBe(true)
    expect(wrapper.find('[data-testid="reimbursement-basics-card"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('查看上笔明细')
    expect(wrapper.get('.submitted-receipt').text()).toContain('¥44.89')
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('draft-created')
    expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('restores a locked OA submission even when the current template options are unavailable', async () => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z' })
    vi.mocked(getOaReimbursementOptions).mockRejectedValue(new Error('当前 OA 模板尚未确认'))
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'SUBMITTED', statusVersion: 8, processInstanceId: 'oa-process-1',
      businessId: 'OA-20260904001', approvalUrl: 'dingtalk://approval/oa-process-1',
      pollAfterMs: 0, submittedAt: '2026-09-04T00:03:00Z',
    }))

    const { wrapper } = await mountView()

    expect(getOaReimbursementSubmissionForDraft).toHaveBeenCalledWith(
      'draft-1', { signal: expect.any(AbortSignal) },
    )
    expect(wrapper.text()).toContain('OA-20260904001')
    expect(wrapper.get('[data-testid="approval-link"]').attributes('href')).toContain('oa-process-1')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(calculateTotals).not.toHaveBeenCalled()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('hides the unsupported OA deep link in the mobile presentation', async () => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z' })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'SUBMITTED', statusVersion: 8, processInstanceId: 'oa-process-1',
      businessId: 'OA-20260904001', approvalUrl: 'dingtalk://dingtalkclient/action/openapp?process=oa-process-1',
      pollAfterMs: 0, submittedAt: '2026-09-04T00:03:00Z',
    }))

    const { wrapper } = await mountView(undefined, false, true)

    expect(wrapper.text()).toContain('OA-20260904001')
    expect(wrapper.find('[data-testid="approval-link"]').exists()).toBe(false)
    expect(wrapper.text()).not.toContain('打开钉钉 OA')
    expect(wrapper.find('[data-testid="mobile-review-step"]').exists()).toBe(false)
    expect(wrapper.find('.mobile-step-nav').exists()).toBe(false)
    expect(wrapper.findComponent(ExpenseItemsCardStub).isVisible()).toBe(true)
    expect(visibleButton(wrapper, '新开一笔').isVisible()).toBe(true)

    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()

    expect(wrapper.get('[data-testid="mobile-approval-step"]').isVisible()).toBe(true)
    expect(wrapper.findAll('.mobile-step-nav button')[0]!.attributes('aria-current')).toBe('step')
    wrapper.unmount()
  })

  it.each([false, true])('directs the employee to DingTalk when the approval instance is unknown, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'MANUAL_REVIEW', statusVersion: 6, pollAfterMs: 0,
      error: { code: 'OA_CREATE_OUTCOME_UNKNOWN', message: '审批创建结果需要核验', requestId: 'oa-synthetic-ref' },
    }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      const panel = wrapper.get('[data-testid="submission-status"]')
      expect(panel.text()).toContain('提交结果待核对')
      expect(panel.text()).toContain('钉钉 OA 的「我发起的」')
      expect(panel.text()).toContain('同一笔费用请等原提交核对完成后再处理')
      expect(panel.text()).toContain('报销其他费用可点右上角「新开一笔」')
      expect(panel.text()).toContain('审批创建结果需要核验')
      expect(panel.find('button[aria-label="复制提交编号"]').exists()).toBe(true)
      expect(panel.find('button[aria-label="复制请求编号"]').exists()).toBe(true)
      expect(panel.text()).not.toContain('刷新提交进度')
      expect(panel.text()).not.toContain('重新核对')
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([
    { mobile: false, processInstanceId: undefined },
    { mobile: true, processInstanceId: undefined },
    { mobile: false, processInstanceId: 'oa-process-1' },
    { mobile: true, processInstanceId: 'oa-process-1' },
  ])('reads a pending OA result on return without resubmitting, %j', async ({ mobile, processInstanceId }) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'MANUAL_REVIEW', statusVersion: 6, pollAfterMs: 0, processInstanceId,
    }))
    vi.mocked(getOaReimbursementSubmission).mockResolvedValue(submissionResult({
      status: 'FAILED_FINAL', statusVersion: 7, pollAfterMs: 0, recoveryAvailability: 'expired',
      error: { code: 'NOT_CREATED', message: '审批未创建', requestId: 'oa-expired-source' },
    }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('提交结果待核对')
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      await flushPromises()
      const panel = wrapper.get('[data-testid="submission-status"]')
      expect(panel.text()).toContain('保留的材料已过期')
      expect(panel.text()).toContain('oa-expired-source')
      expect(panel.text()).not.toContain('保留内容重新处理')
      expect(getOaReimbursementSubmission).toHaveBeenCalledOnce()
      expect(recheckOaReimbursementSubmission).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('can recheck a known OA instance without resubmitting, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'MANUAL_REVIEW', statusVersion: 6, pollAfterMs: 0, processInstanceId: 'oa-process-1',
      error: { code: 'OA_READBACK_MISMATCH', message: '审批回读内容与提交快照不一致', requestId: 'oa-synthetic-ref' },
    }))
    vi.mocked(recheckOaReimbursementSubmission).mockResolvedValue(submissionResult({
      status: 'VERIFYING', statusVersion: 7, processInstanceId: 'oa-process-1', pollAfterMs: 60000,
    }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      expect(wrapper.get('[data-testid="submission-status"]').text()).not.toContain('确认审批未创建后')
      await visibleButton(wrapper, '重新核对（不会重复提交）').trigger('click')
      await flushPromises()
      expect(recheckOaReimbursementSubmission).toHaveBeenCalledWith('submission-1', expect.objectContaining({ signal: expect.any(AbortSignal) }))
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows OA reconciliation quota and reference before and after deadline, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5 })
    const requestId = 'oa-synthetic-quota-ref'
    const quota = '钉钉企业 API 调用额度已用尽'
    const waitingMessage = `${quota}。审批创建结果仍在核对，请管理员检查额度。额度恢复后系统将继续核对`
    const manualMessage = `${quota}。安全核对期已结束，请联系管理员核对审批结果`
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'RECONCILING', statusVersion: 5,
      error: { code: 'DINGTALK_API_QUOTA_EXCEEDED', message: waitingMessage, requestId },
    }))
    vi.mocked(getOaReimbursementSubmission).mockResolvedValue(submissionResult({
      status: 'MANUAL_REVIEW', statusVersion: 6,
      error: { code: 'DINGTALK_API_QUOTA_EXCEEDED', message: manualMessage, requestId },
    }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      const waitingPanel = wrapper.get('[data-testid="submission-status"]')
      expect(waitingPanel.text()).toContain(waitingMessage)
      expect(waitingPanel.text()).toContain(`请求编号 ${requestId}`)
      expect(waitingPanel.find('button[aria-label="复制请求编号"]').exists()).toBe(true)
      await visibleButton(wrapper, '刷新提交进度').trigger('click')
      await flushPromises()
      const panel = wrapper.get('[data-testid="submission-status"]')
      expect(panel.text()).toContain(manualMessage)
      expect(panel.text()).toContain(requestId)
      expect(panel.find('button[aria-label="复制请求编号"]').exists()).toBe(true)
      expect(getOaReimbursementSubmission).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('offers a read-only retry after a remembered submission request fails, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5 })
    window.sessionStorage.setItem('dingtalk-travel-reimbursement.reimbursement-submissions.v1', JSON.stringify([{
      draftId: serverDraft.id, expectedRevision: 4, idempotencyKey: 'e5037db9-3909-4fc7-b846-6661d4cfd6c0',
      submissionId: 'submission-1',
    }]))
    vi.mocked(getOaReimbursementSubmission)
      .mockRejectedValueOnce(new Error('提交读取暂时失败'))
      .mockResolvedValueOnce(submissionResult({ status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0 }))
    const { wrapper } = await mountView(undefined, false, mobile)
    expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('提交读取暂时失败')
    await visibleButton(wrapper, '重新查找提交记录').trigger('click')
    await flushPromises()
    expect(visibleButton(wrapper, '新开一笔').isVisible()).toBe(true)
    expect(getOaReimbursementSubmission).toHaveBeenCalledTimes(2)
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('offers a new form when an open draft expires, mobile=%s', async (mobile) => {
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '过期时还没保存的费用说明'
    drafts.currentDraft = { ...drafts.currentDraft!, status: 'EXPIRED' }
    await nextTick()
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
      .mockRejectedValueOnce('cancel')
      .mockResolvedValueOnce(undefined as never)
    const restart = visibleButton(wrapper, '重新填写')
    expect(restart.isVisible()).toBe(true)
    await restart.trigger('click')
    await flushPromises()
    expect(expense.items[0]?.description).toBe('过期时还没保存的费用说明')
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    await restart.trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(drafts.currentDraft?.id).toBe('draft-created')
    expect(wrapper.get('[data-testid="mobile-approval-step"]').isVisible()).toBe(true)
    expect(deleteReimbursementDraft).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('updates a travel department in place without opening completed history, mobile=%s', async mobile => {
    const destination = { id: '200', name: '第二部门' }
    const { wrapper, drafts } = await mountView(auth => { auth.session!.departments.push(destination) }, false, mobile)
    try {
      vi.mocked(correctReimbursementDepartment).mockImplementationOnce(async (_id, revision) => {
        serverDraft = { ...serverDraft, revision: revision + 1, department: destination,
          relatedApprovals: [linkedApproval] }
        return { draft: serverDraft, selectedDepartment: destination }
      })
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection]); await flushPromises()
      expect(drafts.currentDraft?.id).toBe('draft-1')
      expect(drafts.currentDraft?.status).toBe('DRAFT')
      expect(drafts.currentDraft?.department).toEqual(destination)
      expect(getOaReimbursementSubmissionForDraft).not.toHaveBeenCalled()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('refreshes unavailable options without replacing the draft, mobile=%s', async (mobile) => {
    vi.mocked(getOaReimbursementOptions).mockRejectedValueOnce(new Error('报销选项暂不可用'))
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    expect(wrapper.findComponent(TravelApprovalSelectorStub).props('readonly')).toBe(true)
    const refresh = visibleButton(wrapper, '刷新表单与审批')
    expect(refresh.isVisible()).toBe(true)
    await refresh.trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('draft-1')
    expect(getReimbursementDraft).toHaveBeenCalledOnce()
    expect(getOaReimbursementOptions).toHaveBeenCalledTimes(2)
    expect(wrapper.findComponent(TravelApprovalSelectorStub).props('readonly')).toBe(false)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => (['amount', 'originalAmount', 'relatedApprovalId'] as const)
    .map((field) => ({ mobile, field }))))('pauses autosave when an approval timeout reads another tab’s $field edits, mobile=$mobile', async ({ mobile, field }) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    if (field === 'originalAmount') Object.assign(serverDraft.input.items[0]!, {
      originalCurrency: 'USD', originalAmount: '999999999999999.90',
    })
    if (field === 'relatedApprovalId') serverDraft.input.editingState!.trip.relatedApprovalId = 'saved-approval'
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '本页尚未保存的说明'
    const concurrent = structuredClone(serverDraft.input)
    if (field === 'amount') concurrent.items[0]!.amount = '88.88'
    else if (field === 'originalAmount') concurrent.items[0]!.originalAmount = '999999999999999.91'
    else concurrent.editingState!.trip.relatedApprovalId = 'other-approval'
    serverDraft = { ...serverDraft, revision: 2, input: concurrent }
    vi.mocked(replaceReimbursementRelatedApprovals).mockRejectedValueOnce(new Error('审批保存响应超时'))
    wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
    await flushPromises()
    await vi.advanceTimersByTimeAsync(1200)
    expect(drafts.currentDraft?.revision).toBe(2)
    expect(expense.items[0]?.description).toBe('本页尚未保存的说明')
    expect(visibleButton(wrapper, '核对最新报销内容').isVisible()).toBe(true)
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    expect(serverDraft.input).toEqual(concurrent)
    wrapper.unmount()
  })

  it.each([false, true])('keeps saved subsidy exclusions when approval removal fails, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const trip = {
      relatedApprovalId: linkedApproval.processInstanceId, tripType: 'business' as const,
      startDate: linkedApproval.startDate, endDate: linkedApproval.endDate, startTime: '09:00', endTime: '18:00',
      excludedPeriods: [{ startDate: linkedApproval.startDate, endDate: linkedApproval.startDate, startTime: '09:00', endTime: '18:00' }],
    }
    serverDraft = makeDraft({
      input: { ...baseInput, trip: null, trips: [trip], editingState: { includeSubsidy: true, trip, trips: [trip] } },
      relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
    })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    await vi.advanceTimersByTimeAsync(650)
    vi.mocked(updateReimbursementDraft).mockClear()
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(replaceReimbursementRelatedApprovals).mockReturnValueOnce(pending.promise)
    const approvalSelector = wrapper.findComponent(TravelApprovalSelectorStub)
    approvalSelector.vm.$emit('update:modelValue', [])
    await flushPromises()
    expect(expense.subsidyTrips[0]?.excludedPeriods).toMatchObject(trip.excludedPeriods)
    pending.reject(new Error('审批保存响应超时'))
    await flushPromises()
    await vi.advanceTimersByTimeAsync(1200)
    expect(approvalSelector.props('modelValue')).toHaveLength(1)
    expect(expense.subsidyTrips[0]?.excludedPeriods).toMatchObject(trip.excludedPeriods)
    expect(serverDraft.input.editingState?.trips?.[0]?.excludedPeriods).toMatchObject(trip.excludedPeriods)
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('does not replay conflicting edits before an explicit reload, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const conflict = Object.assign(new Error('报销内容版本已更新'), {
      isAxiosError: true,
      response: { data: { error: { code: 'REIMBURSEMENT_DRAFT_REVISION_CONFLICT' } } },
    })
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(conflict)
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    const remoteInput = structuredClone(baseInput)
    remoteInput.items[0]!.description = '服务器已有的修改'
    serverDraft = makeDraft({ revision: 2, input: remoteInput })
    expense.items[0]!.description = '本页尚未保存的修改'
    await nextTick()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(expense.items[0]?.description).toBe('本页尚未保存的修改')
    expect(wrapper.find('[data-testid="autosave-status"]').exists()).toBe(false)
    expect(wrapper.get('[data-testid="autosave-error"]').text()).not.toContain('重试保存')
    expect(visibleButton(wrapper, '核对最新报销内容').isVisible()).toBe(true)
    await vi.advanceTimersByTimeAsync(1200)
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
      .mockResolvedValueOnce('confirm' as never)
    await visibleButton(wrapper, '核对最新报销内容').trigger('click')
    await flushPromises()
    expect(expense.items[0]?.description).toBe('本页尚未保存的修改')
    await visibleButton(wrapper, '核对最新报销内容').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(expense.items[0]?.description).toBe('服务器已有的修改')
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true])('shows successful submissions and returns to the original draft, mobile=%s', async (mobile) => {
    serverDraft.input = canonicalNoSubsidyInput()
    const submitted = makeDraft({ id: 'older-submission', status: 'LOCKED', revision: 5 })
    vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
      { id: submitted.id, lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 1, totalAmount: '1280.50', budgetLabel: 'DEMO-001 · 合成项目' },
    ])
    vi.mocked(getReimbursementDraft).mockImplementation(async (id) => id === submitted.id ? submitted : serverDraft)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id) => id === submitted.id
      ? { draftId: id, revision: submitted.revision, items: [] }
      : { draftId: id, revision: serverDraft.revision, items: [activeFile] })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      draftId: submitted.id, status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
    }))
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const originalId = serverDraft.id
    expense.items[0]!.description = '查看记录前编辑的费用'
    await nextTick()
    if (mobile) await wrapper.findAll('.mobile-step-nav button')[2]!.trigger('click')
    expect(listReimbursementSubmissionHistory).not.toHaveBeenCalled()
    await visibleButton(wrapper, '报销记录').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('本人最近 10 笔成功提交的报销')
    const list = wrapper.get('[data-testid="reimbursement-history"]')
    expect(list.text()).toContain('¥1280.50')
    expect(list.text()).toContain('DEMO-001 · 合成项目')
    expect(list.text()).not.toContain('草稿')
    expect(list.text()).not.toContain('已过期')
    expect(list.findAll('button')).toHaveLength(1)
    await visibleButton(wrapper, '查看明细').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(submitted.id)
    expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('审批已成功发起')
    expect(visibleButton(wrapper, '返回当前报销').element.closest('.hero-meta')).not.toBeNull()
    expect(wrapper.text()).not.toContain('再报销一笔')
    expect(wrapper.text()).not.toContain('重新填写')
    await visibleButton(wrapper, '返回当前报销').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(originalId)
    expect(expense.items[0]?.description).toBe('查看记录前编辑的费用')
    expect(drafts.files).toEqual([activeFile])
    if (mobile) expect(wrapper.findAll('.mobile-step-nav button')[2]!.attributes('aria-current')).toBe('step')
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('releases the reload confirmation after history is cancelled, mobile=%s', async mobile => {
    serverDraft = makeDraft({ status: 'EXPIRED', input: canonicalNoSubsidyInput() })
    vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
      { id: 'synthetic-history-cancel', lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 1 },
    ])
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const pending = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockReturnValueOnce(pending.promise).mockRejectedValueOnce('cancel')
    try {
      expense.items[0]!.description = '关闭历史后仍要留在本页的输入'
      await nextTick()
      await visibleButton(wrapper, '报销记录').trigger('click')
      await flushPromises()
      await visibleButton(wrapper, '查看明细').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      const history = wrapper.findAllComponents({ name: mobile ? 'ElDrawer' : 'ElDialog' })
        .find(overlay => overlay.props('title') === '报销记录')!
      expect(history.exists()).toBe(true)
      if (mobile) expect(history.props('direction')).toBe('btt')
      history.vm.$emit('update:modelValue', false)
      await flushPromises()
      pending.resolve(undefined as never)
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(expense.items[0]?.description).toBe('关闭历史后仍要留在本页的输入')
      expect(visibleButton(wrapper, '报销记录').attributes('disabled')).toBeUndefined()
      await visibleButton(wrapper, '报销记录').trigger('click')
      await flushPromises()
      await visibleButton(wrapper, '查看明细').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(getOaReimbursementSubmissionForDraft).not.toHaveBeenCalled()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { pending.resolve(undefined as never); wrapper.unmount() }
  })

  it.each([false, true])('allows retrying the history list and explains an empty result, mobile=%s', async (mobile) => {
    const retry = deferred<Awaited<ReturnType<typeof listReimbursementSubmissionHistory>>>()
    vi.mocked(listReimbursementSubmissionHistory).mockRejectedValueOnce(new Error('记录读取失败')).mockReturnValueOnce(retry.promise)
    const { wrapper } = await mountView(undefined, false, mobile)
    await visibleButton(wrapper, '报销记录').trigger('click')
    await flushPromises()
    await visibleButton(wrapper, '重新加载记录').trigger('click')
    expect(wrapper.text()).toContain('记录读取失败')
    expect(visibleButton(wrapper, '重新加载记录').attributes('aria-busy')).toBe('true')
    retry.resolve([])
    await flushPromises()
    expect(wrapper.text()).toContain('暂无成功提交 OA 的报销记录')
    expect(listReimbursementSubmissionHistory).toHaveBeenCalledTimes(2)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('opens personal history before selecting a department, mobile=%s', async (mobile) => {
    const department = { id: '200', name: '历史项目部' }
    const historical = makeDraft({ id: 'historical-general', kind: 'general', department, status: 'LOCKED' })
    const entry = { id: historical.id, kind: 'general' as const, department, lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 0 }
    vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
      entry, ...Array.from({ length: 9 }, (_, i) => ({ ...entry, id: `recent-history-${i}` })),
    ])
    vi.mocked(getReimbursementDraft).mockResolvedValue(historical)
    vi.mocked(listReimbursementDraftFiles).mockResolvedValue({ draftId: historical.id, revision: historical.revision, items: [] })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ draftId: historical.id, status: 'SUBMITTED' }))
    const { wrapper, drafts } = await mountView(auth => {
      auth.session = { ...auth.session!, departments: [auth.session!.departments[0]!, department], selectedDepartment: null }
      auth.status = 'department_required'
    }, false, mobile)
    try {
      const start = visibleButton(wrapper, '新开一笔')
      expect(start.attributes('disabled')).toBeUndefined()
      await start.trigger('click')
      expect(wrapper.get('[data-testid="reimbursement-department-gate"]').element).toBe(document.activeElement)
      await visibleButton(wrapper, '报销记录').trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-testid="reimbursement-history"]').findAll('li')).toHaveLength(10)
      expect(wrapper.find('[aria-label="报销记录分页"]').exists()).toBe(false)
      expect(listReimbursementSubmissionHistory).toHaveBeenLastCalledWith({ signal: expect.any(AbortSignal) })
      expect(wrapper.get('[data-testid="reimbursement-history"]').text()).toContain('普通费用报销 · 历史项目部')
      await visibleButton(wrapper, '查看明细').trigger('click')
      await flushPromises()
      expect(getReimbursementDraft).toHaveBeenCalledWith(historical.id, expect.objectContaining({ history: true }))
      expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('历史项目部')
      expect(wrapper.get('[data-testid="submission-status"]').text()).not.toContain('出差补助')
      useReimbursementSubmissionStore().oaSubmissionEnabled = false
      await nextTick()
      expect(wrapper.text()).not.toContain('请保留本次提交并稍后核对')
      await visibleButton(wrapper, '返回当前报销').trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-testid="reimbursement-department-gate"]').exists()).toBe(true)
      expect(drafts.currentDraft).toBeNull()
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('lists OA attachments inside the totals card, mobile=%s', async (mobile) => {
    const { wrapper, drafts } = await mountView(undefined, false, mobile, true)
    await openReviewStep(wrapper, mobile)
    const review = wrapper.get('[data-testid="mobile-review-step"]')
    const summary = review.get('.summary-card')
    expect(summary.find('.totals-grid').exists()).toBe(true)
    const attachments = summary.get('[data-testid="submission-attachments"]')
    expect(attachments.findAll('li').map((row) => row.text())).toEqual(['票据汇总.pdf', '报销单.xlsx'])
    expect(attachments.text()).not.toContain('行程单')
    expect(review.findAll('.content-card')).toHaveLength(1)
    expect(visibleButton(wrapper, '提交 OA').isVisible()).toBe(true)
    drafts.files = []
    await nextTick()
    expect(attachments.findAll('li')).toHaveLength(0)
    expect(attachments.text()).toContain('请先上传报销材料')
    wrapper.unmount()
  })

  it.each([false, true])('resumes a saved draft with its materials after returning from the current submission, mobile=%s', async (mobile) => {
    const editable = makeDraft({ id: 'editable-draft', revision: 4, input: canonicalNoSubsidyInput() })
    const submitted = makeDraft({ id: 'older-submission', status: 'LOCKED', revision: 5 })
    const pendingUpload = { id: 'upload-1', name: '演示材料.pdf', status: 'WRITING' } as const
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [submitted], total: 1 })
    vi.mocked(getReimbursementDraft).mockImplementation(async (id) => id === submitted.id ? submitted : editable)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id) => id === submitted.id
      ? { draftId: id, revision: submitted.revision, items: [] }
      : { draftId: id, revision: editable.revision, items: [activeFile], pendingUploads: [pendingUpload] })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      draftId: submitted.id, status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
    }))
    const opened = deferred<ReimbursementDraft>()
    vi.mocked(createReimbursementDraft).mockReturnValueOnce(opened.promise)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    expect(drafts.currentDraft?.id).toBe(submitted.id)
    const resume = visibleButton(wrapper, '新开一笔')
    await Promise.all([resume.trigger('click'), resume.trigger('click')])
    opened.resolve(editable)
    await flushPromises()
    expect(createReimbursementDraft).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ items: [] }), { signal: expect.any(AbortSignal), reuseExisting: true, replaceCurrent: { id: submitted.id, revision: submitted.revision }, expectedDepartment: { id: '100', name: '测试部门' } },
    )
    expect(drafts.currentDraft?.id).toBe(editable.id)
    expect(drafts.currentDraft?.revision).toBe(editable.revision)
    expect(drafts.files).toEqual([activeFile])
    expect(drafts.pendingUploads).toEqual([pendingUpload])
    expect(expense.items).toHaveLength(1)
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('keeps the failed form when cancelling new from the header, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 }))
    vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    const originalId = drafts.currentDraft!.id
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(originalId)
    expect(visibleButton(wrapper, '保留内容重新处理').isVisible()).toBe(true)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(recoverReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('keeps new in the header and disables it while recovering, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 }))
    const restoring = deferred<ReimbursementDraft>()
    vi.mocked(recoverReimbursementDraft).mockReturnValueOnce(restoring.promise)
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    await visibleButton(wrapper, '保留内容重新处理').trigger('click')
    expect(visibleButton(wrapper, '保留内容重新处理').classes()).toContain('is-loading')
    expect(visibleButton(wrapper, '新开一笔').attributes()).toHaveProperty('disabled')
    expect(wrapper.get('[data-testid="submission-status"]').findAll('.el-alert__description button')).toHaveLength(1)
    expect(wrapper.get('.hero-links').element.contains(visibleButton(wrapper, '新开一笔').element)).toBe(true)
    expect(wrapper.get('.hero-links').findAll('button, a').at(-1)!.text()).toBe('新开一笔')
    serverDraft = makeDraft({ id: 'restored-form', recoverySourceDraftId: 'draft-1' })
    restoring.resolve(serverDraft)
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(serverDraft.id)
    expect(wrapper.get('.hero-links').text()).toContain('新开一笔')
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => [false, true].map((admin) => ({ mobile, admin }))))(
    'keeps header actions in place while preparing and after opening a blank reimbursement, mobile=$mobile admin=$admin', async ({ mobile, admin }) => {
      serverDraft.input = canonicalNoSubsidyInput()
      vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
      const { wrapper, drafts, expense } = await mountView((auth) => { auth.session!.isAdmin = admin }, false, mobile)
      try {
        const labels = admin ? ['系统设置', '报销记录', '新开一笔'] : ['报销记录', '新开一笔']
        const actions = () => wrapper.get('.hero-links').findAll('button, a').map((item) => item.text())
        const history = visibleButton(wrapper, '报销记录').element
        const newButton = visibleButton(wrapper, '新开一笔').element
        const pending = deferred<ReimbursementDraft>()
        vi.mocked(createReimbursementDraft).mockReturnValueOnce(pending.promise)
        await visibleButton(wrapper, '新开一笔').trigger('click')
        await flushPromises()
        expect(actions()).toEqual(labels)
        expect(visibleButton(wrapper, '报销记录').element).toBe(history)
        expect(visibleButton(wrapper, '新开一笔').element).toBe(newButton)
        expect(visibleButton(wrapper, '报销记录').attributes()).toHaveProperty('disabled')
        expect(visibleButton(wrapper, '新开一笔').attributes()).toHaveProperty('disabled')
        serverDraft = makeDraft({ id: 'blank-current', input: structuredClone(vi.mocked(createReimbursementDraft).mock.calls[0]![0]) })
        serverFiles = []
        pending.resolve(serverDraft)
        await flushPromises()
        expect(drafts.currentDraft?.id).toBe('blank-current')
        expect(actions()).toEqual(labels)
        expect(visibleButton(wrapper, '报销记录').element).toBe(history)
        expect(visibleButton(wrapper, '新开一笔').element).toBe(newButton)
        expect(visibleButton(wrapper, '报销记录').attributes('disabled')).toBeUndefined()
        expect(visibleButton(wrapper, '新开一笔').attributes()).toHaveProperty('disabled')
        await visibleButton(wrapper, '新开一笔').trigger('click')
        await flushPromises()
        expect(createReimbursementDraft).toHaveBeenCalledOnce()
        expect(ElMessageBox.confirm).toHaveBeenCalledOnce()
        expense.items = [{ id: 'manual-new', source: 'manual', category: 'local_transport',
          date: '2026-09-01', displayDate: '2026-09-01', description: '新录入交通费', amount: '44.89', receiptCount: 1 }]
        await nextTick()
        expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeUndefined()
        expect(actions()).toEqual(labels)
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('opens a blank form only after confirming new, mobile=%s', async (mobile) => {
    vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const original = drafts.currentDraft!.id
    expect(wrapper.get('.hero-links').element.contains(visibleButton(wrapper, '新开一笔').element)).toBe(true)
    expect(wrapper.get('.hero-links').findAll('button, a').at(-1)!.text()).toBe('新开一笔')
    expect(wrapper.find('.new-reimbursement-action').exists()).toBe(false)
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(original)
    expect(expense.items).toHaveLength(1)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(createReimbursementDraft).toHaveBeenCalledWith(expect.objectContaining({ items: [] }),
      expect.objectContaining({ replaceCurrent: { id: original, revision: 1 } }))
    expect(drafts.currentDraft?.id).toBe('draft-created')
    expect(expense.items).toHaveLength(0)
    expect(wrapper.text()).not.toContain('待处理报销')
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => ['lost-response', 'concurrent-replacement'].map((reason) => ({ mobile, reason }))))('resolves a server-committed replacement ($reason), mobile=$mobile', async ({ mobile, reason }) => {
    serverDraft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [serverDraft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      serverDraft = makeDraft({ id: 'draft-created-before-disconnect', input: { ...canonicalNoSubsidyInput(), items: [] } })
      throw new Error(reason === 'lost-response' ? '模拟：新单已创建但响应丢失' : '模拟：另一页已新开，版本冲突')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    try {
      expect(drafts.currentDraft?.id).toBe('draft-created-before-disconnect')
      expect(drafts.mutationError).toBe('')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(createReimbursementDraft).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['user', 'session'].map((changed) => ({ mobile, changed }))))('discards old-session recovery errors after $changed changes, mobile=$mobile', async ({ mobile, changed }) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 }))
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(recoverReimbursementDraft).mockReturnValueOnce(pending.promise)
    let authority!: ReturnType<typeof useAuthStore>
    const { wrapper, drafts } = await mountView((auth) => { authority = auth }, false, mobile)
    await visibleButton(wrapper, '保留内容重新处理').trigger('click')
    await vi.waitFor(() => expect(recoverReimbursementDraft).toHaveBeenCalledOnce())
    serverDraft = makeDraft({ id: 'next-session-draft', input: canonicalNoSubsidyInput() })
    if (changed === 'user') authority.session!.user.userId = 'next-synthetic-user'
    else {
      const department = { id: '200', name: '另一个合成部门' }
      serverDraft.department = department
      authority.session!.departments = [department]
      authority.session!.selectedDepartment = department
      authority.session!.csrfToken = 'synthetic-new-session'
    }
    await flushPromises()
    await vi.waitFor(() => expect(drafts.currentDraft?.id).toBe('next-session-draft'))
    pending.reject(new Error('仅属于旧会话的恢复失败'))
    await flushPromises()
    try {
      expect(wrapper.text()).not.toContain('仅属于旧会话的恢复失败')
    } finally { wrapper.unmount() }
  })


  it.each([false, true].flatMap((mobile) => ['workspace', 'detail'].flatMap((unavailable) => [false, true].map((sourceLocked) => ({ mobile, unavailable, sourceLocked })))))('can confirm an uncertain new result after $unavailable read fails, mobile=$mobile locked=$sourceLocked', async ({ mobile, unavailable, sourceLocked }) => {
    serverDraft = makeDraft({ status: sourceLocked ? 'LOCKED' : 'DRAFT', input: canonicalNoSubsidyInput() })
    if (sourceLocked) vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 }))
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [serverDraft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const previousId = drafts.currentDraft!.id
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      serverDraft = makeDraft({ id: 'actual-new-form', input: { ...canonicalNoSubsidyInput(), items: [] } })
      serverFiles = []
      if (unavailable === 'workspace') vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('工作区暂不可读'))
      else vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('新单暂不可读'))
      throw new Error('模拟：创建完成后断线')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(previousId)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('核对当前报销')
    expect(visibleButton(wrapper, '新开一笔').attributes()).toHaveProperty('disabled')
    if (sourceLocked) expect(visibleButton(wrapper, '保留内容重新处理').attributes()).toHaveProperty('disabled')
    await visibleButton(wrapper, '核对当前报销').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('actual-new-form')
    expect(expense.items).toEqual([])
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(wrapper.find('[data-attention-target="workspace"]').exists()).toBe(false)
    expect(createReimbursementDraft).toHaveBeenCalledOnce()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('offers an inline retry when new is known to have failed, mobile=%s', async mobile => {
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [serverDraft], total: 1 }))
    const create = vi.mocked(createReimbursementDraft)
    const createDraft = create.getMockImplementation()!
    const retryPending = deferred<void>()
    create.mockRejectedValueOnce(new Error('新报销暂时无法创建')).mockImplementationOnce(async (...args) => {
      await retryPending.promise
      return createDraft(...args)
    })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    const previousId = drafts.currentDraft!.id
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const error = vi.spyOn(shortNotice, 'error')
    try {
      await visibleButton(wrapper, '新开一笔').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(previousId)
      expect(wrapper.get('[data-attention-target="workspace"]').text()).toContain('新报销暂时无法创建')
      expect(error).not.toHaveBeenCalled()
      await visibleButton(wrapper, '重试新开').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(createReimbursementDraft).toHaveBeenCalledTimes(2)
      expect(drafts.currentDraft?.id).toBe(previousId)
      expect(visibleButton(wrapper, '重试新开').attributes('aria-busy')).toBe('true')
      expect(wrapper.getComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(wrapper.getComponent(TripSubsidyCardStub).props('readonly')).toBe(true)
      expect(wrapper.getComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toBe('请等待当前操作完成')
      retryPending.resolve(undefined)
      await flushPromises()
      expect(drafts.currentDraft?.id).not.toBe(previousId)
      expect(wrapper.getComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(wrapper.find('[data-attention-target="workspace"]').exists()).toBe(false)
    } finally {
      retryPending.resolve(undefined)
      wrapper.unmount()
    }
  })

  it.each([false, true])('preserves local edits if new was not created and readback initially failed, mobile=%s', async (mobile) => {
    serverDraft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [serverDraft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const previousId = drafts.currentDraft!.id
    expense.items[0]!.description = '新开确实失败后仍须保留的输入'
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('暂时无法核对'))
      throw new Error('创建被拒绝，未生成新单')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    await visibleButton(wrapper, '核对当前报销').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(previousId)
    expect(expense.items[0]!.description).toBe('新开确实失败后仍须保留的输入')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(createReimbursementDraft).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => ['LOCKED', 'EXPIRED', 'recovering'].map((state) => ({ mobile, state }))))('keeps a concurrently changed same-id form readonly after confirmation, mobile=$mobile state=$state', async ({ mobile, state }) => {
    serverDraft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [serverDraft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('回查暂时中断'))
      throw new Error('新开请求未成功')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    serverDraft = { ...serverDraft, status: state === 'recovering' ? 'DRAFT' : state as 'LOCKED' | 'EXPIRED', revision: 5, recoveryPending: state === 'recovering', recoverySourceDraftId: state === 'recovering' ? 'failed-source' : undefined, lockedAt: state === 'LOCKED' ? '2026-09-04T00:02:00Z' : null }
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'VERIFYING', pollAfterMs: 0 }))
    await visibleButton(wrapper, '核对当前报销').trigger('click')
    await flushPromises()
    try {
      expect(drafts.currentDraft?.status).toBe(state === 'recovering' ? 'DRAFT' : state)
      expect(drafts.currentDraft?.revision).toBe(5)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['user', 'session', 'return-to-user'].map((change) => ({ mobile, change }))))('ignores an old confirmation continuation after a locked restore and $change switch, mobile=$mobile', async ({ mobile, change }) => {
    serverDraft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [serverDraft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    let authority!: ReturnType<typeof useAuthStore>
    const { wrapper, drafts } = await mountView((auth) => { authority = auth }, false, mobile)
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      serverDraft = makeDraft({ id: 'locked-replacement', status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
      vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('回查暂时中断'))
      throw new Error('新单成功但响应丢失')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    const lockedRestore = deferred<ReimbursementSubmission>()
    vi.mocked(getOaReimbursementSubmissionForDraft).mockReturnValueOnce(lockedRestore.promise)
    void visibleButton(wrapper, '核对当前报销').trigger('click')
    await vi.waitFor(() => expect(getOaReimbursementSubmissionForDraft).toHaveBeenCalledWith('locked-replacement', expect.anything()))
    serverDraft = makeDraft({ id: 'new-session-current', input: canonicalNoSubsidyInput() })
    if (change === 'session') {
      const department = { id: '200', name: '下一合成部门' }
      serverDraft.department = department
      authority.session!.departments = [department]
      authority.session!.selectedDepartment = department
      authority.session!.csrfToken = 'synthetic-new-session'
    } else authority.session!.user.userId = 'next-confirmation-user'
    await flushPromises()
    await vi.waitFor(() => expect(drafts.currentDraft?.id).toBe('new-session-current'))
    if (change === 'return-to-user') {
      serverDraft = makeDraft({ id: 'locked-replacement', status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ draftId: 'locked-replacement', status: 'FAILED_FINAL', pollAfterMs: 0 }))
      authority.session!.user.userId = 'synthetic-user'
      await flushPromises()
      await vi.waitFor(() => expect(drafts.currentDraft?.id).toBe('locked-replacement'))
    }
    vi.mocked(createReimbursementDraft).mockRejectedValueOnce(new Error('当前会话自己的新开错误'))
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('当前会话自己的新开错误')
    await openReviewStep(wrapper, mobile)
    lockedRestore.reject(new Error('旧会话的状态恢复失败'))
    await flushPromises()
    try {
      expect(wrapper.text()).toContain('当前会话自己的新开错误')
      if (mobile) expect(wrapper.findAll('.mobile-step-nav button')[3]!.attributes('aria-current')).toBe('step')
    } finally { wrapper.unmount() }
  })


  it.each([false, true].flatMap((mobile) => ['LOCKED', 'DRAFT'].map((status) => ({ mobile, status }))))('preserves unsaved input until explicit readback when same-id $status changes, mobile=$mobile', async ({ mobile, status }) => {
    serverDraft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [serverDraft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValueOnce('confirm' as never).mockRejectedValueOnce('cancel').mockResolvedValueOnce('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '本页未保存的合成说明'
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('回查中断'))
      throw new Error('未新开')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    serverDraft = { ...serverDraft, status: status as 'DRAFT' | 'LOCKED', revision: 5,
      input: { ...serverDraft.input, items: [{ ...serverDraft.input.items[0]!, description: '服务器中的合成说明' }] } }
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'VERIFYING', pollAfterMs: 0 }))
    await visibleButton(wrapper, '核对当前报销').trigger('click')
    await flushPromises()
    expect(expense.items[0]!.description).toBe('本页未保存的合成说明')
    expect(drafts.currentDraft?.revision).toBe(1)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(wrapper.get('[data-attention-target="save"]').text()).toContain('本页修改已保留')
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    await visibleButton(wrapper, '核对最新报销内容').trigger('click')
    await flushPromises()
    expect(expense.items[0]!.description).toBe('本页未保存的合成说明')
    await visibleButton(wrapper, '核对最新报销内容').trigger('click')
    await flushPromises()
    expect(expense.items[0]!.description).toBe('服务器中的合成说明')
    expect(drafts.currentDraft?.revision).toBe(5)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(status === 'LOCKED')
    expect(createReimbursementDraft).toHaveBeenCalledOnce()
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('uses a newer compatible revision while retaining local input after confirmation, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [serverDraft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '继续保存本页输入'
    vi.mocked(createReimbursementDraft).mockImplementationOnce(async () => {
      vi.mocked(listWorkspaceReimbursements).mockRejectedValueOnce(new Error('回查中断'))
      throw new Error('未新开')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    serverDraft = { ...serverDraft, revision: 5 }
    await visibleButton(wrapper, '核对当前报销').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.revision).toBe(5)
    expect(expense.items[0]!.description).toBe('继续保存本页输入')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledWith('draft-1', 5,
      expect.objectContaining({ items: [expect.objectContaining({ description: '继续保存本页输入' })] }), expect.anything())
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })


  it.each([false, true])('resumes autosave after a slow rejected new request and compatible automatic readback, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [serverDraft], total: 1 }))
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '慢请求结束后继续保存'
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(createReimbursementDraft).mockReturnValueOnce(pending.promise)
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    await vi.advanceTimersByTimeAsync(650)
    serverDraft = { ...serverDraft, revision: 5 }
    pending.reject(new Error('新开未成功'))
    await flushPromises()
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledWith('draft-1', 5, expect.objectContaining({
      items: [expect.objectContaining({ description: '慢请求结束后继续保存' })],
    }), expect.anything())
    wrapper.unmount()
  })


  it.each([false, true].flatMap((mobile) => [false, true].map((committed) => ({ mobile, committed }))))('can recover a failed empty-workspace preparation (committed=$committed), mobile=$mobile', async ({ mobile, committed }) => {
    serverDraft = makeDraft({ status: 'EXPIRED', input: canonicalNoSubsidyInput() })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const originalId = drafts.currentDraft!.id
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
    vi.mocked(createReimbursementDraft).mockRejectedValueOnce(new Error('旧单已清理')).mockImplementationOnce(async (input) => {
      if (committed) {
        serverDraft = makeDraft({ id: 'prepared-before-disconnect', input })
        serverFiles = []
        vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [serverDraft], total: 1 })
      }
      throw new Error('准备新单连接中断')
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(originalId)
    expect(expense.items).toHaveLength(1)
    await visibleButton(wrapper, '核对当前报销').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(committed ? 'prepared-before-disconnect' : 'draft-created')
    expect(expense.items).toEqual([])
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(createReimbursementDraft).toHaveBeenCalledTimes(committed ? 2 : 3)
    for (const call of vi.mocked(createReimbursementDraft).mock.calls.slice(1)) {
      expect(call[1]).not.toHaveProperty('replaceCurrent')
      expect(call[1]).toEqual(expect.objectContaining({ reuseExisting: true }))
    }
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('reuses another page current created after an empty workspace read, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'EXPIRED', input: canonicalNoSubsidyInput() })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
    vi.mocked(createReimbursementDraft).mockRejectedValueOnce(new Error('旧单已清理')).mockImplementationOnce(async () => {
      serverDraft = makeDraft({ id: 'other-page-current', input: canonicalNoSubsidyInput() })
      serverDraft.input.items[0]!.description = '另一页已保存的内容'
      return serverDraft
    })
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('other-page-current')
    expect(expense.items[0]!.description).toBe('另一页已保存的内容')
    expect(vi.mocked(createReimbursementDraft).mock.calls[1]![1]).toEqual(expect.objectContaining({ reuseExisting: true }))
    expect(vi.mocked(createReimbursementDraft).mock.calls[1]![1]).not.toHaveProperty('replaceCurrent')
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('keeps the current form on settings return despite an older pending task, mobile=%s', async (mobile) => {
    serverDraft.input = canonicalNoSubsidyInput()
    const editing = serverDraft
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [editing], total: 1 })
    const { wrapper, drafts, router } = await mountView(undefined, false, mobile)
    expect(drafts.currentDraft?.id).toBe(editing.id)
    await router.push(mobile ? '/m/settings' : '/admin/settings')
    await flushPromises()
    await router.push(mobile ? '/m' : '/')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(editing.id)
    expect(wrapper.text()).not.toContain('提交结果待核对')
    expect(wrapper.text()).toContain('报销记录')
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('replaces expired material recovery with an actionable new form, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft = makeDraft({ status: 'EXPIRED', recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      expect(wrapper.text()).toContain('本次填写内容已过期')
      expect(wrapper.text()).not.toContain('材料尚在恢复')
      expect(wrapper.findAll('button').some((button) => button.text().trim() === '继续恢复材料')).toBe(false)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('过期')
      vi.mocked(getReimbursementDraft).mockClear()
      await vi.advanceTimersByTimeAsync(9000)
      expect(getReimbursementDraft).not.toHaveBeenCalled()
      await visibleButton(wrapper, '重新填写').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('draft-created')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(recoverReimbursementDraft).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('stops polling when material recovery expires on the server, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      expect(visibleButton(wrapper, '继续恢复材料').isVisible()).toBe(true)
      serverDraft = { ...serverDraft, status: 'EXPIRED' }
      vi.mocked(getReimbursementDraft).mockClear()
      await vi.advanceTimersByTimeAsync(3000)
      await flushPromises()
      expect(wrapper.text()).toContain('本次填写内容已过期')
      expect(wrapper.text()).not.toContain('材料尚在恢复')
      expect(visibleButton(wrapper, '重新填写').attributes('disabled')).toBeUndefined()
      expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('过期')
      expect(getReimbursementDraft).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(9000)
      expect(getReimbursementDraft).toHaveBeenCalledOnce()
      expect(recoverReimbursementDraft).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('shows expiration when continuing material recovery is rejected as expired, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    vi.mocked(recoverReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('保留的材料已过期，请新开报销'), {
      isAxiosError: true, response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_EXPIRED', message: '保留的材料已过期，请新开报销' } } },
    }))
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      await visibleButton(wrapper, '继续恢复材料').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('本次填写内容已过期')
      expect(wrapper.text()).not.toContain('材料尚在恢复')
      expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeUndefined()
      vi.mocked(getReimbursementDraft).mockClear()
      await vi.advanceTimersByTimeAsync(9000)
      expect(getReimbursementDraft).not.toHaveBeenCalled()
      expect(recoverReimbursementDraft).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('removes definitive recovery after the source materials expire, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'FAILED_FINAL', statusVersion: 6, pollAfterMs: 0,
    }))
    vi.mocked(recoverReimbursementDraft).mockRejectedValueOnce({
      isAxiosError: true, response: { status: 409, data: {
        error: { code: 'REIMBURSEMENT_DRAFT_EXPIRED', message: '保留的材料已过期，请新开报销并重新上传材料' },
        requestId: 'synthetic-recovery-expired',
      } },
    })
    const { wrapper } = await mountView(undefined, false, mobile)
    try {
      await visibleButton(wrapper, '保留内容重新处理').trigger('click')
      await flushPromises()
      const notice = wrapper.get('[data-attention-target="workspace"].actionable-alert')
      expect(notice.text()).toContain('保留的材料已过期')
      expect(notice.get('.request-reference').text()).toContain('synthetic-recovery-expired')
      expect(wrapper.findAll('button').some(button => button.text() === '保留内容重新处理')).toBe(false)
      expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeUndefined()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('does not resume material recovery after expiration during its source lookup, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      const source = deferred<ReimbursementDraft>()
      vi.mocked(getReimbursementDraft).mockReturnValueOnce(source.promise)
      await visibleButton(wrapper, '继续恢复材料').trigger('click')
      drafts.currentDraft = { ...drafts.currentDraft!, status: 'EXPIRED' }
      source.resolve(makeDraft({ id: 'failed-source', status: 'LOCKED' }))
      await flushPromises()
      expect(wrapper.text()).toContain('本次填写内容已过期')
      expect(wrapper.text()).not.toContain('材料尚在恢复')
      expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeUndefined()
      expect(recoverReimbursementDraft).not.toHaveBeenCalled()
      vi.mocked(getReimbursementDraft).mockClear()
      await vi.advanceTimersByTimeAsync(9000)
      expect(getReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('stops waiting when cleanup removed a pending recovery and can prepare one new form, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    try {
      const unavailable = Object.assign(new Error('报销记录不存在'), {
        isAxiosError: true, response: { status: 404, data: { error: { code: 'REIMBURSEMENT_DRAFT_NOT_FOUND', message: '报销记录不存在' } } },
      })
      vi.mocked(getReimbursementDraft).mockClear()
      vi.mocked(getReimbursementDraft).mockRejectedValueOnce(unavailable)
      const scroll = observeScrollIntoView()
      await vi.advanceTimersByTimeAsync(9000)
      await flushPromises()
      expect(getReimbursementDraft).toHaveBeenCalledOnce()
      expect(scroll).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('当前报销记录已不可用')
      expect(wrapper.text()).not.toContain('材料尚在恢复')
      expect(wrapper.text()).not.toContain('本次填写内容已过期')
      expect(expense.items[0]!.description).toBe('机场至酒店')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('不可用')
      expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeUndefined()
      expect(recoverReimbursementDraft).not.toHaveBeenCalled()
      vi.mocked(createReimbursementDraft).mockRejectedValueOnce(unavailable)
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
      await visibleButton(wrapper, '新开一笔').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('draft-created')
      expect(wrapper.text()).not.toContain('当前报销记录已不可用')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(expense.items).toEqual([])
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('keeps recovery retryable after a transient status-read timeout, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(getReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('读取超时'), { code: 'ECONNABORTED' }))
      await vi.advanceTimersByTimeAsync(3000)
      expect(wrapper.text()).not.toContain('当前报销记录已不可用')
      expect(visibleButton(wrapper, '继续恢复材料').isVisible()).toBe(true)
      serverDraft = { ...serverDraft, recoveryPending: false, revision: 2 }
      await vi.advanceTimersByTimeAsync(3000)
      await flushPromises()
      expect(drafts.currentDraft?.recoveryPending).toBe(false)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(recoverReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('stops recovery when its source record is no longer available, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    const { wrapper, expense } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(getReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('报销记录不存在'), {
        isAxiosError: true, response: { status: 404, data: { error: { code: 'REIMBURSEMENT_DRAFT_NOT_FOUND', message: '报销记录不存在' } } },
      }))
      await visibleButton(wrapper, '继续恢复材料').trigger('click')
      await flushPromises()
      expect(wrapper.text()).toContain('当前报销记录已不可用')
      expect(wrapper.text()).not.toContain('材料尚在恢复')
      expect(expense.items[0]!.description).toBe('机场至酒店')
      expect(visibleButton(wrapper, '新开一笔').attributes('disabled')).toBeUndefined()
      vi.mocked(getReimbursementDraft).mockClear()
      await vi.advanceTimersByTimeAsync(9000)
      expect(getReimbursementDraft).not.toHaveBeenCalled()
      expect(recoverReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['missing', 'expired'].map((reply) => ({ mobile, reply }))))('ignores an old recovery poll after returning to the same account and draft ($reply), mobile=$mobile', async ({ mobile, reply }) => {
    vi.useFakeTimers()
    serverDraft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    const original = structuredClone(serverDraft)
    let authority!: ReturnType<typeof useAuthStore>
    const { wrapper, drafts } = await mountView((auth) => { authority = auth }, false, mobile)
    try {
      const old = deferred<ReimbursementDraft>()
      vi.mocked(getReimbursementDraft).mockReturnValueOnce(old.promise)
      await vi.advanceTimersByTimeAsync(3000)
      serverDraft = makeDraft({ id: 'next-account-draft', input: canonicalNoSubsidyInput() })
      authority.session!.user.userId = 'next-account'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('next-account-draft')
      serverDraft = original
      authority.session!.user.userId = 'synthetic-user'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(original.id)
      if (reply === 'missing') old.reject(Object.assign(new Error('旧会话的记录不存在'), {
        isAxiosError: true, response: { status: 404, data: { error: { code: 'REIMBURSEMENT_DRAFT_NOT_FOUND' } } },
      }))
      else old.resolve({ ...original, status: 'EXPIRED' })
      await flushPromises()
      expect(wrapper.text()).not.toContain('当前报销记录已不可用')
      expect(wrapper.text()).not.toContain('本次填写内容已过期')
      expect(visibleButton(wrapper, '继续恢复材料').isVisible()).toBe(true)
      vi.mocked(getReimbursementDraft).mockClear()
      await vi.advanceTimersByTimeAsync(3000)
      expect(getReimbursementDraft).toHaveBeenCalledOnce()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['background', 'immediate', 'preserve-other-error'].map((completion) => ({ mobile, completion }))))('clears only the resolved recovery error ($completion), mobile=$mobile', async ({ mobile, completion }) => {
    vi.useFakeTimers()
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 }))
    vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [serverDraft], total: 1 }))
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    const timeout = '合成：恢复请求响应超时'
    try {
      vi.mocked(recoverReimbursementDraft).mockImplementationOnce(async () => {
        serverDraft = makeDraft({ id: 'pending-copy', recoverySourceDraftId: 'draft-1', recoveryPending: completion !== 'immediate', input: canonicalNoSubsidyInput() })
        throw new Error(timeout)
      })
      await visibleButton(wrapper, '保留内容重新处理').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('pending-copy')
      if (completion !== 'immediate') {
        expect(wrapper.text()).toContain(timeout)
        if (completion === 'preserve-other-error') {
          vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as never)
          vi.mocked(createReimbursementDraft).mockRejectedValueOnce(new Error(timeout))
          await visibleButton(wrapper, '新开一笔').trigger('click')
          await flushPromises()
          expect(drafts.currentDraft?.id).toBe('pending-copy')
        }
        serverDraft = { ...serverDraft, recoveryPending: false, revision: 2 }
        await vi.advanceTimersByTimeAsync(3000)
        await flushPromises()
      }
      expect(drafts.currentDraft?.recoveryPending).toBe(false)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      if (completion === 'preserve-other-error') expect(wrapper.text()).toContain(timeout)
      else {
        expect(wrapper.text()).not.toContain(timeout)
        expect(wrapper.find('[data-testid="reimbursement-attention"]').exists()).toBe(false)
      }
      expect(recoverReimbursementDraft).toHaveBeenCalledOnce()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('refreshes a recovery completed in another page, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft = makeDraft({ recoverySourceDraftId: 'failed-source', recoveryPending: true, input: canonicalNoSubsidyInput() })
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(wrapper.findComponent(ExpenseSummaryCardStub).props('previewDisabledReason')).toContain('材料恢复完成')
    serverDraft = { ...serverDraft, recoveryPending: false, revision: 2,
      input: { ...serverDraft.input, items: serverDraft.input.items.map((item) => ({ ...item, description: '另一页恢复后保存的内容' })) } }
    await vi.advanceTimersByTimeAsync(3000)
    await flushPromises()
    expect(drafts.currentDraft?.recoveryPending).toBe(false)
    expect(expense.items[0]!.description).toBe('另一页恢复后保存的内容')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(recoverReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('opens the existing submission when a recovered form was submitted in another page, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockImplementation(async (id) => submissionResult({
      draftId: id, status: id === 'already-recovered' ? 'SUBMITTED' : 'FAILED_FINAL', pollAfterMs: 0,
    }))
    vi.mocked(recoverReimbursementDraft).mockImplementationOnce(async () => {
      serverDraft = makeDraft({ id: 'already-recovered', status: 'LOCKED', revision: 5, recoverySourceDraftId: 'draft-1' })
      return serverDraft
    })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    await visibleButton(wrapper, '保留内容重新处理').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('already-recovered')
    expect(wrapper.get('[data-testid="submission-status"]').text()).toContain('审批已成功发起')
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('restores a definitive failure with its saved contents, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z' })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'FAILED_FINAL', statusVersion: 8,
      error: { code: 'OA_CREATE_REJECTED', message: '钉钉拒绝发起审批', requestId: 'synthetic-final-failure' }, pollAfterMs: 0,
    }))
    const failedDraft = serverDraft
    const failedFiles = [...serverFiles]
    vi.mocked(recoverReimbursementDraft).mockImplementationOnce(async () => {
      serverDraft = makeDraft({ id: 'draft-recovered', revision: 2, recoverySourceDraftId: failedDraft.id })
      return serverDraft
    })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    const panel = wrapper.get('[data-testid="submission-status"]')
    expect(panel.get('.el-alert__title').text()).toContain('审批未发起')
    expect(panel.text()).toContain('钉钉拒绝发起审批')
    expect(panel.find('.el-alert--error').exists()).toBe(true)
    expect(panel.get('.request-reference').text()).toContain('synthetic-final-failure')
    expect(panel.get('.el-alert__description').findAll('button').map((button) => button.text()))
      .toEqual(['保留内容重新处理'])
    expect(visibleButton(wrapper, '保留内容重新处理').classes()).toContain('el-button--primary')
    expect(visibleButton(wrapper, '新开一笔').classes()).not.toContain('el-button--primary')
    expect(wrapper.get('.hero-links').element.contains(visibleButton(wrapper, '新开一笔').element)).toBe(true)
    expect(wrapper.get('.hero-links').findAll('button, a').at(-1)!.text()).toBe('新开一笔')
    expect(wrapper.find('.new-reimbursement-action').exists()).toBe(false)
    expect(wrapper.find('[data-testid="approval-link"]').exists()).toBe(false)
    expect(wrapper.find('.editor-fieldset').attributes()).toHaveProperty('disabled')
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    await visibleButton(wrapper, '保留内容重新处理').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('draft-recovered')
    expect(drafts.currentDraft?.input.items).toEqual(failedDraft.input.items)
    expect(drafts.files).toEqual(failedFiles)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(failedDraft.status).toBe('LOCKED')
    expect(failedDraft.input.items).toEqual(baseInput.items)
    expect(failedFiles).toEqual([activeFile])
    expect(submitOaReimbursement).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('freezes a replaced workspace without discarding local edits, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    await vi.advanceTimersByTimeAsync(650)
    const previous = serverDraft
    serverDraft = makeDraft({ id: 'current-in-other-tab', input: canonicalNoSubsidyInput() })
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('已新开另一笔报销，请返回当前报销'), {
      isAxiosError: true,
      response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_REPLACED', message: '已新开另一笔报销，请返回当前报销' } } },
    }))
    expense.items[0]!.description = '旧页尚未保存的说明'
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(previous.id)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    expect(expense.items[0]?.description).toBe('旧页尚未保存的说明')
    expect(wrapper.findAll('button').some((button) => button.text() === '重试保存')).toBe(false)
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
    await visibleButton(wrapper, '打开当前报销').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    expect(drafts.currentDraft?.id).toBe(previous.id)
    expect(expense.items[0]?.description).toBe('旧页尚未保存的说明')
    confirm.mockResolvedValueOnce(undefined as never)
    await visibleButton(wrapper, '打开当前报销').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(serverDraft.id)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true])('protects genuine edits after another tab has locked the draft, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts, router } = await mountView(undefined, false, mobile)
    vi.mocked(updateReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('报销已锁定'), {
      isAxiosError: true, response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_LOCKED', message: '报销已锁定' } } },
    }))
    expense.items[0]!.description = '锁定前本页未保存的说明'
    await vi.advanceTimersByTimeAsync(650)
    await flushPromises()
    expect(drafts.currentDraft?.status).toBe('LOCKED')
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    await router.push(mobile ? '/m/settings' : '/admin/settings')
    expect(router.currentRoute.value.path).toBe(mobile ? '/m' : '/')
    expect(expense.items[0]?.description).toBe('锁定前本页未保存的说明')
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValueOnce(submissionResult({
      status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
    }))
    await visibleButton(wrapper, '重新查找提交记录').trigger('click')
    await flushPromises()
    expect(expense.items[0]?.description).toBe('锁定前本页未保存的说明')
    expect(wrapper.get('[data-testid="autosave-error"]').text()).toContain('本页未保存的修改仍保留')
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
    await visibleButton(wrapper, '新开一笔').trigger('click')
    await flushPromises()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(expense.items[0]?.description).toBe('锁定前本页未保存的说明')
    confirm.mockRejectedValueOnce('cancel')
    await visibleButton(wrapper, '核对最新报销内容').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(expense.items[0]?.description).toBe('锁定前本页未保存的说明')
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => [false, true].flatMap(newCurrent =>
    (['travel', 'general'] as const).map(historyKind => ({ mobile, newCurrent, historyKind })))))(
    'restores the travel workspace and step after $historyKind history, mobile=$mobile newCurrent=$newCurrent',
    async ({ mobile, newCurrent, historyKind }) => {
      serverDraft = makeDraft({ kind: 'travel', input: canonicalNoSubsidyInput() })
      const historical = makeDraft({ id: 'synthetic-history', kind: historyKind, status: 'LOCKED', revision: 8,
        input: { ...canonicalNoSubsidyInput(), items: [] }, relatedApprovals: [], relatedApprovalCount: 0 })
      vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [serverDraft], total: 1 }))
      if (newCurrent) vi.mocked(listWorkspaceReimbursements).mockResolvedValueOnce({ items: [], total: 0 })
      vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
        { id: historical.id, kind: historyKind, lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 0 },
      ])
      vi.mocked(getReimbursementDraft).mockImplementation(async id => id === historical.id ? historical : serverDraft)
      vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({
        draftId: id, revision: id === historical.id ? historical.revision : serverDraft.revision,
        items: id === historical.id ? [] : serverFiles,
      }))
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
        draftId: historical.id, status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
      }))
      const { wrapper, drafts } = await mountView(auth => {
        auth.session!.departments.push({ id: '200', name: '第二部门' })
      }, false, mobile)
      try {
        const originalId = drafts.currentDraft!.id
        const originalItems = structuredClone(serverDraft.input.items)
        const originalFiles = drafts.files.map(file => file.id)
        expect(createReimbursementDraft).toHaveBeenCalledTimes(newCurrent ? 1 : 0)
        if (mobile) await wrapper.findAll('.mobile-step-nav button')[2]!.trigger('click')
        await visibleButton(wrapper, '报销记录').trigger('click'); await flushPromises()
        await visibleButton(wrapper, '查看明细').trigger('click'); await flushPromises()
        expect(drafts.currentDraft?.id).toBe(historical.id)
        const reads = vi.mocked(listWorkspaceReimbursements).mock.calls.length
        await visibleButton(wrapper, '返回当前报销').trigger('click'); await flushPromises()
        expect(drafts.currentDraft?.id).toBe(originalId)
        expect(vi.mocked(listWorkspaceReimbursements).mock.calls.length).toBeGreaterThan(reads)
        expect(drafts.currentDraft?.input.items).toEqual(originalItems)
        expect(drafts.files.map(file => file.id)).toEqual(originalFiles)
        expect(wrapper.get('[data-testid="switch-travel"]').attributes('aria-pressed')).toBe('true')
        if (mobile) expect(wrapper.findAll('.mobile-step-nav button')[2]!.attributes('aria-current')).toBe('step')
        expect(createReimbursementDraft).toHaveBeenCalledTimes(newCurrent ? 1 : 0)
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => [false, true].flatMap(concurrentCurrent =>
    [false, true].flatMap(unselected => (['travel', 'general'] as const).map(historyKind =>
      ({ mobile, concurrentCurrent, historyKind, unselected }))))))(
    'checks the general workspace before returning to its first department gate, mobile=$mobile history=$historyKind concurrent=$concurrentCurrent unselected=$unselected',
    async ({ mobile, concurrentCurrent, historyKind, unselected }) => {
      let current: ReimbursementDraft | undefined
      const historical = makeDraft({ id: 'synthetic-history', kind: historyKind, status: 'LOCKED', revision: 8,
        input: { ...canonicalNoSubsidyInput(), items: [] }, relatedApprovals: [], relatedApprovalCount: 0 })
      vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({
        items: current ? [current] : [], total: current ? 1 : 0,
      }))
      vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
        { id: historical.id, kind: historyKind, lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 0 },
      ])
      vi.mocked(getReimbursementDraft).mockImplementation(async id => id === historical.id ? historical : current!)
      vi.mocked(listReimbursementDraftFiles).mockImplementation(async id => ({
        draftId: id, revision: id === historical.id ? historical.revision : current!.revision, items: [],
      }))
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
        draftId: historical.id, status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
      }))
      vi.mocked(correctReimbursementDepartment).mockImplementation(async (_id, revision, departmentId) => {
        const selected = useAuthStore().session!.departments.find(item => item.id === departmentId)!
        const department = { id: selected.id, name: selected.name }
        current = { ...current!, revision: revision + 1, department }
        return { draft: structuredClone(current), selectedDepartment: department }
      })
      const { wrapper, drafts } = await mountView(auth => {
        auth.session!.departments.push({ id: '200', name: '第二部门' })
        if (unselected) { auth.session!.selectedDepartment = null; auth.status = 'department_required' }
        useReimbursementDraftStore().reimbursementKind = 'general'
      }, false, mobile)
      try {
        expect(drafts.currentDraft).toBeNull()
        expect(wrapper.find('[data-testid="reimbursement-department-gate"]').exists()).toBe(true)
        await visibleButton(wrapper, '报销记录').trigger('click'); await flushPromises()
        await visibleButton(wrapper, '查看明细').trigger('click'); await flushPromises()
        expect(drafts.currentDraft?.id).toBe(historical.id)
        if (concurrentCurrent) current = makeDraft({ id: 'synthetic-concurrent-general', kind: 'general',
          department: { id: '200', name: '第二部门' }, input: { ocrDispositionVersion: 1,
            companyValue: '北京', budgetCodeValue: 'DEMO-001', trip: null, items: [], dismissedOcrFileIds: [] } })
        const reads = vi.mocked(listWorkspaceReimbursements).mock.calls.length
        await visibleButton(wrapper, '返回当前报销').trigger('click'); await flushPromises()
        expect(vi.mocked(listWorkspaceReimbursements).mock.calls.length).toBeGreaterThan(reads)
        expect(drafts.currentDraft?.id).toBe(current?.id)
        expect(wrapper.find('[data-testid="reimbursement-department-gate"]').exists()).toBe(!concurrentCurrent)
        expect(wrapper.get('[data-testid="switch-general"]').attributes('aria-pressed')).toBe('true')
        if (concurrentCurrent) {
          expect(useAuthStore().session?.selectedDepartment?.id).toBe(unselected ? undefined : '100')
          await visibleButton(wrapper, '更换部门').trigger('click'); await flushPromises()
          const gate = wrapper.get('[data-testid="reimbursement-department-gate"]')
          expect(gate.getComponent({ name: 'ElSelect' }).props('modelValue')).toBe('200')
          await gate.findAll('button').find(button => button.text() === '取消')!.trigger('click'); await flushPromises()
          expect(drafts.currentDraft?.department.id).toBe('200')
          expect(correctReimbursementDepartment).not.toHaveBeenCalled()
          expect(useAuthStore().session?.selectedDepartment?.id).toBe(unselected ? undefined : '100')
          await visibleButton(wrapper, '更换部门').trigger('click'); await flushPromises()
          wrapper.get('[data-testid="reimbursement-department-gate"]').getComponent({ name: 'ElSelect' }).vm.$emit('update:modelValue', '100')
          await nextTick(); await visibleButton(wrapper, '确认更换').trigger('click'); await flushPromises()
          expect(drafts.currentDraft?.id).toBe('synthetic-concurrent-general')
          expect(drafts.currentDraft?.department.id).toBe('100')
          expect(wrapper.find('[data-testid="reimbursement-department-gate"]').exists()).toBe(false)
          expect(correctReimbursementDepartment).toHaveBeenCalledTimes(1)
          expect(selectDepartmentForGeneralReimbursement).not.toHaveBeenCalled()
        }
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).flatMap(kind =>
    (['lost-save', 'review'] as const).flatMap(stage => (['same', 'id', 'name'] as const).map(change =>
      ({ mobile, kind, stage, change }))))))(
    'rechecks the confirmed department after $stage, kind=$kind mobile=$mobile change=$change',
    async ({ mobile, kind, stage, change }) => {
      const first = { id: '100', name: '确认时的合成部门' }
      const nextDepartment = change === 'id' ? { id: '200', name: '另一页更正后的合成部门' }
        : change === 'name' ? { id: first.id, name: '另一页更正后的合成名称' } : first
      const input = canonicalNoSubsidyInput()
      input.accountingSourceVerified = true
      if (kind === 'general') {
        delete input.editingState
        input.items[0]!.subjectValue = 'synthetic-local'
        vi.mocked(getOaReimbursementOptions).mockResolvedValue({ ...options, travelProfiles: [], subjectOptions: [
          { value: 'synthetic-local', label: '交通费', categoryId: 'local_transport', key: null },
        ] })
      }
      serverDraft = makeDraft({ kind, department: first, input, relatedApprovalCount: kind === 'travel' ? 1 : 0,
        relatedApprovals: kind === 'travel' ? [{ ...linkedApproval, originatorDepartmentId: 'synthetic-removed-department' }] : [] })
      vi.mocked(getReimbursementDraft).mockImplementation(async () => structuredClone(serverDraft))
      vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, value) => {
        serverDraft = { ...serverDraft, revision: revision + 1,
          input: { ...structuredClone(value), accountingSourceVerified: true } }
        if (stage === 'lost-save') {
          if (change !== 'same') serverDraft = { ...serverDraft, revision: serverDraft.revision + 1, department: nextDepartment }
          throw new Error('合成保存响应丢失')
        }
        return structuredClone(serverDraft)
      })
      let reviewCalls = 0
      vi.mocked(markReimbursementDraftReviewReady).mockImplementation(async (_id, revision) => {
        serverDraft = { ...serverDraft, status: 'REVIEW_READY', revision: revision + 1 }
        if (stage === 'review' && reviewCalls++ === 0 && change !== 'same') {
          serverDraft = { ...serverDraft, revision: serverDraft.revision + 1, department: nextDepartment }
        }
        return structuredClone(serverDraft)
      })
      const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue(undefined as never)
      const { wrapper, drafts, expense } = await mountView(auth => {
        auth.session = kind === 'travel'
          ? { ...delegatedSession, departments: [first, { id: '200', name: '第二部门' }], selectedDepartment: first }
          : { ...personalSession, departments: [first, { id: '200', name: '第二部门' }], selectedDepartment: first }
        useReimbursementDraftStore().reimbursementKind = kind
      }, false, mobile)
      try {
        const originalFileIds = drafts.files.map(file => file.id)
        expense.items[0]!.description = '确认前尚未保存的合成说明'
        await nextTick(); await openReviewStep(wrapper, mobile)
        expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeUndefined()
        await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
        expect(confirm).toHaveBeenCalledTimes(1)
        if (kind === 'travel') expect(confirm.mock.calls[0]![0]).toContain(first.name)
        expect(updateReimbursementDraft).toHaveBeenCalledTimes(1)
        if (change === 'same') {
          expect(submitOaReimbursement).toHaveBeenCalledTimes(1)
        } else {
          expect(submitOaReimbursement).not.toHaveBeenCalled()
          if (stage === 'lost-save') expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled()
          expect(drafts.currentDraft?.department).toEqual(nextDepartment)
          expect(wrapper.text()).toContain('报销部门已更新，请核对后重新提交')
          expect(expense.items[0]?.description).toBe('确认前尚未保存的合成说明')
          expect(drafts.files.map(file => file.id)).toEqual(originalFileIds)
          await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
          expect(confirm).toHaveBeenCalledTimes(2)
          if (kind === 'travel') expect(confirm.mock.calls[1]![0]).toContain(nextDepartment.name)
          expect(submitOaReimbursement).toHaveBeenCalledTimes(1)
          expect(updateReimbursementDraft).toHaveBeenCalledTimes(1)
        }
        expect(useAuthStore().session?.selectedDepartment).toEqual(first)
        expect(uploadReimbursementDraftFile).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true])('confirms the saved delegated department after removing an approval, mobile=%s', async mobile => {
    const first = { id: '100', name: '原部门' }
    const second = { id: '200', name: '已保存的新部门' }
    const other = { ...linkedApproval, processInstanceId: 'synthetic-other-travel', originatorDepartmentId: second.id }
    serverDraft = makeDraft({ department: first, input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
      relatedApprovals: [{ ...linkedApproval, originatorDepartmentId: first.id }, other], relatedApprovalCount: 2 })
    vi.mocked(replaceReimbursementRelatedApprovals).mockImplementation(async (_id, revision) => {
      serverDraft = { ...serverDraft, revision: revision + 1, department: second, relatedApprovals: [other], relatedApprovalCount: 1 }
      return serverDraft
    })
    vi.mocked(updateReimbursementDraft).mockImplementation(async (_id, revision, input) => {
      // The backend retains its verified accounting marker during an ordinary save.
      serverDraft = { ...serverDraft, revision: revision + 1,
        input: { ...structuredClone(input), accountingSourceVerified: true } }
      return serverDraft
    })
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
    const { wrapper, drafts } = await mountView(auth => {
      auth.session = { ...delegatedSession, departments: [first, second], selectedDepartment: first }
    }, false, mobile)
    try {
      wrapper.getComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [
        { ...selection, processInstanceId: other.processInstanceId },
      ])
      await flushPromises()
      expect(drafts.currentDraft?.department).toEqual(second)
      expect(useAuthStore().session?.selectedDepartment).toEqual(first)
      await openReviewStep(wrapper, mobile)
      expect(visibleButton(wrapper, '提交 OA').attributes('disabled')).toBeUndefined()
      await visibleButton(wrapper, '提交 OA').trigger('click'); await flushPromises()
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining(`${delegatedSession.user.name}（${second.name}）`),
        '提交报销申请', expect.anything())
      expect(confirm.mock.calls[0]![0]).not.toContain(first.name)
      expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['pending', 'expired'].flatMap((state) =>
    ['missingEditingState', 'legacyClockTimes'].flatMap((format) =>
      ['settings', 'history'].map((destination) => ({ mobile, state, format, destination }))),
  )))('opens $destination from saved readonly $state/$format without saving normalization, mobile=$mobile', async ({ mobile, state, format, destination }) => {
    const input = canonicalNoSubsidyInput()
    if (format === 'missingEditingState') delete input.editingState
    else {
      const trip = { tripType: 'business' as const, startDate: '2026-09-01', startTime: '08:30', endDate: '2026-09-02', endTime: '19:00' }
      input.trip = trip
      input.editingState = { includeSubsidy: true, trip, trips: [] }
    }
    serverDraft = makeDraft({ input, ...(state === 'pending'
      ? { recoverySourceDraftId: 'failed-source', recoveryPending: true } : { status: 'EXPIRED' as const }) })
    const submitted = makeDraft({ id: 'older-submission', status: 'LOCKED', revision: 5 })
    vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
      { id: submitted.id, lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 1 },
    ])
    vi.mocked(getReimbursementDraft).mockImplementation(async (id) => id === submitted.id ? submitted : serverDraft)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id) => ({
      draftId: id, revision: id === submitted.id ? submitted.revision : serverDraft.revision, items: [],
    }))
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      draftId: submitted.id, status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
    }))
    const { wrapper, router, drafts } = await mountView(undefined, false, mobile)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
    if (destination === 'settings') {
      await router.push(mobile ? '/m/settings' : '/admin/settings')
      expect(router.currentRoute.value.path).toBe(mobile ? '/m/settings' : '/admin/settings')
    } else {
      await visibleButton(wrapper, '报销记录').trigger('click')
      await flushPromises()
      await visibleButton(wrapper, '查看明细').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(submitted.id)
      await visibleButton(wrapper, '返回当前报销').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    }
    expect(confirm).not.toHaveBeenCalled()
    expect(updateReimbursementDraft).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each([false, true].flatMap(mobile => (['travel', 'general'] as const).map(kind => ({ mobile, kind }))))(
    'clears a previous submission while initializing an editable $kind draft, mobile=$mobile', async ({ mobile, kind }) => {
      serverDraft = makeDraft({ kind, input: canonicalNoSubsidyInput() })
      const { wrapper, drafts } = await mountView(() => {
        useReimbursementDraftStore().reimbursementKind = kind
        const previous = useReimbursementSubmissionStore()
        previous.activeDraftId = 'synthetic-previous-locked'
        previous.submission = submissionResult({ draftId: 'synthetic-previous-locked', status: 'FAILED_FINAL' })
        previous.idempotencyKey = 'synthetic-previous-key'
      }, false, mobile)
      try {
        const submission = useReimbursementSubmissionStore()
        expect(submission.activeDraftId).toBe(serverDraft.id)
        expect(submission.submission).toBeNull()
        expect(submission.idempotencyKey).toBeNull()
        expect(submission.polling).toBe(false)
        expect(drafts.currentDraft?.id).toBe(serverDraft.id)
        expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
        expect(getOaReimbursementSubmissionForDraft).not.toHaveBeenCalled()
        expect(submitOaReimbursement).not.toHaveBeenCalled()
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { wrapper.unmount() }
    },
  )

  it.each([false, true].flatMap((mobile) => (
    ['QUEUED', 'UPLOADING', 'FAILED_RETRYABLE', 'MANUAL_REVIEW', 'OA_CREATING', 'RECONCILING', 'VERIFYING'] as const
  ).map((status) => ({ mobile, status }))))(
    'restores unfinished submission on the current page without another reimbursement (%j)',
    async ({ mobile, status }) => {
      serverDraft = makeDraft({ status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z' })
      serverDraft.template.configVersion = 11
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status }))
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      const panel = wrapper.get('[data-testid="submission-status"]')
      expect(panel.element.contains(visibleButton(wrapper, '新开一笔').element)).toBe(false)
      expect(wrapper.get('.hero-links').element.contains(visibleButton(wrapper, '新开一笔').element)).toBe(true)
      expect(wrapper.get('.hero-links').findAll('button, a').at(-1)!.text()).toBe('新开一笔')
      expect(getOaReimbursementSubmissionForDraft).toHaveBeenCalledWith(serverDraft.id, expect.anything())
      expect(listReimbursementSubmissionHistory).not.toHaveBeenCalled()
      expect(wrapper.text()).toContain('报销记录')
      expect(wrapper.text()).not.toContain('重新填写')
      expect(wrapper.text()).not.toContain('返回报销')
      expect(wrapper.text()).not.toContain('按新表单重新填写')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      wrapper.unmount()
    },
  )
  it.each([false, true])('ignores a late workspace initialization after a session returns mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const staleWorkspace = deferred<{ items: ReimbursementDraft[]; total: number }>()
    const oldA = makeDraft({ id: 'old-a', workspaceRetired: true, input: canonicalNoSubsidyInput() })
    const currentA = makeDraft({ id: 'current-a', input: canonicalNoSubsidyInput() })
    const currentB = makeDraft({ id: 'current-b', department: { id: '200', name: '另一部门' }, input: canonicalNoSubsidyInput() })
    vi.mocked(listWorkspaceReimbursements).mockReturnValueOnce(staleWorkspace.promise)
      .mockResolvedValueOnce({ items: [currentB], total: 1 })
      .mockResolvedValueOnce({ items: [currentA], total: 1 })
    vi.mocked(getReimbursementDraft).mockImplementation(async (id) => id === oldA.id ? oldA : id === currentB.id ? currentB : currentA)
    vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id) => ({ draftId: id, revision: 1, items: [] }))
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const auth = useAuthStore()
    try {
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      auth.session!.csrfToken = 'synthetic-session-b'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(currentB.id)
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      auth.session!.csrfToken = 'synthetic-csrf'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(currentA.id)
      expense.items[0]!.description = '返回原部门后，用户正在填写的新内容'
      await nextTick()
      staleWorkspace.resolve({ items: [oldA], total: 1 })
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(currentA.id)
      expect(expense.items[0]?.description).toBe('返回原部门后，用户正在填写的新内容')
    } finally { staleWorkspace.resolve({ items: [oldA], total: 1 }); wrapper.unmount() }
  })

  it.each([false, true].flatMap(mobile => ['legacy', 'empty'].map(oldResult => ({ mobile, oldResult }))))(
    'ignores an old $oldResult workspace while waiting for its options, mobile=$mobile', async ({ mobile, oldResult }) => {
      serverDraft.input = canonicalNoSubsidyInput()
      const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
      const pending = deferred<Awaited<ReturnType<typeof getOaReimbursementOptions>>>()
      const options = JSON.parse(JSON.stringify(drafts.reimbursementOptions!))
      try {
        const oldItems = oldResult === 'legacy' ? [makeDraft({ id: 'synthetic-old-a' }), makeDraft({ id: 'synthetic-old-b' })] : []
        vi.mocked(listWorkspaceReimbursements).mockResolvedValueOnce({ items: oldItems, total: oldItems.length })
        vi.mocked(getOaReimbursementOptions).mockReturnValueOnce(pending.promise)
        useAuthStore().session!.csrfToken = 'synthetic-session-b'
        await flushPromises()
        serverDraft = makeDraft({ id: 'synthetic-current-after-options', input: canonicalNoSubsidyInput() })
        useAuthStore().session!.csrfToken = 'synthetic-csrf'
        await flushPromises()
        expect(drafts.currentDraft?.id).toBe(serverDraft.id)
        expense.items[0]!.description = '新一轮恢复后的输入'
        await nextTick()
        pending.resolve(options)
        await flushPromises()
        expect(wrapper.find('[data-testid="legacy-drafts"]').exists()).toBe(false)
        expect(drafts.currentDraft?.id).toBe(serverDraft.id)
        expect(expense.items[0]?.description).toBe('新一轮恢复后的输入')
        expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
        expect(createReimbursementDraft).not.toHaveBeenCalled()
      } finally { pending.resolve(options); wrapper.unmount() }
    },
  )

  it.each([false, true])('ignores a late workspace detail after returning to the original session, mobile=%s', async mobile => {
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
    const pending = deferred<ReimbursementDraft>()
    const old = makeDraft({ id: 'synthetic-old-detail', input: canonicalNoSubsidyInput() })
    try {
      vi.mocked(getReimbursementDraft).mockReturnValueOnce(pending.promise)
      serverDraft = old
      useAuthStore().session!.csrfToken = 'synthetic-session-b'
      await flushPromises()
      const current = makeDraft({ id: 'synthetic-returned-current', input: canonicalNoSubsidyInput() })
      serverDraft = current
      useAuthStore().session!.csrfToken = 'synthetic-csrf'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(current.id)
      expense.items[0]!.description = '原会话恢复后继续编辑的说明'
      await nextTick()
      pending.resolve(old)
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(current.id)
      expect(expense.items[0]?.description).toBe('原会话恢复后继续编辑的说明')
      expect(drafts.files).toEqual(serverFiles)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { pending.resolve(old); wrapper.unmount() }
  })

  it.each([false, true])('does not create an employee workspace after the page unmounts, mobile=%s', async mobile => {
    serverDraft.input = canonicalNoSubsidyInput()
    const pending = deferred<Awaited<ReturnType<typeof listWorkspaceReimbursements>>>()
    vi.mocked(listReimbursementEmployees).mockResolvedValue([coworker])
    vi.mocked(prepareReimbursementContext).mockResolvedValue(structuredClone(delegatedSession))
    vi.mocked(listWorkspaceReimbursements).mockImplementation(request => request?.reimbursementContext
      ? pending.promise : Promise.resolve({ items: [serverDraft], total: 1 }))
    const { wrapper } = await mountView(auth => { auth.session = personalSession }, false, mobile)
    try {
      await selectCoworker(wrapper)
      expect(getOaReimbursementOptions).toHaveBeenCalledWith(expect.objectContaining({ reimbursementContext: delegatedSession.reimbursementContext }))
    } finally { wrapper.unmount() }
    pending.resolve({ items: [], total: 0 })
    await flushPromises()
    expect(createReimbursementDraft).not.toHaveBeenCalled()
    expect(useAuthStore().session?.user.userId).toBe(personalSession.user.userId)
  })

  it.each([false, true])('does not arbitrarily adopt one of multiple legacy workspaces during recovery readback, mobile=%s', async mobile => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({ status: 'FAILED_FINAL', pollAfterMs: 0 }))
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      const target = makeDraft({ id: 'synthetic-recovery-target', recoverySourceDraftId: serverDraft.id })
      vi.mocked(recoverReimbursementDraft).mockRejectedValueOnce(new Error('合成恢复响应丢失'))
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [target, makeDraft({ id: 'synthetic-legacy-second' })], total: 2 })
      const detailReads = vi.mocked(getReimbursementDraft).mock.calls.length
      await visibleButton(wrapper, '保留内容重新处理').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(wrapper.text()).toContain('合成恢复响应丢失')
      expect(getReimbursementDraft).toHaveBeenCalledTimes(detailReads)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('ignores a late autosave failure after a session roundtrip mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const save = deferred<ReimbursementDraft>()
    serverDraft.input = canonicalNoSubsidyInput()
    const currentA = structuredClone(serverDraft)
    const currentB = makeDraft({ id: 'b-draft', department: { id: '200', name: '另一部门' }, input: canonicalNoSubsidyInput() })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    const auth = useAuthStore()
    try {
      await vi.advanceTimersByTimeAsync(650)
      vi.mocked(updateReimbursementDraft).mockReturnValueOnce(save.promise)
      expense.items[0]!.description = '旧会话里的输入'
      await vi.advanceTimersByTimeAsync(650)
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [currentB], total: 1 })
      serverDraft = currentB
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      auth.session!.csrfToken = 'synthetic-session-b'
      await flushPromises()
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [currentA], total: 1 })
      serverDraft = currentA
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      auth.session!.csrfToken = 'synthetic-csrf'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(currentA.id)
      expect(expense.items[0]?.description).toBe(currentA.input.items[0]?.description)
      const newSave = deferred<ReimbursementDraft>()
      vi.mocked(updateReimbursementDraft).mockReturnValueOnce(newSave.promise)
      expense.items[0]!.description = '新会话正在保存的内容'
      await vi.advanceTimersByTimeAsync(650)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('保存中')
      save.reject(new Error('旧会话的保存响应失败'))
      await flushPromises()
      expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('保存中')
      newSave.resolve(makeDraft({ ...currentA, revision: 2, input: {
        ...currentA.input, items: [{ ...currentA.input.items[0]!, description: '新会话正在保存的内容' }],
      } }))
      await flushPromises()
      expect(wrapper.get('[data-testid="autosave-status"]').text()).toBe('已保存')
    } finally { save.reject(new Error('end')); wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['confirmation', 'review'].map((stage) => ({ mobile, stage }))))(
    'does not continue an old OA $stage after a session roundtrip, mobile=$mobile', async ({ mobile, stage }) => {
      vi.useFakeTimers()
      const confirmation = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
      const review = deferred<ReimbursementDraft>()
      const confirm = vi.spyOn(ElMessageBox, 'confirm')
      if (stage === 'confirmation') confirm.mockReturnValueOnce(confirmation.promise)
      else confirm.mockResolvedValueOnce(undefined as never)
      const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      const currentA = structuredClone(serverDraft)
      if (stage === 'review') vi.mocked(markReimbursementDraftReviewReady).mockReturnValueOnce(review.promise)
      if (mobile) await wrapper.findAll('.mobile-step-nav button')[3]!.trigger('click')
      await visibleButton(wrapper, '提交 OA').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      if (stage === 'review') expect(markReimbursementDraftReviewReady).toHaveBeenCalledOnce()
      const currentB = makeDraft({ id: 'other-department', department: { id: '200', name: '另一部门' }, input: canonicalNoSubsidyInput() })
      const auth = useAuthStore()
      for (const current of [currentB, currentA]) {
        serverDraft = current
        vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [current], total: 1 })
        drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
        auth.session!.csrfToken = current.id === currentA.id ? 'synthetic-csrf' : 'synthetic-session-b'
        await flushPromises()
        expect(drafts.currentDraft?.id).toBe(current.id)
      }
      confirmation.resolve(undefined as never)
      review.resolve({ ...currentA, status: 'REVIEW_READY', revision: currentA.revision + 1 })
      await flushPromises()
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      if (stage === 'confirmation') expect(markReimbursementDraftReviewReady).not.toHaveBeenCalled()
      expect(drafts.currentDraft?.id).toBe(currentA.id)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      wrapper.unmount()
    },
  )

  it.each([false, true])('offers the current workspace when failed recovery discovers a replacement, mobile=%s', async (mobile) => {
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5 })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'FAILED_FINAL', statusVersion: 8, pollAfterMs: 0,
    }))
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    const previous = serverDraft
    serverDraft = makeDraft({ id: 'another-current', input: canonicalNoSubsidyInput() })
    vi.mocked(recoverReimbursementDraft).mockRejectedValueOnce(Object.assign(new Error('已放弃这笔报销，请返回当前报销'), {
      isAxiosError: true, response: { status: 409, data: { error: { code: 'REIMBURSEMENT_DRAFT_REPLACED', message: '已放弃这笔报销，请返回当前报销' } } },
    }))
    await visibleButton(wrapper, '保留内容重新处理').trigger('click')
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(previous.id)
    expect(wrapper.findAll('button').some((button) => button.text() === '打开当前报销')).toBe(true)
    expect(wrapper.findAll('button').some((button) => button.text() === '保留内容重新处理')).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true])('never attaches an old queued approval to a replacement workspace mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const save = deferred<ReimbursementDraft>()
    serverDraft.input = canonicalNoSubsidyInput()
    const currentA = makeDraft({ id: 'new-current-a', input: canonicalNoSubsidyInput() })
    const currentB = makeDraft({ id: 'b-draft', department: { id: '200', name: '另一部门' }, input: canonicalNoSubsidyInput() })
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    const auth = useAuthStore()
    try {
      await vi.advanceTimersByTimeAsync(650)
      vi.mocked(updateReimbursementDraft).mockReturnValueOnce(save.promise)
      expense.items[0]!.description = '旧会话里的输入'
      await vi.advanceTimersByTimeAsync(650)
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [currentB], total: 1 })
      serverDraft = currentB
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      auth.session!.csrfToken = 'synthetic-session-b'
      await flushPromises()
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [currentA], total: 1 })
      serverDraft = currentA
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      auth.session!.csrfToken = 'synthetic-csrf'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(currentA.id)
      expect(drafts.currentDraft?.relatedApprovals).toEqual([])
      save.reject(new Error('旧会话的保存响应失败'))
      await flushPromises()
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
      expect(drafts.currentDraft?.relatedApprovals).toEqual([])
    } finally { save.reject(new Error('end')); wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['cancel', 'restore'].map((choice) => ({ mobile, choice }))))('protects live edits before recovery ($choice), mobile=$mobile', async ({ mobile, choice }) => {
    vi.useFakeTimers()
    vi.mocked(recoverReimbursementDraft).mockReset()
    serverDraft = makeDraft({ input: canonicalNoSubsidyInput() })
    const pending = deferred<ReimbursementDraft>()
    vi.mocked(replaceReimbursementRelatedApprovals).mockReturnValueOnce(pending.promise)
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    const confirm = vi.spyOn(ElMessageBox, 'confirm')
    if (choice === 'cancel') confirm.mockRejectedValueOnce('cancel')
    else confirm.mockResolvedValueOnce(undefined as never)
    try {
      await wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      expect(replaceReimbursementRelatedApprovals).toHaveBeenCalledOnce()
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expense.items[0]!.description = '用户在原页尚未保存的真实说明'
      await nextTick()
      serverDraft = makeDraft({
        status: 'LOCKED', revision: 5, lockedAt: '2026-09-04T00:02:00Z',
        input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: true },
        relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
      })
      pending.reject(new Error('关联审批保存响应丢失'))
      await flushPromises()
      expect(drafts.currentDraft?.status).toBe('LOCKED')
      expect(drafts.currentDraft?.revision).toBe(5)
      expect(expense.items[0]?.description).toBe('用户在原页尚未保存的真实说明')
      const beforeRecoveryUnload = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(beforeRecoveryUnload)
      expect(beforeRecoveryUnload.defaultPrevented).toBe(true)
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValueOnce(submissionResult({
        status: 'FAILED_FINAL', statusVersion: 8,
        error: { code: 'OA_CREATE_REJECTED', message: '钉钉明确拒绝创建' }, pollAfterMs: 0,
      }))
      await visibleButton(wrapper, '重新查找提交记录').trigger('click')
      await flushPromises()
      expect(expense.items[0]?.description).toBe('用户在原页尚未保存的真实说明')
      vi.mocked(recoverReimbursementDraft).mockImplementationOnce(async (_id, revision) => {
        expect(revision).toBe(serverDraft.revision)
        serverDraft = makeDraft({
          id: 'recovery-target', recoverySourceDraftId: 'draft-1', revision: 2,
          input: { ...canonicalNoSubsidyInput(), accountingSourceVerified: false },
          relatedApprovals: [linkedApproval], relatedApprovalCount: 1,
        })
        return serverDraft
      })
      await visibleButton(wrapper, '保留内容重新处理').trigger('click')
      await flushPromises()
      expect(confirm).toHaveBeenCalledOnce()
      expect(confirm.mock.calls[0]?.[0]).toContain('本页未保存的修改')
      if (choice === 'cancel') {
        expect(recoverReimbursementDraft).not.toHaveBeenCalled()
        expect(drafts.currentDraft?.id).toBe('draft-1')
        expect(expense.items[0]?.description).toBe('用户在原页尚未保存的真实说明')
      } else {
        expect(recoverReimbursementDraft).toHaveBeenCalledOnce()
        expect(drafts.currentDraft?.id).toBe('recovery-target')
        expect(expense.items[0]?.description).toBe(baseInput.items[0]?.description)
      }
    } finally { wrapper.unmount() }
  })
  it.each([false, true])('discards an old recovery confirmation after the session changes, mobile=%s', async (mobile) => {
    vi.mocked(recoverReimbursementDraft).mockReset()
    serverDraft = makeDraft({ status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
    vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
      status: 'FAILED_FINAL', statusVersion: 8, pollAfterMs: 0,
    }))
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    expense.items[0]!.description = '原会话尚未保存的说明'
    await nextTick()
    const confirmation = deferred<Awaited<ReturnType<typeof ElMessageBox.confirm>>>()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockReturnValueOnce(confirmation.promise)
    await visibleButton(wrapper, '保留内容重新处理').trigger('click')
    await flushPromises()
    expect(confirm).toHaveBeenCalledOnce()
    serverDraft = makeDraft({ id: 'new-session-current', input: canonicalNoSubsidyInput() })
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [serverDraft], total: 1 })
    drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
    useAuthStore().session!.user.userId = 'new-session-user'
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe(serverDraft.id)
    confirmation.resolve(undefined as never)
    await flushPromises()
    expect(recoverReimbursementDraft).not.toHaveBeenCalled()
    expect(drafts.currentDraft?.id).toBe(serverDraft.id)
    expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => ['success', 'lost-response'].map((response) => ({ mobile, response }))))(
    'recovers the latest failed reimbursement after an earlier recovery ($response), mobile=$mobile', async ({ mobile, response }) => {
      vi.mocked(recoverReimbursementDraft).mockReset()
      vi.mocked(listWorkspaceReimbursements).mockImplementation(async () => ({ items: [serverDraft], total: 1 }))
      const original = makeDraft({ id: 'failed-a', status: 'LOCKED', revision: 5 })
      serverDraft = makeDraft({ id: 'failed-b', status: 'LOCKED', revision: 9, recoverySourceDraftId: original.id,
        input: { ...canonicalNoSubsidyInput(), items: [{ ...baseInput.items[0]!, description: '第二次提交前保存的说明' }] } })
      const failedAgain = serverDraft
      vi.mocked(getReimbursementDraft).mockImplementation(async (id) => id === original.id ? original : serverDraft)
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
        draftId: failedAgain.id, status: 'FAILED_FINAL', statusVersion: 8, pollAfterMs: 0,
      }))
      vi.mocked(recoverReimbursementDraft).mockImplementation(async (sourceId, revision) => {
        if (sourceId === failedAgain.id) {
          expect(revision).toBe(failedAgain.revision)
          serverDraft = makeDraft({ id: 'recovered-c', recoverySourceDraftId: failedAgain.id, input: failedAgain.input })
          if (response === 'lost-response') throw new Error('恢复响应丢失')
        }
        return serverDraft
      })
      const { wrapper, drafts, expense } = await mountView(undefined, false, mobile)
      await visibleButton(wrapper, '保留内容重新处理').trigger('click')
      await flushPromises()
      expect(vi.mocked(recoverReimbursementDraft).mock.calls[0]?.[0]).toBe(failedAgain.id)
      expect(drafts.currentDraft?.id).toBe('recovered-c')
      expect(drafts.currentDraft?.status).toBe('DRAFT')
      expect(expense.items[0]?.description).toBe('第二次提交前保存的说明')
      expect(wrapper.text()).not.toContain('恢复响应丢失')
      expect(submitOaReimbursement).not.toHaveBeenCalled()
      wrapper.unmount()
    },
  )


  it.each([false, true])('rechecks the workspace instead of reusing cached detail after returning from settings, mobile=%s', async (mobile) => {
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, drafts, router } = await mountView(undefined, false, mobile)
    try {
      const original = structuredClone(serverDraft)
      await router.push(mobile ? '/m/settings' : '/admin/settings')
      await flushPromises()
      serverDraft = { ...original, workspaceRetired: true }
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [original], total: 1 })
      await router.push(mobile ? '/m' : '/')
      await flushPromises()
      expect(wrapper.text()).toContain('报销内容加载失败')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      serverDraft = makeDraft({ id: 'new-current-after-settings', input: canonicalNoSubsidyInput() })
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [serverDraft], total: 1 })
      await visibleButton(wrapper, '重新加载').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(serverDraft.id)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true])('does not restore a workspace retired during initialization, mobile=%s', async (mobile) => {
    const retired = makeDraft({ id: 'retired-during-read', workspaceRetired: true, input: canonicalNoSubsidyInput() })
    serverDraft = retired
    vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [{ ...retired, workspaceRetired: false }], total: 1 })
    const { wrapper, drafts } = await mountView(undefined, false, mobile)
    try {
      expect(drafts.currentDraft).toBeNull()
      expect(wrapper.text()).toContain('报销内容加载失败')
      serverDraft = makeDraft({ id: 'live-after-retry', input: canonicalNoSubsidyInput() })
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [serverDraft], total: 1 })
      await visibleButton(wrapper, '重新加载').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('live-after-retry')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(createReimbursementDraft).not.toHaveBeenCalled()
    } finally { wrapper.unmount() }
  })

  it.each([false, true].flatMap((mobile) => ['replaced', 'empty', 'network', 'empty-retired'].map((state) => ({ mobile, state }))))(
    'returns to the authoritative current reimbursement $state mobile=$mobile', async ({ mobile, state }) => {
      serverDraft.input = canonicalNoSubsidyInput()
      const origin = serverDraft
      const historical = makeDraft({ id: 'historical-success', status: 'LOCKED', revision: 5, input: canonicalNoSubsidyInput() })
      const replacement = makeDraft({ id: 'actual-current-b', input: { ...canonicalNoSubsidyInput(), items: [] } })
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [origin], total: 1 })
      vi.mocked(listReimbursementSubmissionHistory).mockResolvedValue([
        { id: historical.id, lockedAt: '2026-09-04T00:03:00Z', relatedApprovalCount: 1 },
      ])
      vi.mocked(getReimbursementDraft).mockImplementation(async (id) => {
        if (id === historical.id) return historical
        if (id === origin.id) {
          if (state === 'empty' && origin.workspaceRetired) throw Object.assign(new Error('已清理'), {
            response: { data: { error: { code: 'REIMBURSEMENT_DRAFT_NOT_FOUND' } } },
          })
          return origin
        }
        return serverDraft
      })
      vi.mocked(listReimbursementDraftFiles).mockImplementation(async (id) => ({
        draftId: id, revision: id === historical.id ? historical.revision : id === origin.id ? origin.revision : serverDraft.revision,
        items: id === origin.id ? [activeFile] : [],
      }))
      vi.mocked(getOaReimbursementSubmissionForDraft).mockResolvedValue(submissionResult({
        draftId: historical.id, status: 'SUBMITTED', statusVersion: 8, pollAfterMs: 0,
      }))
      const { wrapper, drafts } = await mountView(undefined, false, mobile)
      await visibleButton(wrapper, '报销记录').trigger('click')
      await flushPromises()
      await visibleButton(wrapper, '查看明细').trigger('click')
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe(historical.id)
      const workspaceReads = vi.mocked(listWorkspaceReimbursements).mock.calls.length
      origin.workspaceRetired = true
      if (state === 'replaced') {
        serverDraft = replacement
        vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [replacement], total: 1 })
      } else if (state === 'empty' || state === 'empty-retired') {
        vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [], total: 0 })
        if (state === 'empty-retired') {
          vi.mocked(createReimbursementDraft).mockImplementationOnce(async (input) => {
            const prepared = makeDraft({ id: 'prepared-b', input })
            serverDraft = { ...prepared, workspaceRetired: true }
            return prepared
          })
        }
      } else {
        vi.mocked(listWorkspaceReimbursements).mockRejectedValue(new Error('工作区网络读取失败'))
      }
      await visibleButton(wrapper, '返回当前报销').trigger('click')
      await flushPromises()
      const observed = {
        id: drafts.currentDraft?.id,
        workspaceReads: vi.mocked(listWorkspaceReimbursements).mock.calls.length - workspaceReads,
        creates: vi.mocked(createReimbursementDraft).mock.calls.length,
        error: wrapper.text().includes('工作区网络读取失败') || wrapper.text().includes('当前报销读取失败'),
      }
      if (state === 'empty-retired') {
        expect(drafts.currentDraft?.id).toBe(historical.id)
        expect(wrapper.text()).toContain('当前报销已变化')
        serverDraft = replacement
        vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [replacement], total: 1 })
        await visibleButton(wrapper, '返回当前报销').trigger('click')
        await flushPromises()
        expect(drafts.currentDraft?.id).toBe(replacement.id)
        expect(createReimbursementDraft).toHaveBeenCalledOnce()
      }
      wrapper.unmount()
      expect(observed).toMatchObject(state === 'replaced'
        ? { id: replacement.id, workspaceReads: 1, creates: 0 }
        : state === 'empty' ? { id: 'draft-created', workspaceReads: 1, creates: 1 }
          : { id: historical.id, workspaceReads: 1, creates: state === 'empty-retired' ? 1 : 0 })
      expect(submitOaReimbursement).not.toHaveBeenCalled()
    },
  )


  it('cancels a desktop preview waiting for a save when the session changes', async () => {
    vi.useFakeTimers()
    const { wrapper, drafts, expense } = await mountView(undefined, false, false, true)
    const auth = useAuthStore()
    const pendingSave = deferred<ReimbursementDraft>()
    vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pendingSave.promise)
    const opened: string[] = []
    const readPreview = vi.spyOn(drafts, 'readAttachmentPreview').mockImplementation(async () => {
      opened.push(drafts.currentDraft!.id)
      return undefined
    })
    expense.items[0]!.amount = '45.00'
    await nextTick()
    const preview = wrapper.get('[data-testid="excel-preview-button"]')
    expect(preview.attributes('disabled')).toBeUndefined()
    await preview.trigger('click')
    await flushPromises()
    expect(updateReimbursementDraft).toHaveBeenCalledOnce()
    expect(readPreview).not.toHaveBeenCalled()
    const oldInput = structuredClone(vi.mocked(updateReimbursementDraft).mock.calls[0]![2])
    drafts.reset()
    expense.reset()
    useReimbursementSubmissionStore().reset()
    serverDraft = makeDraft({ id: 'replacement-user-draft', input: canonicalNoSubsidyInput() })
    auth.session = { ...auth.session!, user: { userId: 'replacement-user', name: 'Synthetic B' } }
    await nextTick()
    await flushPromises()
    expect(drafts.currentDraft?.id).toBe('replacement-user-draft')
    pendingSave.resolve(makeDraft({ revision: 2, input: oldInput }))
    await flushPromises()
    expect(opened).toEqual([])
    wrapper.unmount()
  })

  it.each([false, true].flatMap((mobile) => ['saving', 'resolving'].map((stage) => ({ mobile, stage }))))(
    'cancels old approval department work after an identity switch ($stage), mobile=$mobile', async ({ mobile, stage }) => {
      vi.useFakeTimers()
      serverDraft.input = canonicalNoSubsidyInput()
      const pendingSave = deferred<ReimbursementDraft>()
      const pendingDepartment = deferred<Awaited<ReturnType<typeof correctReimbursementDepartment>>>()
      const { wrapper, drafts, expense } = await mountView((auth) => {
        auth.session!.departments.push({ id: '200', name: '另一部门' })
      }, false, mobile)
      if (stage === 'saving') {
        vi.mocked(updateReimbursementDraft).mockReturnValueOnce(pendingSave.promise)
        expense.items[0]!.description = '旧部门尚未保存的输入'
      } else vi.mocked(correctReimbursementDepartment).mockReturnValueOnce(pendingDepartment.promise)
      wrapper.findComponent(TravelApprovalSelectorStub).vm.$emit('update:modelValue', [selection])
      await flushPromises()
      const oldInput = vi.mocked(updateReimbursementDraft).mock.calls.at(-1)?.[2]
      expect(correctReimbursementDepartment).toHaveBeenCalledTimes(stage === 'resolving' ? 1 : 0)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
      expect(visibleButton(wrapper, '新开一笔').attributes()).toHaveProperty('disabled')
      serverDraft = makeDraft({ id: 'new-identity-current', input: canonicalNoSubsidyInput() })
      vi.mocked(listWorkspaceReimbursements).mockResolvedValue({ items: [serverDraft], total: 1 })
      drafts.reset(); expense.reset(); useReimbursementSubmissionStore().reset()
      const auth = useAuthStore()
      auth.session!.user.userId = 'replacement-user'
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('new-identity-current')
      if (stage === 'saving') pendingSave.resolve(makeDraft({ revision: 2, input: oldInput! }))
      else pendingDepartment.resolve({ draft: makeDraft({ department: { id: '200', name: '另一部门' } }), selectedDepartment: { id: '200', name: '另一部门' } })
      await flushPromises()
      expect(drafts.currentDraft?.id).toBe('new-identity-current')
      expect(auth.session?.selectedDepartment?.id).toBe('100')
      expect(replaceReimbursementRelatedApprovals).not.toHaveBeenCalled()
      expect(wrapper.findComponent(TravelApprovalSelectorStub).props('busy')).toBe(false)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(wrapper.text()).not.toContain('登录或部门状态已变化')
      wrapper.unmount()
    },
  )

  it.each([false, true])('accepts its own saved content after a lost autosave response, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      const { readback } = savedExpenseReadbackFixture()
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision) => {
        serverDraft = { ...serverDraft, revision: revision + 1, input: readback }
        throw new Error('Synthetic committed response lost')
      })
      expense.items[0]!.amount = '44.8'
      expense.items[0]!.description = '合成员工已保存的修改'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(drafts.currentDraft?.revision).toBe(2)
      expect(drafts.revisionConflict).toBe(false)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
      expect(wrapper.find('[data-testid="autosave-error"]').exists()).toBe(false)
      expect(expense.items[0]!.description).toBe('合成员工已保存的修改')
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('reconciles an unconfirmed earlier save before saving newer local edits, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision, input) => {
        serverDraft = { ...serverDraft, revision: revision + 1, input: structuredClone(input) }
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback unavailable'))
        throw new Error('Synthetic committed response lost')
      })
      expense.items[0]!.description = '第一次已保存但响应丢失'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(drafts.currentDraft?.revision).toBe(1)
      expense.items[0]!.description = '断连后继续填写的新内容'
      await nextTick()
      await visibleButton(wrapper, '重试保存').trigger('click')
      await flushPromises()
      expect(drafts.revisionConflict).toBe(false)
      expect(serverDraft.input.items[0]!.description).toBe('断连后继续填写的新内容')
      expect(expense.items[0]!.description).toBe('断连后继续填写的新内容')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('protects a concurrent server edit after an unconfirmed save, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision, input) => {
        serverDraft = { ...serverDraft, revision: revision + 1, input: structuredClone(input) }
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback unavailable'))
        throw new Error('Synthetic committed response lost')
      })
      expense.items[0]!.description = '本页第一次保存'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      serverDraft = structuredClone(serverDraft)
      serverDraft.revision += 1
      serverDraft.input.items[0]!.description = '另一页面已保存的内容'
      expense.items[0]!.description = '本页断连后继续修改'
      await nextTick()
      await visibleButton(wrapper, '重试保存').trigger('click')
      await flushPromises()
      expect(updateReimbursementDraft).toHaveBeenCalledOnce()
      expect(serverDraft.input.items[0]!.description).toBe('另一页面已保存的内容')
      expect(drafts.revisionConflict).toBe(true)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(true)
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('reconciles an unconfirmed save before deleting a material, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    const extraFile = { ...activeFile, id: 'extra-attachment', role: 'ATTACHMENT_ONLY' as const }
    serverFiles.push(extraFile)
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision, input) => {
        serverDraft = { ...serverDraft, revision: revision + 1, input: structuredClone(input) }
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback unavailable'))
        throw new Error('Synthetic committed response lost')
      })
      expense.items[0]!.description = '已保存后继续处理材料'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      vi.mocked(deleteReimbursementDraftFile).mockImplementationOnce(async (_id, fileId, revision) => {
        expect(revision).toBe(serverDraft.revision)
        serverDraft = { ...serverDraft, revision: revision + 1 }
        serverFiles = serverFiles.filter((file) => file.id !== fileId)
        return { draftId: serverDraft.id, deletedFileId: fileId, revision: serverDraft.revision }
      })
      await drafts.removeFile(extraFile.id)
      await flushPromises()
      expect(drafts.currentDraft?.revision).toBe(3)
      expect(serverDraft.input.items[0]!.description).toBe(expense.items[0]!.description)
      expect(drafts.files.some((file) => file.id === extraFile.id)).toBe(false)
      expect(drafts.revisionConflict).toBe(false)
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('reconciles an unconfirmed save before starting an upload pipeline, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    serverDraft.input = canonicalNoSubsidyInput()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision, input) => {
        serverDraft = { ...serverDraft, revision: revision + 1, input: structuredClone(input) }
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback unavailable'))
        throw new Error('Synthetic committed response lost')
      })
      expense.items[0]!.description = '已保存后继续上传材料'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      vi.mocked(uploadReimbursementDraftFile).mockImplementationOnce(async (_id, revision) => {
        expect(revision).toBe(serverDraft.revision)
        const file = { ...activeFile, id: 'uploaded-after-save' }
        serverDraft = { ...serverDraft, revision: revision + 1 }
        serverFiles.push(file)
        return { draftId: serverDraft.id, revision: serverDraft.revision, file }
      }).mockRejectedValueOnce(new Error('Synthetic second upload interrupted'))
      const pipeline = drafts.beginFilePipeline()
      await drafts.uploadFile(new File(['synthetic'], 'synthetic.png'), 'EXPENSE_SOURCE', 'other', true, pipeline)
      // Force the batch-end consistency read to verify the reconciled baseline.
      await drafts.uploadFile(new File(['synthetic'], 'retry.png'), 'EXPENSE_SOURCE', 'other', true, pipeline)
        .catch(() => undefined)
      expect(await drafts.finishFilePipeline(pipeline)).toBe(true)
      expect(drafts.currentDraft?.revision).toBe(3)
      expect(drafts.revisionConflict).toBe(false)
      expect(expense.items[0]!.description).toBe('已保存后继续上传材料')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it.each([false, true])('continues editing after explicitly adopting the latest input following an unconfirmed save, mobile=%s', async (mobile) => {
    vi.useFakeTimers()
    const { wrapper, expense, drafts } = await mountView(undefined, false, mobile)
    try {
      vi.mocked(updateReimbursementDraft).mockImplementationOnce(async (_id, revision, input) => {
        serverDraft = { ...serverDraft, revision: revision + 1, input: structuredClone(input) }
        vi.mocked(getReimbursementDraft).mockRejectedValueOnce(new Error('Synthetic readback unavailable'))
        throw new Error('Synthetic committed response lost')
      })
      expense.items[0]!.description = 'Synthetic first save'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      serverDraft = structuredClone(serverDraft)
      serverDraft.revision += 1
      serverDraft.input.items[0]!.description = 'Synthetic concurrent server change'
      expense.items[0]!.description = 'Synthetic unsaved local change'
      await nextTick()
      await visibleButton(wrapper, '重试保存').trigger('click')
      await flushPromises()
      expect(drafts.revisionConflict).toBe(true)
      vi.spyOn(ElMessageBox, 'confirm').mockRejectedValueOnce('cancel')
        .mockResolvedValueOnce('confirm' as never)
      await visibleButton(wrapper, '核对最新报销内容').trigger('click')
      await flushPromises()
      expect(drafts.revisionConflict).toBe(true)
      expect(expense.items[0]!.description).toBe('Synthetic unsaved local change')
      await visibleButton(wrapper, '核对最新报销内容').trigger('click')
      await flushPromises()
      expect(drafts.revisionConflict).toBe(false)
      expect(expense.items[0]!.description).toBe('Synthetic concurrent server change')
      expense.items[0]!.description = 'Synthetic new edit after accepted reload'
      await nextTick()
      await vi.advanceTimersByTimeAsync(650)
      await flushPromises()
      expect(drafts.revisionConflict).toBe(false)
      expect(updateReimbursementDraft).toHaveBeenCalledTimes(2)
      expect(serverDraft.input.items[0]!.description).toBe('Synthetic new edit after accepted reload')
      expect(wrapper.findComponent(ExpenseItemsCardStub).props('readonly')).toBe(false)
    } finally { wrapper.unmount() }
  })
})
