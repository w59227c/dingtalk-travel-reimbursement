<script setup lang="ts">
import { reimbursementPath, settingsHash, TEMPLATE_CATALOG_ID, type TemplateTab } from '@/router/locations'
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { shortNotice } from '@/utils/shortNotice'
import { ElMessageBox } from 'element-plus'
import { matchedRouteKey, onBeforeRouteLeave, routerKey } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { saveSettingsScroll, settingsScrollTargets } from '@/utils/settingsScroll'
import AttendanceCalendarSettingsCard from '@/components/settings/AttendanceCalendarSettingsCard.vue'
import ReimbursementStatisticsCard from '@/components/settings/ReimbursementStatisticsCard.vue'
import ApprovalDiagnosticsCard from '@/components/settings/ApprovalDiagnosticsCard.vue'
import ApprovalTemplateExclusionsCard from '@/components/settings/ApprovalTemplateExclusionsCard.vue'
import ReceiptDiagnosticsCard from '@/components/settings/ReceiptDiagnosticsCard.vue'
import OaTemplateSettingsCard from '@/components/settings/OaTemplateSettingsCard.vue'
import GeneralOaTemplateSettingsCard from '@/components/settings/GeneralOaTemplateSettingsCard.vue'
import ReceiptKeywordSettingsCard from '@/components/settings/ReceiptKeywordSettingsCard.vue'
import ReimbursementDelegationSettingsCard from '@/components/settings/ReimbursementDelegationSettingsCard.vue'
import SubmissionRecoveryCard from '@/components/settings/SubmissionRecoveryCard.vue'
import RequestDiagnosticsCard from '@/components/settings/RequestDiagnosticsCard.vue'
import ExpenseSettingsCards from '@/components/settings/ExpenseSettingsCards.vue'

const auth = useAuthStore()
const router = inject(routerKey, undefined)

const props = withDefaults(defineProps<{
  mobile?: boolean
  initialTemplateTab?: TemplateTab
}>(), {
  mobile: false,
  initialTemplateTab: 'travel',
})
const templateTab = ref(props.initialTemplateTab)
watch(() => props.initialTemplateTab, (tab) => {
  if (!window.history.state?.settingsReadingAnchor) templateTab.value = tab
})

interface SettingsEditor {
  hasUnsavedChanges: boolean
  isSaving: boolean
}

const expenseSettings = ref<SettingsEditor>()
const delegationSettings = ref<SettingsEditor>()
const travelTemplate = ref<SettingsEditor>()
const generalTemplate = ref<SettingsEditor>()
const approvalExclusions = ref<SettingsEditor>()
const receiptKeywords = ref<SettingsEditor>()
const attendanceCalendar = ref<SettingsEditor>()
const editors = [
  expenseSettings, delegationSettings, travelTemplate, generalTemplate,
  approvalExclusions, attendanceCalendar, receiptKeywords,
]
const hasUnsavedChanges = computed(() => editors.some(editor => editor.value?.hasUnsavedChanges))
const isSaving = computed(() => editors.some(editor => editor.value?.isSaving))
let confirmingLeave = false
const routeRecord = inject(matchedRouteKey, undefined)
function canLeaveSettings(): boolean {
  if (isSaving.value) shortNotice.warning('设置正在保存，请稍候再返回')
  return !isSaving.value && !confirmingLeave
}
const settingsRoute = routeRecord?.value
if (settingsRoute) onBeforeRouteLeave(canLeaveSettings)
// The global guard may still await the operator's current authorization.
const stopLeaveCheck = router?.beforeResolve(async (to, from) => {
  if (!settingsRoute || !from.matched.includes(settingsRoute) || to.matched.includes(settingsRoute)) return true
  if (!canLeaveSettings()) return false
  if (!hasUnsavedChanges.value) return true
  confirmingLeave = true
  try {
    await ElMessageBox.confirm('返回报销单会放弃此页尚未保存的设置。', '有未保存的设置', {
      type: 'warning',
      cancelButtonText: '继续编辑',
      confirmButtonText: '放弃修改并返回',
      closeOnClickModal: false,
    })
    return true
  } catch {
    return false
  } finally {
    confirmingLeave = false
  }
})
onBeforeUnmount(() => stopLeaveCheck?.())
function beforeUnload(event: BeforeUnloadEvent): void {
  if (hasUnsavedChanges.value || isSaving.value) event.preventDefault()
}
onMounted(() => window.addEventListener('beforeunload', beforeUnload))
onBeforeUnmount(() => window.removeEventListener('beforeunload', beforeUnload))

