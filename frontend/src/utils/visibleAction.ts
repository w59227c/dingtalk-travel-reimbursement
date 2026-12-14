import { nextTick } from 'vue'

const actionSelector = 'button, a[href], input, select, textarea, [tabindex="0"]'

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
  const actions = [...root.querySelectorAll<HTMLElement>(actionSelector)]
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

export function firstVisibleDialogAction(body: HTMLElement): HTMLElement | undefined {
  return [...body.querySelectorAll<HTMLElement>(actionSelector)].find(action => {
    if (action.tabIndex < 0 || action.matches(':disabled, [aria-disabled="true"]') || action.closest('[inert]')) return false
    const control = action.closest('label.el-checkbox, label.el-radio, label.el-radio-button') ?? action
    const box = control.getBoundingClientRect()
    if (!box.width || !box.height) return false
    // Hit-testing accounts for the dialog's nested scroll panes and fixed controls.
    return control.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
  })
}

function isVerticalScroller(element: HTMLElement): boolean {
  return element.scrollHeight > element.clientHeight && /^(auto|scroll)$/u.test(getComputedStyle(element).overflowY)
}

export function captureVerticalScroll(root: HTMLElement): () => boolean {
  const positions = [root, ...root.querySelectorAll<HTMLElement>('*')]
    .filter(isVerticalScroller)
    .map(element => ({ element, top: element.scrollTop }))
  return () => positions.some(({ element, top }) => {
    // Removing a status row can expand the pane and naturally reduce its maximum scroll.
    const max = Math.max(0, element.scrollHeight - element.clientHeight)
    return element.isConnected && Math.abs(element.scrollTop - Math.min(top, max)) > 1
  })
}

function scrollBounds(scroller: HTMLElement): { top: number; bottom: number } {
  const top = scroller.getBoundingClientRect().top + scroller.clientTop
  return { top, bottom: top + scroller.clientHeight }
}

function revealInScrollContainer(target: HTMLElement, scroller: HTMLElement): void {
  const { top, bottom } = scrollBounds(scroller)
  const box = target.getBoundingClientRect()
  if (box.top < top) scroller.scrollTop += Math.floor(box.top - top)
  else if (box.bottom > bottom) scroller.scrollTop += Math.ceil(box.bottom - bottom)
}

export async function restoreFocusAfterRowRemoval(options: {
  trigger: EventTarget | null
  list: HTMLElement | null
  rowHeading: string
  rowLabel?: string
  removedIndex: number
  fallback: string | readonly string[]
  scroll?: 'nearest' | false
}): Promise<void> {
  const { trigger, list, rowHeading, rowLabel, removedIndex, fallback } = options
  if (!list || trigger !== document.activeElement) return
  await nextTick()
  if (!list.isConnected || (document.activeElement !== document.body && document.activeElement !== trigger)) return
  const headings = list.querySelectorAll<HTMLElement>(rowHeading)
  const target = headings[Math.min(removedIndex, headings.length - 1)]
    ?? [fallback].flat().map(selector => list.querySelector<HTMLElement>(selector)).find(Boolean)
    ?? (list.matches('[tabindex="-1"]') ? list : undefined)
  if (!target) return
  target.focus({ preventScroll: true })
  if (options.scroll === false) return
  const label = (rowLabel ? target.querySelector<HTMLElement>(rowLabel) : null) ?? target
  for (let container = label.parentElement; container && container !== document.body; container = container.parentElement) {
    if (isVerticalScroller(container)) revealInScrollContainer(label, container)
  }
  const { top, bottom } = workspaceViewport(target)
  const box = label.getBoundingClientRect()
  const dialogBody = label.closest('.el-dialog__body')?.getBoundingClientRect()
  if (box.top < Math.max(top, dialogBody?.top ?? top) || box.bottom > Math.min(bottom, dialogBody?.bottom ?? bottom)) {
    label.scrollIntoView?.({ block: options.scroll ?? 'center', inline: 'nearest' })
  }
}

// Reveal a retry action if the next error clips it. Respect later focus and scrolling.
export function keepActionVisible(event: Event | undefined, scrollSelector: string): () => void {
  const button = event?.currentTarget
  const scroller = button instanceof HTMLElement ? button.closest<HTMLElement>(scrollSelector) : null
  if (!(button instanceof HTMLElement) || !scroller) return () => {}

  const focus = document.activeElement
  const scrollTop = scroller.scrollTop
  const before = button.getBoundingClientRect()
  const viewport = scrollBounds(scroller)
  if (before.bottom <= viewport.top || before.top >= viewport.bottom) return () => {}

  return () => {
    if (!button.isConnected || !scroller.isConnected || document.activeElement !== focus
      || scroller.scrollTop !== scrollTop) return

    // The error can change scrollTop through scroll anchoring when Vue patches the DOM.
    void nextTick(() => {
      if (!button.isConnected || !scroller.isConnected || document.activeElement !== focus) return
      revealInScrollContainer(button, scroller)
    })
  }
}
