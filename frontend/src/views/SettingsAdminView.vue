<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { useAuthStore } from '@/stores/auth'
import AttendanceCalendarSettingsCard from '@/components/settings/AttendanceCalendarSettingsCard.vue'
import ApprovalDiagnosticsCard from '@/components/settings/ApprovalDiagnosticsCard.vue'
import ApprovalTemplateExclusionsCard from '@/components/settings/ApprovalTemplateExclusionsCard.vue'
import ReceiptDiagnosticsCard from '@/components/settings/ReceiptDiagnosticsCard.vue'
import OaTemplateSettingsCard from '@/components/settings/OaTemplateSettingsCard.vue'
import GeneralOaTemplateSettingsCard from '@/components/settings/GeneralOaTemplateSettingsCard.vue'
import ReceiptKeywordSettingsCard from '@/components/settings/ReceiptKeywordSettingsCard.vue'
import ReimbursementDelegationSettingsCard from '@/components/settings/ReimbursementDelegationSettingsCard.vue'
import SubmissionRecoveryCard from '@/components/settings/SubmissionRecoveryCard.vue'
import SubsidyRateSettingsCard from '@/components/settings/SubsidyRateSettingsCard.vue'

const auth = useAuthStore()

const props = withDefaults(defineProps<{
  mobile?: boolean
  initialTemplateTab?: 'travel' | 'general'
}>(), {
  mobile: false,
  initialTemplateTab: 'travel',
})
const templateTab = ref(props.initialTemplateTab)
watch(() => props.initialTemplateTab, (tab) => { templateTab.value = tab })

const settingsSections = [
  { id: 'receipt-keywords', label: '票据分类关键词' },
  { id: 'subsidy-rates', label: '补助标准' },
  { id: 'reimbursement-delegation', label: '代报权限' },
  { id: 'general-approval-query-policy', label: '审批查询范围' },
  { id: 'attendance-calendar', label: '节假日与调休' },
  { id: 'submission-recovery', label: '异常提交恢复' },
  { id: 'approval-diagnostics', label: '审批诊断' },
  { id: 'receipt-diagnostics', label: '票据诊断' },
  { id: 'oa-template-catalog', label: 'OA 模板目录' },
]
const settingsNavigation = ref<HTMLElement>()
const navigationHeight = ref(0)
const activeSection = ref(settingsSections[0]!.id)

watch(settingsNavigation, (navigation, _previous, onCleanup) => {
  if (!navigation) return
  function updateSection(): void {
    const offset = navigationHeight.value + 26
    let current = settingsSections[0]!.id
    for (const section of settingsSections) {
      const element = document.getElementById(section.id)
      if (!element) continue
      const top = element.getBoundingClientRect().top
      if (top <= offset || (document.activeElement === element && top < window.innerHeight)) current = section.id
    }
    const atBottom = window.scrollY > 0
      && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1
    activeSection.value = atBottom ? settingsSections.at(-1)!.id : current
  }
  const updateLayout = () => {
    navigationHeight.value = getComputedStyle(navigation).flexDirection === 'column' ? 0 : navigation.offsetHeight
    updateSection()
  }
  window.addEventListener('scroll', updateSection, { passive: true })
  window.addEventListener('resize', updateLayout)
  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(updateLayout)
  observer?.observe(navigation)
  updateLayout()
  onCleanup(() => {
    window.removeEventListener('scroll', updateSection)
    window.removeEventListener('resize', updateLayout)
    observer?.disconnect()
  })
}, { flush: 'post' })
watch(activeSection, async () => {
  if (!props.mobile) return
  await nextTick()
  const nav = settingsNavigation.value
  const link = nav?.querySelector('[aria-current="location"]')
  if (!nav || !link) return
  const bounds = nav.getBoundingClientRect()
  const item = link.getBoundingClientRect()
  if (item.left < bounds.left) nav.scrollLeft += item.left - bounds.left - 8
  else if (item.right > bounds.right) nav.scrollLeft += item.right - bounds.right + 8
})
</script>