const settingsSections = [
  { id: 'app-display', label: '应用显示' },
  { id: 'admin-permissions', label: '管理员权限' },
  { id: 'reimbursement-delegation', label: '代报权限' },
  { id: TEMPLATE_CATALOG_ID, label: 'OA 模板目录' },
  { id: 'general-approval-query-policy', label: '普通费用审批范围' },
  { id: 'subsidy-rates', label: '补助标准' },
  { id: 'attendance-calendar', label: '节假日与调休' },
  { id: 'receipt-keywords', label: '票据分类关键词' },
  { id: 'reimbursement-statistics', label: '报销统计' },
  { id: 'approval-diagnostics', label: '出差审批诊断' },
  { id: 'receipt-diagnostics', label: '票据识别诊断' },
  { id: 'submission-recovery', label: '异常提交恢复' },
  { id: 'request-diagnostics', label: '日志与排查' },
]
const settingsNavigation = ref<HTMLElement>()
const settingsNavigationPanel = ref<HTMLElement>()
const settingsContent = ref<HTMLElement>()
const navigationHeight = ref(0)
const activeSection = ref(settingsSections[0]!.id)
const requestDiagnosticsMinimumHeight = ref<number>()

function reserveReadingSpace(card: HTMLElement): void {
  const content = settingsContent.value
  const anchor = content && settingsScrollTargets.get(content)
  if (!anchor || anchor.section === card) return
  const top = anchor.top ?? parseFloat(getComputedStyle(anchor.section).scrollMarginTop)
  const sectionTop = anchor.section.getBoundingClientRect().top + window.scrollY
  const maxScroll = document.documentElement.scrollHeight - window.innerHeight
  const missingSpace = Math.ceil(sectionTop - top - maxScroll)
  if (missingSpace > 0) requestDiagnosticsMinimumHeight.value = Math.ceil(card.getBoundingClientRect().height) + missingSpace
}

