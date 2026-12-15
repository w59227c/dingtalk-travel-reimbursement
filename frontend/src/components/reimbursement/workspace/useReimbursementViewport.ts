import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ExpenseMaterialFocus } from '@/utils/expenseReview'
import { firstVisibleWorkspaceAction } from '@/utils/visibleAction'
import type { ReimbursementSession } from './useReimbursementSession'
import type { ReimbursementActivity } from './useReimbursementActivity'

export type ReimbursementStep = 'basics' | 'subsidy' | 'materials' | 'review'

const finalSteps = [
  { id: 'materials', label: '费用材料', heading: '费用与材料' },
  { id: 'review', label: '核对提交', heading: '核对并提交' },
] as const
const stepsByKind = {
  general: [{ id: 'basics', label: '基本信息', heading: '基本信息' }, ...finalSteps],
  travel: [
    { id: 'basics', label: '关联审批', heading: '关联出差审批' },
    { id: 'subsidy', label: '范围补助', heading: '范围与补助' },
    ...finalSteps,
  ],
} as const

/** Keep step navigation, focus and the space reserved for overlays in the same viewport. */
export function useReimbursementViewport(
  session: ReimbursementSession,
  activity: ReimbursementActivity,
  props: { readonly mobile: boolean },
) {
  const { isGeneral, workspaceReader } = session
  const { expenseItemsCard } = activity

  const mobileFooterDock = ref<HTMLElement | null>(null)
  const mobileFooterHeight = ref(0)
  const noticeClearance = ref(0)
  let requiredNoticeClearance = 0
  // Remember the logical step across history reads. Only the navigation UI uses positions.
  const mobileStep = ref<ReimbursementStep>('basics')
  const steps = computed(() => isGeneral.value ? stepsByKind.general : stepsByKind.travel)
  const stepIndex = (id: ReimbursementStep) => steps.value.findIndex(step => step.id === id)
  const mobileStepIndex = computed(() => stepIndex(mobileStep.value))
  const mobileSteps = computed(() => steps.value.map(step => step.label))

  function stepPanel(id: ReimbursementStep) {
    const index = stepIndex(id)
    return { index, heading: steps.value[index]!.heading, mobile: props.mobile, current: mobileStepIndex.value }
  }

  const reimbursementPage = ref<HTMLElement>()
  const workspaceEnd = ref<HTMLElement>()
  let mobileFooterResizeObserver: ResizeObserver | undefined

  function updateNoticeClearance(): void {
    const previous = noticeClearance.value
    if (requiredNoticeClearance >= previous) {
      noticeClearance.value = requiredNoticeClearance
      return
    }
    const page = reimbursementPage.value
    const scroller = document.scrollingElement
    if (!page || !scroller) { noticeClearance.value = requiredNoticeClearance; return }
    const base = parseFloat(getComputedStyle(page).getPropertyValue('--workspace-base-bottom')) || 0
    const spare = Math.max(0, scroller.scrollHeight - scroller.clientHeight - Math.ceil(scroller.scrollTop))
    // Release only the padding that can disappear without clamping the current scroll position.
    noticeClearance.value = previous - spare > Math.max(base, requiredNoticeClearance)
      ? previous - spare : requiredNoticeClearance
  }

  function setNoticeClearance(height: number): void {
    requiredNoticeClearance = height
    updateNoticeClearance()
  }

  function restoreWorkspaceFocus(): void {
    const page = reimbursementPage.value
    if (!page) return
    const target = firstVisibleWorkspaceAction(page, true)
      ?? page.querySelector<HTMLElement>('.mobile-footer-actions button:not(:disabled):not([aria-disabled="true"])')
      ?? workspaceEnd.value
    target?.focus({ preventScroll: true })
  }
  const workspaceStyle = computed(() => ({
    '--mobile-footer-height': props.mobile && mobileFooterHeight.value ? `${mobileFooterHeight.value}px` : undefined,
    '--workspace-notice-clearance': `${noticeClearance.value}px`,
  }))

  async function returnToApprovalStep(): Promise<void> {
    const readContext = workspaceReader.capture()
    mobileStep.value = 'basics'
    await nextTick()
    if (workspaceReader.accepts(readContext)) scrollToWorkspaceStart()
  }

  function scrollToWorkspaceStart(): void {
    document.querySelector<HTMLElement>('[data-testid="reimbursement-workspace-start"]')
      ?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }

  function selectMobileStep(step: ReimbursementStep): void {
    if (props.mobile && stepIndex(step) >= 0) mobileStep.value = step
  }

  function selectStepAt(index: number): void {
    const step = steps.value[index]
    if (step) selectMobileStep(step.id)
  }

  async function focusMobileMaterial(target: ExpenseMaterialFocus): Promise<void> {
    if (props.mobile) {
      mobileStep.value = 'materials'
      await nextTick()
    }
    expenseItemsCard.value?.focusMaterial(target)
  }

  function updateMobileFooterHeight(): void {
    const height = Math.ceil(mobileFooterDock.value?.getBoundingClientRect().height ?? 0)
    if (height > 0) mobileFooterHeight.value = height
  }
  watch(mobileFooterDock, (footer) => {
    mobileFooterResizeObserver?.disconnect()
    mobileFooterResizeObserver = undefined
    mobileFooterHeight.value = 0
    if (!props.mobile || !footer) return
    updateMobileFooterHeight()
    if (typeof ResizeObserver === 'undefined') return
    mobileFooterResizeObserver = new ResizeObserver(updateMobileFooterHeight)
    mobileFooterResizeObserver.observe(footer)
  }, { flush: 'post' })

  onMounted(() => window.addEventListener('scroll', updateNoticeClearance, { passive: true }))
  onBeforeUnmount(() => {
    mobileFooterResizeObserver?.disconnect()
    window.removeEventListener('scroll', updateNoticeClearance)
  })

  return {
    mobileStep, mobileSteps, mobileStepIndex, stepPanel, stepIndex, selectStepAt, mobileFooterDock, mobileFooterHeight,
    reimbursementPage, workspaceEnd, workspaceStyle, setNoticeClearance, restoreWorkspaceFocus,
    scrollToWorkspaceStart, returnToApprovalStep, selectMobileStep, focusMobileMaterial,
  }
}

export type ReimbursementViewport = ReturnType<typeof useReimbursementViewport>