<template>
  <main
    v-if="auth.isAdmin"
    class="page-shell narrow-page settings-page"
    :class="{ 'page-shell--mobile': props.mobile }"
    :style="{ '--settings-nav-height': navigationHeight + 'px' }"
  >
    <div class="admin-page-header">
      <div>
        <nav
          class="admin-links admin-page-nav"
          aria-label="管理员功能"
        >
          <RouterLink :to="props.mobile ? '/m' : '/'">
            报销单
          </RouterLink>
          <RouterLink
            :to="props.mobile ? '/m/settings' : '/admin/settings'"
            aria-current="page"
          >
            系统设置
          </RouterLink>
        </nav>
        <h1>系统设置</h1>
      </div>
    </div>

    <nav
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

    <div class="settings-content">
      <ReceiptKeywordSettingsCard />
      <SubsidyRateSettingsCard
        id="subsidy-rates"
        :mobile="props.mobile"
      />
      <ReimbursementDelegationSettingsCard :mobile="props.mobile" />
      <ApprovalTemplateExclusionsCard :mobile="props.mobile" />
      <AttendanceCalendarSettingsCard :mobile="props.mobile" />
      <SubmissionRecoveryCard :mobile="props.mobile" />
      <ApprovalDiagnosticsCard :mobile="props.mobile" />
      <ReceiptDiagnosticsCard :mobile="props.mobile" />
      <section
        id="oa-template-catalog"
        class="oa-template-catalog"
        aria-labelledby="oa-template-catalog-title"
        tabindex="-1"
        @focus="activeSection = 'oa-template-catalog'"
      >
        <h2 id="oa-template-catalog-title">
          钉钉 OA 模板目录
        </h2>
        <el-tabs v-model="templateTab">
          <el-tab-pane
            label="差旅报销"
            name="travel"
          >
            <OaTemplateSettingsCard />
          </el-tab-pane>
          <el-tab-pane
            label="普通费用报销"
            name="general"
            lazy
          >
            <GeneralOaTemplateSettingsCard />
          </el-tab-pane>
        </el-tabs>
      </section>
    </div>
  </main>
</template>

<style scoped>
.settings-page {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.settings-page > .admin-page-header {
  margin-bottom: 4px;
}

.settings-content { display: flex; flex-direction: column; gap: 20px; min-width: 0; }

.settings-content > :deep(.el-card) {
  margin: 0;
  border-radius: 8px;
}

.settings-content > :deep([id]) { scroll-margin-top: calc(var(--settings-nav-height, 0px) + 24px); }
.settings-section-nav {
  display: flex;
  flex-wrap: wrap;
  position: sticky;
  top: 8px;
  z-index: 3;
  gap: 4px;
  padding: 6px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  background: var(--el-bg-color);
}
.settings-section-nav a {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 4px 8px;
  border-radius: 5px;
  color: var(--el-text-color-regular);
  font-size: 13px;
  text-decoration: none;
  white-space: nowrap;
}
.settings-section-nav a:is(:hover, [aria-current="location"]) {
  color: var(--el-color-primary-dark-2);
  background: var(--el-color-primary-light-9);
}
.page-shell--mobile .settings-section-nav { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: thin; }
.page-shell--mobile .settings-section-nav a { min-height: 44px; }
@media (min-width: 900px) {
  .settings-page:not(.page-shell--mobile) {
    display: grid;
    grid-template-columns: 152px minmax(0, 1fr);
    max-width: 816px;
    column-gap: 24px;
  }
  .settings-page:not(.page-shell--mobile) > .admin-page-header { grid-column: 1 / -1; }
  .settings-page:not(.page-shell--mobile) .settings-section-nav {
    flex-direction: column;
    align-self: start;
    top: 16px;
  }
}
.oa-template-catalog > h2 { margin: 0 0 8px; }
</style>