watch([settingsNavigation, settingsNavigationPanel, settingsContent], ([navigation, panel, content], _previous, onCleanup) => {
  if (!navigation || !panel || !content) return
  let trackReadingPosition = false
  const updateSection = () => {
    const offset = navigationHeight.value + 26
    let current = settingsSections[0]!.id
    let focusedSection: string | undefined
    const anchor = settingsScrollTargets.get(content)?.section
    const control = document.activeElement
    const controlBox = control instanceof HTMLElement && content.contains(control)
      ? control.getBoundingClientRect() : undefined
    for (const section of settingsSections) {
      const element = document.getElementById(section.id)
      if (!element) continue
      const top = element.getBoundingClientRect().top
      if (control && control !== element && controlBox && element.contains(control)
        && controlBox.bottom > offset && controlBox.top < window.innerHeight) focusedSection = section.id
      if (anchor === element && top >= 0 && top < window.innerHeight) focusedSection = section.id
      if (top <= offset) current = section.id
    }
    const atBottom = window.scrollY > 0
      && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1
    activeSection.value = focusedSection ?? (atBottom ? settingsSections.at(-1)!.id : current)
  }
  const updateLayout = () => {
    navigationHeight.value = getComputedStyle(navigation).flexDirection === 'column' ? 0 : panel.offsetHeight
    updateSection()
  }
  const releaseAnchor = () => {
    settingsScrollTargets.delete(content)
    trackReadingPosition = true
  }
  const onFocus = (event: FocusEvent) => {
    const anchor = settingsScrollTargets.get(content)
    if (anchor && event.target !== anchor.section) releaseAnchor()
    updateSection()
  }
  const rememberScroll = () => {
    const section = document.getElementById(activeSection.value)
    if (section?.parentElement === content) saveSettingsScroll(section)
  }
  const onScroll = () => {
    // Dragging the browser scrollbar may scroll without a DOM input event.
    const anchor = settingsScrollTargets.get(content)?.section
    if (anchor && anchor.getBoundingClientRect().bottom <= navigationHeight.value) releaseAnchor()
    updateSection()
    if (!trackReadingPosition || settingsScrollTargets.has(content)) return
    rememberScroll()
    const route = router?.currentRoute.value
    const hash = settingsHash(activeSection.value, templateTab.value)
    if (!confirmingLeave && route?.meta.requiresAdmin && route.hash === window.location.hash && route.hash !== hash) {
      void router?.replace({ path: route.path, query: route.query, hash, state: { settingsReadingAnchor: hash } })
        .then(failure => { if (!failure) rememberScroll() })
    }
  }
  const userInputEvents = ['pointerdown', 'touchmove', 'wheel', 'keydown'] as const
  content.addEventListener('focusin', onFocus)
  for (const event of userInputEvents) window.addEventListener(event, releaseAnchor, { passive: true })
  window.addEventListener('scroll', onScroll, { passive: true })
  window.addEventListener('resize', updateLayout)
  window.addEventListener('pagehide', rememberScroll)
  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(async () => {
    updateLayout()
    await nextTick()
    // Sections above a deep link can expand when their settings finish loading.
    const anchor = settingsScrollTargets.get(content)
    if (!anchor) return
    if (anchor.top === undefined) anchor.section.scrollIntoView({ block: 'start', behavior: 'instant' })
    else window.scrollBy({ top: anchor.section.getBoundingClientRect().top - anchor.top, behavior: 'instant' })
    updateSection()
  })
  observer?.observe(panel)
  observer?.observe(content)
  updateLayout()
  onCleanup(() => {
    requestDiagnosticsMinimumHeight.value = undefined
    settingsScrollTargets.delete(content)
    content.removeEventListener('focusin', onFocus)
    for (const event of userInputEvents) window.removeEventListener(event, releaseAnchor)
    window.removeEventListener('scroll', onScroll)
    window.removeEventListener('resize', updateLayout)
    window.removeEventListener('pagehide', rememberScroll)
    observer?.disconnect()
  })
}, { flush: 'post' })
watch(activeSection, async () => {
  await nextTick()
  const nav = settingsNavigation.value
  const link = nav?.querySelector('[aria-current="location"]')
  if (!nav || !link) return
  const bounds = nav.getBoundingClientRect()
  const item = link.getBoundingClientRect()
  if (getComputedStyle(nav).flexDirection === 'column') {
    if (item.top < bounds.top) nav.scrollTop += item.top - bounds.top - 8
    else if (item.bottom > bounds.bottom) nav.scrollTop += item.bottom - bounds.bottom + 8
  } else if (item.left < bounds.left) nav.scrollLeft += item.left - bounds.left - 8
  else if (item.right > bounds.right) nav.scrollLeft += item.right - bounds.right + 8
})
</script>

