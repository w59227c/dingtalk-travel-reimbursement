<script setup lang="ts">
import { settingsPath } from '@/router/locations'
import { ArrowLeft } from '@element-plus/icons-vue'
import { computed, nextTick, ref, watch } from 'vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { useAuthStore } from '@/stores/auth'
import type { ReimbursementKind } from '@/types/reimbursements'

const props = defineProps<{
  mobile: boolean
  general: boolean
  view: 'current' | 'history' | 'guest'
  initializing: boolean
  historyDisabled: boolean
  historyLoading: boolean
  returnDisabled: boolean
  newDisabled: boolean
  blank: boolean
  switchDisabled: boolean
}>()
const emit = defineEmits<{
  history: []
  return: []
  start: []
  switchKind: [kind: ReimbursementKind]
}>()
const auth = useAuthStore()
const kindSelector = ref<HTMLElement>()
let restoreKindFocus = false
const pageTitle = computed(() => {
  if (props.view === 'history') return props.general ? '普通费用报销详情' : '差旅报销详情'
  return props.general ? '普通费用报销申请' : auth.appTitle
})
const kindOptions = computed(() => [
  { label: '差旅报销', value: 'travel' },
  { label: '普通费用报销', value: 'general', disabled: Boolean(auth.session?.operator) },
])

function selectKind(kind: string | number | boolean): void {
  if (kind !== 'travel' && kind !== 'general') return
  restoreKindFocus = Boolean(kindSelector.value?.contains(document.activeElement))
  // A native radio unchecks its peer before the workspace has finished saving.
  const active = kindSelector.value?.querySelector<HTMLInputElement>('label.is-selected input[type="radio"]')
  if (active) active.checked = true
  emit('switchKind', kind)
}

watch(() => props.switchDisabled, async (disabled) => {
  if (disabled) {
    restoreKindFocus ||= Boolean(kindSelector.value?.contains(document.activeElement))
    return
  }
  if (!restoreKindFocus) return
  await nextTick()
  if (props.switchDisabled) return
  restoreKindFocus = false
  const focused = document.activeElement
  if (focused !== document.body && !kindSelector.value?.contains(focused)) return
  kindSelector.value?.querySelector<HTMLInputElement>('label.is-selected input:not(:disabled)')
    ?.focus({ preventScroll: true })
})
</script>

<template>
  <section
    class="hero"
    :class="{ 'hero--mobile': mobile }"
    aria-labelledby="page-title"
    data-testid="reimbursement-workspace-start"
  >
    <div>
      <div class="hero-meta">
        <div class="hero-title">
          <h1 id="page-title">
            {{ pageTitle }}
          </h1>
          <slot name="status" />
        </div>
        <div
          v-if="auth.isAdmin || view !== 'guest'"
          class="hero-links"
        >
          <RouterLink
            v-if="auth.isAdmin"
            :to="settingsPath(mobile)"
            class="hero-link"
          >
            系统设置
          </RouterLink>
          <el-button
            v-if="view === 'history'"
            link
            type="primary"
            class="hero-link hero-return-link"
            :icon="ArrowLeft"
            :loading="initializing"
            :disabled="returnDisabled"
            @click="emit('return')"
          >
            返回当前报销
          </el-button>
          <PendingActionButton
            v-else-if="view === 'current'"
            link
            type="primary"
            class="hero-link"
            aria-haspopup="dialog"
            :busy="historyLoading"
            :disabled="historyDisabled"
            @click="emit('history')"
          >
            报销记录
          </PendingActionButton>
          <button
            v-if="view === 'current'"
            type="button"
            class="hero-link"
            :disabled="newDisabled"
            :title="blank ? '当前已是空白报销，可直接填写' : undefined"
            @click="emit('start')"
          >
            新开一笔
          </button>
        </div>
      </div>
      <div
        v-if="view === 'current'"
        class="hero-controls"
      >
        <div ref="kindSelector">
          <el-segmented
            class="reimbursement-kind-buttons"
            aria-label="报销类型"
            :block="props.mobile"
            :model-value="general ? 'general' : 'travel'"
            :options="kindOptions"
            :disabled="switchDisabled"
            @change="selectKind"
          >
            <template #default="{ item }">
              <span :data-testid="`switch-${item.value}`">{{ item.label }}</span>
            </template>
          </el-segmented>
        </div>
        <slot />
      </div>
      <p
        v-if="auth.reimbursementContextNotice"
        class="reimbursement-switch-note"
        role="alert"
      >
        <RequestErrorMessage
          :message="auth.reimbursementContextNotice"
          inline
        />
      </p>
    </div>
  </section>
