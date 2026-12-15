export function reimbursementPath(mobile: boolean): string {
  return mobile ? '/m' : '/'
}

export function settingsPath(mobile: boolean): string {
  return mobile ? '/m/settings' : '/admin/settings'
}

export const TEMPLATE_CATALOG_ID = 'oa-template-catalog'
export const GENERAL_TEMPLATE_ID = 'general-oa-template'
export type TemplateTab = 'travel' | 'general'

export function templateTabFromHash(hash: string): TemplateTab {
  return hash === '#' + GENERAL_TEMPLATE_ID ? 'general' : 'travel'
}

// Both template tabs scroll to the same catalog header.
export function settingsSectionHash(hash: string): string {
  return templateTabFromHash(hash) === 'general' ? '#' + TEMPLATE_CATALOG_ID : hash
}

export function settingsHash(section: string, tab: TemplateTab): string {
  return '#' + (section === TEMPLATE_CATALOG_ID && tab === 'general' ? GENERAL_TEMPLATE_ID : section)
}