<template>
  <main
    class="page-shell narrow-page settings-page"
    :class="{ 'page-shell--mobile': props.mobile }"
    :style="{ '--settings-nav-height': navigationHeight + 'px' }"
  >
    <header class="settings-page-header">
      <h1>系统设置</h1>
    </header>

    <div
      ref="settingsNavigationPanel"
      class="settings-navigation-panel"
    >
      <RouterLink
        :to="reimbursementPath(props.mobile)"
        class="settings-back-link"
      >
        <span aria-hidden="true">←</span>
        返回报销单
      </RouterLink>
      <nav
        v-if="auth.isAdmin"
        ref="settingsNavigation"
        class="settings-section-nav"
        aria-label="设置目录"
      >
        <a
          v-for="section in settingsSections"
          :key="section.id"
          :href="'#' + section.id"
          :aria-current="activeSection === section.id ? 'location' : undefined"
          @click="activeSection = section.id"
        >{{ section.label }}</a>
      </nav>
    </div>

    <div
      v-if="auth.isAdmin"
      ref="settingsContent"
      class="settings-content"
    >
      <ExpenseSettingsCards
        ref="expenseSettings"
        :mobile="props.mobile"
      >
        <template #before-subsidy>
          <ReimbursementDelegationSettingsCard
            ref="delegationSettings"
            :mobile="props.mobile"
          />
          <el-card
            :id="TEMPLATE_CATALOG_ID"
            shadow="never"
            class="settings-config-card oa-template-catalog"
            role="region"
            aria-labelledby="oa-template-catalog-title"
            tabindex="-1"
            @focus="activeSection = TEMPLATE_CATALOG_ID"
          >
            <template #header>
              <div class="settings-card-heading">
                <h2 id="oa-template-catalog-title">
                  钉钉 OA 模板目录
                </h2>
              </div>
            </template>
            <el-tabs v-model="templateTab">
              <el-tab-pane
                label="差旅报销"
                name="travel"
              >
                <OaTemplateSettingsCard ref="travelTemplate" />
              </el-tab-pane>
              <el-tab-pane
                label="普通费用报销"
                name="general"
                lazy
              >
                <GeneralOaTemplateSettingsCard ref="generalTemplate" />
              </el-tab-pane>
            </el-tabs>
          </el-card>
          <ApprovalTemplateExclusionsCard
            ref="approvalExclusions"
            :mobile="props.mobile"
          />
        </template>
      </ExpenseSettingsCards>
      <AttendanceCalendarSettingsCard
        ref="attendanceCalendar"
        :mobile="props.mobile"
      />
      <ReceiptKeywordSettingsCard
        ref="receiptKeywords"
        :mobile="props.mobile"
      />
      <ReimbursementStatisticsCard />
      <ApprovalDiagnosticsCard :mobile="props.mobile" />
      <ReceiptDiagnosticsCard :mobile="props.mobile" />
      <SubmissionRecoveryCard :mobile="props.mobile" />
      <RequestDiagnosticsCard
        :mobile="props.mobile"
        :active="activeSection === 'request-diagnostics'"
        :style="{ minBlockSize: requestDiagnosticsMinimumHeight ? `${requestDiagnosticsMinimumHeight}px` : undefined }"
        @visible="reserveReadingSpace"
      />
    </div>
    <el-alert
      v-else
      class="settings-unavailable"
      :title="auth.session ? '当前账号没有系统设置权限' : '登录已失效，请返回报销单重新登录'"
      type="warning"
      show-icon
      :closable="false"
    />
  </main>
</template>

<style scoped>
.settings-page {
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding-block-end: 80px;
}

.settings-page-header h1 { margin: 0; font-size: clamp(24px, 3.5vw, 32px); }
.settings-back-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  align-self: flex-start;
  min-height: 36px;
  padding-inline: 8px;
  color: var(--expense-action-color);
  font-size: var(--expense-font-size-body);
  font-weight: 500;
  white-space: nowrap;
}
.settings-back-link:hover { color: var(--expense-action-hover-color); text-decoration: underline; text-underline-offset: 3px; }
.page-shell--mobile .settings-back-link { min-height: 44px; }

.settings-content { display: flex; flex-direction: column; gap: 20px; min-width: 0; }
.settings-unavailable { grid-column: 1 / -1; }

.settings-content > :deep(.el-card) {
  margin: 0;
  border-radius: 8px;
}

