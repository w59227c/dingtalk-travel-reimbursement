import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ExpenseMaterialFocus } from '@/utils/expenseReview'
import { firstVisibleWorkspaceAction } from '@/utils/visibleAction'
import type { ReimbursementSession } from './useReimbursementSession'
import type { ReimbursementActivity } from './useReimbursementActivity'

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
  const mobileStep = ref(0)
  const mobileSteps = computed(() => isGeneral.value
    ? ['基本信息', '费用材料', '核对提交']
    : ['关联审批', '范围补助', '费用材料', '核对提交'])
  const materialStep = computed(() => mobileSteps.value.length - 2)
  const reviewStep = computed(() => mobileSteps.value.length - 1)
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
    mobileStep.value = 0
    await nextTick()
    if (workspaceReader.accepts(readContext)) scrollToWorkspaceStart()
  }

  function scrollToWorkspaceStart(): void {
    document.querySelector<HTMLElement>('[data-testid="reimbursement-workspace-start"]')
      ?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }

  function selectMobileStep(step: number): void {
    if (!props.mobile || step < 0 || step >= mobileSteps.value.length) return
    mobileStep.value = step
  }

  async function focusMobileMaterial(target: ExpenseMaterialFocus): Promise<void> {
    if (props.mobile) {
      mobileStep.value = materialStep.value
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
    mobileStep, mobileSteps, materialStep, reviewStep, mobileFooterDock, mobileFooterHeight,
    reimbursementPage, workspaceEnd, workspaceStyle, setNoticeClearance, restoreWorkspaceFocus,
    scrollToWorkspaceStart, returnToApprovalStep, selectMobileStep, focusMobileMaterial,
  }
}

export type ReimbursementViewport = ReturnType<typeof useReimbursementViewport>
