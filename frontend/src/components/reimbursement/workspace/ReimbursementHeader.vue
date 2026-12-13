<script setup lang="ts">
import { ArrowLeft } from '@element-plus/icons-vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { useAuthStore } from '@/stores/auth'
import type { ReimbursementKind } from '@/types/reimbursements'

defineProps<{
  mobile: boolean
  general: boolean
  view: 'current' | 'history' | 'guest'
  submitted: boolean
  initializing: boolean
  historyDisabled: boolean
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
        <p class="eyebrow">
          <span>钉钉工作台应用</span>
          <span
            v-if="auth.session?.user.userId && !mobile"
            class="current-user-id"
            :title="`当前 userId：${auth.session.user.userId}`"
          >
            userId：{{ auth.session.user.userId }}
          </span>
        </p>
        <div class="hero-links">
          <RouterLink
            v-if="auth.isAdmin"
            :to="mobile ? '/m/settings' : '/admin/settings'"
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
          <button
            v-else-if="view === 'current'"
            type="button"
            class="hero-link"
            aria-haspopup="dialog"
            :disabled="historyDisabled"
            @click="emit('history')"
          >
            报销记录
          </button>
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
      <nav
        v-if="view === 'current'"
        class="reimbursement-kind-selector"
        aria-label="报销类型"
      >
        <div class="reimbursement-kind-buttons">
          <el-button
            :aria-pressed="!general"
            :disabled="switchDisabled"
            data-testid="switch-travel"
            @click="emit('switchKind', 'travel')"
          >
            差旅报销
          </el-button>
          <el-button
            :aria-pressed="general"
            :disabled="switchDisabled || Boolean(auth.session?.operator)"
            data-testid="switch-general"
            @click="emit('switchKind', 'general')"
          >
            普通费用报销
          </el-button>
        </div>
      </nav>
      <div class="hero-title">
        <h1 id="page-title">
          {{ general ? '普通费用报销申请' : auth.appTitle }}
        </h1>
        <slot name="status" />
      </div>
      <p
        v-if="!submitted"
        class="summary"
      >
        {{ general ? '选择报销主体与预算代码，整理费用和材料，再提交 OA。' : mobile
          ? '关联审批、核对补助、整理材料，最后统一提交 OA。'
          : '关联审批、核对补助和费用，自动生成报销单并提交 OA。' }}
      </p>
      <slot />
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
.reimbursement-kind-selector { margin: 10px 0 12px; }
.reimbursement-kind-buttons {
  display: inline-flex;
  gap: 3px;
  padding: 3px;
  border-radius: 8px;
  background: var(--el-fill-color);
}
.reimbursement-kind-buttons .el-button {
  margin: 0;
  border: 0;
  background: transparent;
  color: var(--el-text-color-regular);
}
.reimbursement-kind-buttons .el-button[aria-pressed="true"] {
  background: var(--el-color-primary-light-9);
  color: var(--expense-info-text-color);
  box-shadow: inset 0 0 0 1px var(--el-color-primary-light-5), 0 1px 3px rgba(var(--expense-ink-rgb), 0.125);
}
.reimbursement-kind-buttons .el-button:enabled:hover:not([aria-pressed="true"]) { color: var(--expense-action-hover-color); }
.reimbursement-kind-buttons .el-button:disabled:not([aria-pressed="true"]) { color: var(--el-disabled-text-color); }
.hero-meta { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.hero-links { display: flex; justify-content: flex-end; align-items: center; flex-wrap: wrap; gap: 4px 12px; }
.hero-links .el-button { margin: 0; }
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
.hero-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; margin: 4px 0 12px; }
.hero-title h1 { margin: 0; }
.eyebrow { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.current-user-id {
  color: var(--el-text-color-secondary);
  font-size: var(--expense-font-size-meta);
  font-weight: 400;
  letter-spacing: 0;
  overflow-wrap: anywhere;
}
.hero--mobile .hero-meta { gap: 8px; }
.hero--mobile .hero-links { flex: none; flex-wrap: nowrap; gap: 10px; }
.hero--mobile .hero-link { min-height: 40px; padding-block: 8px; }
.hero--mobile .hero-title { margin: 2px 0 6px; }
.hero--mobile .reimbursement-kind-selector { margin: 6px 0 12px; }
.hero--mobile .reimbursement-kind-buttons { display: flex; }
.hero--mobile .reimbursement-kind-buttons .el-button { flex: 1; min-width: 0; min-height: 44px; }
.hero--mobile h1 { font-size: 22px; }
.hero--mobile .eyebrow { font-size: var(--expense-font-size-meta); letter-spacing: .04em; }
.hero--mobile .summary { font-size: var(--expense-font-size-supporting); line-height: 1.5; }
</style>
