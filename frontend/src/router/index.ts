import { createRouter, createWebHistory, START_LOCATION } from 'vue-router'

import { pinia } from '@/pinia'
import { useAuthStore } from '@/stores/auth'
import { consumeSettingsReadingAnchor, savedSettingsScroll, settingsScrollTargets } from '@/utils/settingsScroll'
import ReimburseView from '@/views/ReimburseView.vue'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  scrollBehavior(to, from) {
    if (!to.meta.requiresAdmin) return
    const readingAnchor = consumeSettingsReadingAnchor(to.hash)
    if (readingAnchor && from.name === to.name) return
    const saved = from === START_LOCATION ? savedSettingsScroll() : undefined
    const hash = saved ? `#${saved.sectionId}` : to.hash === '#general-oa-template' ? '#oa-template-catalog' : to.hash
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
      path: '/',
      name: 'reimburse',
      component: ReimburseView,
    },
    {
      path: '/m',
      name: 'mobile-reimburse',
      component: ReimburseView,
      props: { mobile: true },
    },
    {
      path: '/admin/settings',
      name: 'admin-settings',
      component: () => import('@/views/SettingsAdminView.vue'),
      props: (route) => ({ initialTemplateTab: route.hash === '#general-oa-template' ? 'general' : 'travel' }),
      meta: { requiresAdmin: true },
    },
    {
      path: '/m/settings',
      name: 'mobile-admin-settings',
      component: () => import('@/views/SettingsAdminView.vue'),
      props: (route) => ({ mobile: true, initialTemplateTab: route.hash === '#general-oa-template' ? 'general' : 'travel' }),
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
  await auth.bootstrap()
  if (to.meta.requiresAdmin && existingSession && from.name !== to.name) {
    // Settings may have granted or revoked this user's role since bootstrap.
    // Do not authorize an admin page from the cached client-side flag alone.
    try { await auth.refreshMe() }
    catch { return { name: to.name === 'mobile-admin-settings' ? 'mobile-reimburse' : 'reimburse' } }
  }
  if (to.meta.requiresAdmin && !auth.isAdmin) {
    return { name: to.name === 'mobile-admin-settings' ? 'mobile-reimburse' : 'reimburse' }
  }
  if (from.meta.requiresAdmin && auth.session?.operator && (to.name === 'reimburse' || to.name === 'mobile-reimburse')) {
    // Recheck the delegation after settings, including an administrator's own revoked grant.
    try { await auth.refreshMe() }
    catch { /* The reimbursement page checks scope when loading the workspace and surfaces failures. */ }
  }
  return true
})

export default router