.settings-content > :deep([id]),
.settings-content :deep(#settings-version-conflict) {
  scroll-margin-top: calc(var(--settings-nav-height, 0px) + 24px);
}
.settings-content > :deep(.settings-config-card:focus) { outline: none; }
.settings-content :deep(.settings-card-heading) {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.settings-content :deep(.settings-card-heading h2) { margin: 0; font-size: var(--expense-font-size-emphasis); }
.settings-content :deep(.settings-card-intro) { margin: 0 0 12px; }
.settings-content :deep(.settings-card-row) { padding: 12px 0; }
.settings-content :deep(.settings-card-row:first-child) { padding-top: 0; }
.settings-content :deep(.settings-card-row:last-child) { padding-bottom: 0; }
.settings-content :deep(.settings-card-row + .settings-card-row) {
  border-top: 1px solid var(--el-border-color-lighter);
}
.settings-content :deep(.settings-card-label) {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px 10px;
  margin: 0 0 7px;
  color: var(--el-text-color-primary);
  font-size: var(--expense-font-size-body);
  font-weight: 500;
}
.settings-content :deep(.settings-card-feedback) { margin-top: 14px; }
.settings-content :deep(.settings-card-actions),
.settings-content :deep(.settings-card-buttons) {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px 12px;
}
.settings-content :deep(.settings-card-actions) { margin-top: 16px; }
.settings-content :deep(.settings-card-buttons) { max-width: 100%; }
.settings-content :deep(.settings-card-actions .field-help) { flex: 1 1 12em; margin: 0; }
.settings-content :deep(.settings-card-actions .el-button) { margin: 0; }
.page-shell--mobile :deep(.settings-card-actions .el-button),
.page-shell--mobile :deep(.settings-card-action) { min-height: 44px; }
.settings-navigation-panel {
  display: flex;
  position: sticky;
  top: 8px;
  z-index: 3;
  gap: 4px;
  padding: 6px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  background: var(--el-bg-color);
}
.settings-section-nav {
  display: flex;
  flex: 1;
  overflow-x: auto;
  scrollbar-width: thin;
  gap: 4px;
  min-width: 0;
  padding-inline-start: 4px;
  border-inline-start: 1px solid var(--el-border-color-lighter);
}
.settings-section-nav a {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 4px 8px;
  border-radius: 5px;
  color: var(--el-text-color-regular);
  font-size: var(--expense-font-size-supporting);
  text-decoration: none;
  white-space: nowrap;
}
.settings-section-nav a[aria-current="location"] {
  color: var(--expense-info-text-color);
  background: var(--el-color-primary-light-9);
}
.settings-section-nav a:hover:not([aria-current="location"]) {
  color: var(--expense-action-hover-color);
  background: var(--el-color-primary-light-9);
}
.page-shell--mobile .settings-section-nav a { min-height: 44px; }
@media (min-width: 900px) {
  .settings-page:not(.page-shell--mobile) {
    display: grid;
    grid-template-columns: 152px minmax(0, 1fr);
    max-width: 816px;
    column-gap: 24px;
  }
  .settings-page:not(.page-shell--mobile) > .settings-page-header { grid-column: 1 / -1; }
  .settings-page:not(.page-shell--mobile) .settings-navigation-panel {
    flex-direction: column;
    align-self: start;
    top: 16px;
    max-height: calc(100dvh - 32px);
  }
  .settings-page:not(.page-shell--mobile) .settings-section-nav {
    flex-direction: column;
    flex-wrap: nowrap;
    min-height: 0;
    padding: 4px 0 0;
    border-inline-start: 0;
    border-block-start: 1px solid var(--el-border-color-lighter);
    overflow-x: hidden;
    overflow-y: auto;
    scrollbar-width: thin;
  }
  .settings-page:not(.page-shell--mobile) .settings-section-nav a { flex-shrink: 0; }
}
.oa-template-catalog :deep(.oa-template-card) { border: 0; }
.oa-template-catalog :deep(.oa-template-card > .el-card__header) { padding: 0 0 12px; border: 0; }
.oa-template-catalog :deep(.oa-template-card > .el-card__body) { padding: 0; }
.oa-template-catalog :deep(.oa-template-heading h2) { font-size: var(--expense-font-size-emphasis); }
:global(.settings-period-picker) { max-width: calc(100vw - 24px); }
:global(.settings-period-picker .el-date-picker) { width: min(322px, calc(100vw - 24px)); }
:global(.settings-period-picker .el-picker-panel__content) { width: auto; margin: 10px; }
:global(.settings-dialog--mobile .el-dialog__footer .el-button) { min-height: 44px; }
:global(.settings-picker-toolbar) {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px;
}
:global(.settings-picker-toolbar .el-button) { min-width: 108px; }
:global(.settings-dialog--mobile .settings-picker-toolbar .el-button) { min-height: 44px; }
:global(.settings-picker-feedback > .el-alert + .el-alert) { margin-block-start: 8px; }
:global(.settings-picker-footer) {
  display: flex;
  flex-wrap: wrap;
  min-width: 0;
  max-width: 100%;
  align-items: center;
  justify-content: flex-end;
  gap: 8px 12px;
}
:global(.settings-picker-actions) { display: flex; gap: 12px; }
:global(.settings-picker-actions .el-button + .el-button) { margin-inline-start: 0; }
:global(.settings-picker-count) { color: var(--el-text-color-secondary); white-space: nowrap; }
</style>
