import { nextTick } from 'vue'

export function workspaceViewport(element: HTMLElement): { top: number; bottom: number } {
  const page = element.closest('.page-shell--mobile')
  const nav = page?.querySelector('.mobile-step-nav')?.getBoundingClientRect()
  const footer = page?.querySelector('.mobile-step-footer-dock')?.getBoundingClientRect()
  const notice = page?.querySelector('.attention-notice--mobile')?.getBoundingClientRect()
  return {
    top: nav?.height && nav.top <= 1 ? Math.max(0, nav.bottom) : 0,
    bottom: Math.min(window.innerHeight, footer?.height ? footer.top : window.innerHeight,
      notice?.height ? notice.top - 8 : window.innerHeight),
  }
}

export function firstVisibleWorkspaceAction(root: HTMLElement, preferVisibleNextAction = false): HTMLElement | undefined {
  const { top, bottom } = workspaceViewport(root)
  const actions = [...root.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [tabindex="0"]')]
    .filter(action => action.tabIndex >= 0 && !action.matches(':disabled')
      && !action.closest('.attention-notice, .el-overlay, [inert]') && getComputedStyle(action).visibility === 'visible')
    .map(action => ({ action, box: (action.closest('label.el-checkbox') ?? action).getBoundingClientRect() }))
    .filter(({ box }) => box.width > 0 && box.height > 0)
  const visible = ({ action, box }: typeof actions[number]) => !action.matches('[aria-disabled="true"]')
    && !action.closest('.mobile-step-nav') && box.top >= top && box.bottom <= bottom
  // Fixed table columns can place the next action above the current viewport in DOM order.
  const pair = preferVisibleNextAction && actions.find((entry, index) => {
    const next = actions[index + 1]
    return next && visible(entry) && visible(next)
  })
  return pair ? pair.action : actions.find(visible)?.action
}

// Reveal a retry action if the next error clips it. Respect later focus and scrolling.
export function keepActionVisible(event: Event | undefined, scrollSelector: string): () => void {
  const button = event?.currentTarget
  const scroller = button instanceof HTMLElement ? button.closest<HTMLElement>(scrollSelector) : null
  if (!(button instanceof HTMLElement) || !scroller) return () => {}

  const focus = document.activeElement
  const scrollTop = scroller.scrollTop
  const bounds = () => {
    const top = scroller.getBoundingClientRect().top + scroller.clientTop
    return { top, bottom: top + scroller.clientHeight }
  }
  const before = button.getBoundingClientRect()
  const viewport = bounds()
  if (before.bottom <= viewport.top || before.top >= viewport.bottom) return () => {}

  return () => {
    if (!button.isConnected || !scroller.isConnected || document.activeElement !== focus
      || scroller.scrollTop !== scrollTop) return

    // The error can change scrollTop through scroll anchoring when Vue patches the DOM.
    void nextTick(() => {
      if (!button.isConnected || !scroller.isConnected || document.activeElement !== focus) return
      const { top, bottom } = bounds()
      const action = button.getBoundingClientRect()
      if (action.bottom > bottom) scroller.scrollTop += Math.ceil(action.bottom - bottom)
      else if (action.top < top) scroller.scrollTop += Math.floor(action.top - top)
    })
  }
}
