import { reimbursementPath, settingsPath, settingsSectionHash, templateTabFromHash } from './locations'
import { createRouter, createWebHistory, START_LOCATION } from 'vue-router'

import { pinia } from '@/pinia'
import { isDelegationContextError, withApiErrorRequestId } from '@/api/errors'
import { useAuthStore } from '@/stores/auth'
import { consumeSettingsReadingAnchor, savedSettingsScroll, settingsScrollTargets } from '@/utils/settingsScroll'
import ReimburseView from '@/views/ReimburseView.vue'

const loadSettingsView = () => import('@/views/SettingsAdminView.vue')

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  scrollBehavior(to, from) {
    if (!to.meta.requiresAdmin) return
    const readingAnchor = consumeSettingsReadingAnchor(to.hash)
    if (readingAnchor && from.name === to.name) return
    const saved = from === START_LOCATION ? savedSettingsScroll() : undefined
    const hash = saved ? `#${saved.sectionId}` : settingsSectionHash(to.hash)
    if (!hash) return
    const directory = document.querySelector<HTMLElement>('.settings-section-nav')
    if (!directory || !Array.from(directory.querySelectorAll('a')).some(link => link.getAttribute('href') === hash)) return
    const target = document.getElementById(hash.slice(1))
    if (!target?.parentElement) return
    settingsScrollTargets.set(target.parentElement, { section: target, top: saved?.top })
    target.focus({ preventScroll: true })
    const top = saved?.top ?? (getComputedStyle(directory).flexDirection === 'column' ? 24 : directory.offsetHeight + 24)
    return { el: target, top }
  },
  routes: [
    {
      path: reimbursementPath(false),
      name: 'reimburse',
      component: ReimburseView,
    },
    {
      path: reimbursementPath(true),
      name: 'mobile-reimburse',
      component: ReimburseView,
      props: { mobile: true },
    },
    {
      path: settingsPath(false),
      name: 'admin-settings',
      component: loadSettingsView,
      props: (route) => ({ initialTemplateTab: templateTabFromHash(route.hash) }),
      meta: { requiresAdmin: true },
    },
    {
      path: settingsPath(true),
      name: 'mobile-admin-settings',
      component: loadSettingsView,
      props: (route) => ({ mobile: true, initialTemplateTab: templateTabFromHash(route.hash) }),
      meta: { requiresAdmin: true },
    },
    {
      path: '/m/:pathMatch(.*)*',
      name: 'mobile-not-found',
      component: () => import('@/views/NotFoundView.vue'),
      props: { mobile: true },
      meta: { notFound: true },
    },
    {
      path: '/:pathMatch(.*)*',
      name: 'not-found',
      component: () => import('@/views/NotFoundView.vue'),
      meta: { notFound: true },
    },
  ],
})

router.beforeEach(async (to, from) => {
  if (to.meta.notFound) return true
  const auth = useAuthStore(pinia)
  const existingSession = !!auth.session
  const protectWorkspace = from.name === 'reimburse' || from.name === 'mobile-reimburse'
  await auth.bootstrap()
  if (to.meta.requiresAdmin && existingSession && from.name !== to.name) {
    // Settings may have granted or revoked this user's role since bootstrap.
    // Do not authorize an admin page from the cached client-side flag alone.
    const session = auth.session
    auth.settingsEntryError = null
    try { await auth.refreshMe({ protectWorkspace }) }
    catch (error) {
      if (protectWorkspace) {
        if (session && session === auth.session && !isDelegationContextError(error)) {
          auth.settingsEntryError = {
            message: withApiErrorRequestId('暂时无法核验管理员身份，请稍后重试', error),
            retryTarget: to.fullPath,
          }
        }
        return false
      }
      return { name: to.name === 'mobile-admin-settings' ? 'mobile-reimburse' : 'reimburse' }
    }
  }
  if (to.meta.requiresAdmin && !auth.isAdmin) {
    return { name: to.name === 'mobile-admin-settings' ? 'mobile-reimburse' : 'reimburse' }
  }
  if (to.meta.requiresAdmin && from.name !== to.name) {
    // Resolve the lazy module before committing navigation. A browser may cache
    // a failed import until reload when an old tab outlives a release.
    const session = auth.session
    try { await loadSettingsView() }
    catch {
      if (session && auth.session === session) {
        auth.settingsEntryError = { message: '系统设置页面加载失败。请确认本页内容已保存，再刷新页面并重新进入设置。' }
      }
      if (protectWorkspace) return false
      return { name: to.name === 'mobile-admin-settings' ? 'mobile-reimburse' : 'reimburse' }
    }
  }
  if (from.meta.requiresAdmin && auth.session?.operator && (to.name === 'reimburse' || to.name === 'mobile-reimburse')) {
    // Recheck the delegation after settings, including an administrator's own revoked grant.
    try { await auth.refreshMe() }
    catch { /* The reimbursement page checks scope when loading the workspace and surfaces failures. */ }
  }
  return true
})

export default router
