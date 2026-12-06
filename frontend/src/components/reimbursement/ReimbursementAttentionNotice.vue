<script setup lang="ts">
import { WarningFilled } from '@element-plus/icons-vue'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps<{
  notice: { key: string; title: string; target: string; tone: 'error' | 'warning' } | null
  mobile: boolean
  footerHeight: number
  suspended: boolean
  switchFailed?: boolean
  serviceUnavailable?: boolean
}>()
const emit = defineEmits<{ reveal: []; clearance: [height: number]; 'restore-focus': [] }>()
const host = ref<HTMLElement | null>(null)
const noticeElement = ref<HTMLElement | null>(null)
const targetVisible = ref(false)
const activeNotice = computed(() => {
  if (props.suspended) return null
  if (props.mobile && props.switchFailed) return 'switch'
  if (props.notice && !targetVisible.value) return 'attention'
  if (props.serviceUnavailable) return 'service'
  return null
})
const serviceVisible = computed(() => activeNotice.value === 'service'
  || (!props.mobile && activeNotice.value === 'attention' && props.serviceUnavailable))
let observer: IntersectionObserver | undefined
let generation = 0

watch(() => [props.notice?.key, props.footerHeight, props.suspended] as const, async () => {
  const current = ++generation
  observer?.disconnect()
  targetVisible.value = false
  await nextTick()
  if (current !== generation || !props.notice || props.suspended) return
  const target = host.value?.closest('.reimbursement-page')?.querySelector(props.notice.target)
  if (!target || typeof IntersectionObserver === 'undefined') return
  observer = new IntersectionObserver((entries) => {
    if (current !== generation) return
    const entry = entries.find((item) => item.target === target)
    if (entry) targetVisible.value = entry.isIntersecting && entry.intersectionRatio >= 0.25
  }, { rootMargin: `0px 0px -${props.footerHeight + 16}px 0px`, threshold: [0, 0.25] })
  observer.observe(target)
}, { immediate: true, flush: 'post' })

onBeforeUnmount(() => { generation++; observer?.disconnect() })

watch([activeNotice, serviceVisible], async () => {
  const focused = document.activeElement
  if (!focused || !noticeElement.value?.contains(focused)) return
  await nextTick()
  if (focused.isConnected || props.suspended || document.activeElement !== document.body) return
  const action = noticeElement.value?.querySelector<HTMLElement>('[data-workspace-notice-action]')
  if (action) action.focus({ preventScroll: true })
  else emit('restore-focus')
})

watch([noticeElement, () => props.mobile, () => props.footerHeight], ([element], _, cleanup) => {
  const measure = () => emit('clearance', element ? Math.ceil(window.innerHeight - element.getBoundingClientRect().top) + 8 : 0)
  measure()
  if (!element || typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(measure)
  observer.observe(element)
  window.addEventListener('resize', measure)
  cleanup(() => { observer.disconnect(); window.removeEventListener('resize', measure) })
}, { flush: 'post' })
</script>

<template>
  <div
    ref="host"
    class="attention-notice-host"
  >
    <aside
      v-if="activeNotice"
      ref="noticeElement"
      class="attention-notice"
      :class="{
        'attention-notice--mobile': mobile,
        'attention-notice--desktop': !mobile,
        'attention-notice--warning': activeNotice === 'attention' && notice?.tone === 'warning',
        'attention-notice--alert': !mobile || activeNotice !== 'attention',
      }"
      :style="{ '--attention-footer-height': `${footerHeight}px` }"
      :data-testid="mobile ? 'mobile-workspace-notice' : undefined"
    >
      <slot
        v-if="activeNotice === 'switch'"
        name="switch-error"
      />
      <div
        v-if="activeNotice === 'attention' && notice"
        class="attention-notice-content"
        data-testid="reimbursement-attention"
        role="status"
      >
        <el-icon aria-hidden="true">
          <WarningFilled />
        </el-icon>
        <span>{{ notice.title }}</span>
        <el-button
          link
          type="primary"
          data-workspace-notice-action
          @click="emit('reveal')"
        >
          查看并处理
        </el-button>
      </div>
      <slot
        v-if="serviceVisible"
        name="service-error"
      />
    </aside>
  </div>
</template>

<style scoped>
.attention-notice-host { display: contents; }
.attention-notice {
  position: fixed;
  z-index: 40;
  right: 24px;
  bottom: 24px;
  width: min(480px, calc(100vw - 32px));
  padding: 12px 16px;
  border: 1px solid var(--el-color-danger-light-7);
  border-radius: 12px;
  background: var(--el-bg-color);
  box-shadow: 0 6px 24px rgba(var(--expense-ink-rgb), 0.14);
  box-sizing: border-box;
}
.attention-notice-content { display: flex; align-items: center; gap: 10px; }
.attention-notice--desktop { display: grid; gap: 8px; justify-items: end; box-shadow: none; pointer-events: none; }
.attention-notice--desktop > * { pointer-events: auto; }
.attention-notice--desktop .attention-notice-content {
  width: 100%;
  box-sizing: border-box;
  padding: 12px 16px;
  border: 1px solid var(--el-color-danger-light-7);
  border-radius: 12px;
  background: var(--el-bg-color);
  box-shadow: 0 6px 24px rgba(var(--expense-ink-rgb), 0.14);
}
.attention-notice--desktop.attention-notice--warning .attention-notice-content { border-color: var(--el-color-warning-light-7); }
.attention-notice-content > .el-icon { flex: none; color: var(--el-color-danger); font-size: 18px; }
.attention-notice-content > span { display: -webkit-box; min-width: 0; flex: 1; overflow: hidden; color: var(--el-text-color-primary); font-size: var(--expense-font-size-supporting); line-height: 1.5; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: anywhere; }
.attention-notice .el-button { flex: none; margin: 0; min-height: 32px; }
.attention-notice--warning { border-color: var(--el-color-warning-light-7); }
.attention-notice--warning .attention-notice-content > .el-icon { color: var(--expense-warning-text-color); }
.attention-notice--mobile {
  inset-inline: 0;
  margin-inline: auto;
  bottom: max(calc(120px + max(12px, env(safe-area-inset-bottom))), calc(var(--attention-footer-height) + 8px));
  width: calc(min(100%, var(--workspace-max-width, 560px)) - 2 * var(--workspace-inline-padding, 8px));
  padding: 6px 12px;
}
.attention-notice--mobile .attention-notice-content .el-button { min-height: 44px; }
.attention-notice--alert { padding: 0; border: 0; background: transparent; }
</style>