</template>

<style scoped>
.hero-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 16px 20px; }
.reimbursement-kind-buttons {
  --el-segmented-padding: 3px;
  --el-segmented-bg-color: var(--el-fill-color);
  --el-segmented-item-selected-bg-color: var(--el-color-primary-light-9);
  --el-segmented-item-selected-disabled-bg-color: var(--el-color-primary-light-9);
  --el-segmented-item-selected-color: var(--expense-info-text-color);
  --el-segmented-item-hover-color: var(--expense-action-hover-color);
  --el-segmented-item-disabled-color: var(--el-disabled-text-color);
  border-radius: 8px;
  font-weight: 600;
}
.reimbursement-kind-buttons :deep(.el-segmented__item-selected) {
  box-shadow: inset 0 0 0 1px var(--el-color-primary-light-5), 0 1px 3px rgba(var(--expense-ink-rgb), 0.125);
}
.reimbursement-kind-buttons :deep(.el-segmented__item-selected.is-focus-visible::before) {
  outline-color: var(--expense-action-color);
}
.hero-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 16px; margin-bottom: 12px; }
.hero-links {
  --hero-action-gap: 12px;
  display: flex;
  justify-content: flex-end;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px var(--hero-action-gap);
  margin-inline-start: auto;
}
.hero-links .el-button { margin: 0; }
.hero-links .pending-action-button.is-link { padding-inline: 0; }
.hero-links .pending-action-button.is-link[aria-busy='true']::after {
  inset-inline-start: calc(-4px - var(--hero-action-gap) / 2);
}
.reimbursement-switch-note { color: var(--el-text-color-secondary); margin: 0; }
p.reimbursement-switch-note {
  --expense-reference-color: var(--expense-reference-on-tint);
  margin: 8px 0 0;
}
.hero-link {
  display: inline-flex;
  flex: none;
  align-items: center;
  min-height: 32px;
  padding: 4px 0;
  border: 0;
  background: transparent;
  color: var(--el-color-primary);
  font-size: var(--expense-font-size-body);
  font-weight: 600;
  line-height: 20px;
  white-space: nowrap;
  cursor: pointer;
}
.hero-link:is(:disabled, .is-disabled):not(.is-loading) { color: var(--el-disabled-text-color); cursor: not-allowed; text-decoration: none; }
.hero-link:hover:not(:disabled, .is-disabled, .is-loading) { color: var(--expense-action-hover-color); text-decoration: underline; text-underline-offset: 3px; }
.hero-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; min-width: 0; }
.hero-title h1 { margin: 0; font-size: clamp(26px, 4vw, 36px); overflow-wrap: anywhere; }
.hero--mobile .hero-meta { row-gap: 4px; margin-bottom: 8px; }
.hero--mobile .hero-controls { flex-direction: column; align-items: stretch; }
.hero--mobile .hero-links { --hero-action-gap: 10px; }
.hero--mobile .hero-link { min-height: 40px; padding-block: 8px; }
.hero--mobile .reimbursement-kind-buttons :deep(.el-segmented__item) { min-width: 0; min-height: 44px; }
.hero--mobile h1 { font-size: 22px; }
</style>
