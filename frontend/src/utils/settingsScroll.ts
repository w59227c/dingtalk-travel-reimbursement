interface SettingsScrollPosition {
  entryKey: string
  url: string
  sectionId: string
  top: number
}

const storageKey = 'settings-scroll-position'
export const settingsScrollTargets = new WeakMap<HTMLElement, { section: HTMLElement; top?: number }>()

function settingsUrl(): string {
  return window.location.pathname + window.location.hash
}

export function saveSettingsScroll(section: HTMLElement): void {
  try {
    const state = window.history.state
    if (!state) return
    let entryKey = state.settingsScrollKey as string | undefined
    if (!entryKey) {
      entryKey = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
      window.history.replaceState({ ...state, settingsScrollKey: entryKey }, '')
    }
    const position: SettingsScrollPosition = {
      entryKey,
      url: settingsUrl(),
      sectionId: section.id,
      top: section.getBoundingClientRect().top,
    }
    sessionStorage.setItem(storageKey, JSON.stringify(position))
  } catch { /* Refresh positioning is optional when browser storage is unavailable. */ }
}

export function savedSettingsScroll(): SettingsScrollPosition | undefined {
  const entryKey = window.history.state?.settingsScrollKey
  if (typeof entryKey !== 'string') return
  try {
    const position = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') as SettingsScrollPosition | null
    if (position && position.entryKey === entryKey && position.url === settingsUrl()
      && typeof position.sectionId === 'string' && Number.isFinite(position.top)) {
      return position
    }
  } catch { /* Use the URL anchor when saved positioning is unavailable. */ }
}

export function consumeSettingsReadingAnchor(hash: string): boolean {
  const state = window.history.state
  if (!hash || state?.settingsReadingAnchor !== hash) return false
  window.history.replaceState({ ...state, settingsReadingAnchor: null }, '')
  return true
}
