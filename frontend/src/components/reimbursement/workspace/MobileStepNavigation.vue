<script setup lang="ts">
defineProps<{ steps: string[]; current: number }>()
const emit = defineEmits<{ select: [index: number] }>()
</script>

<template>
  <nav
    class="mobile-step-nav"
    aria-label="报销填写步骤"
  >
    <button
      v-for="(step, index) in steps"
      :key="step"
      type="button"
      :class="{ 'is-active': current === index, 'is-done': current > index }"
      :aria-current="current === index ? 'step' : undefined"
      :aria-controls="`reimbursement-step-${index}`"
      @click="emit('select', index)"
    >
      <span>{{ index + 1 }}</span>
      <small>{{ step }}</small>
    </button>
  </nav>
</template>

<style scoped>
.mobile-step-nav {
  position: sticky;
  top: 0;
  z-index: 9;
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 4px;
  margin: 0 -4px;
  padding: 8px 4px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  background: rgba(var(--expense-page-rgb), 0.94);
  backdrop-filter: blur(12px);
}
.mobile-step-nav button {
  min-width: 0;
  min-height: 52px;
  padding: 6px 2px;
  border: 0;
  border-radius: 10px;
  color: var(--el-text-color-secondary);
  background: transparent;
}
.mobile-step-nav button span {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  margin: 0 auto 3px;
  border: 1px solid var(--el-border-color);
  border-radius: 50%;
  background: var(--el-bg-color);
  font-size: var(--expense-font-size-meta);
  font-weight: 700;
}
.mobile-step-nav button small { display: block; overflow: hidden; font-size: var(--expense-font-size-meta); text-overflow: ellipsis; white-space: nowrap; }
.mobile-step-nav button.is-active { color: var(--expense-info-text-color); background: var(--el-color-primary-light-9); }
.mobile-step-nav button.is-active span { border-color: var(--expense-action-color); color: var(--expense-info-text-color); }
.mobile-step-nav button.is-done { color: var(--el-color-success); }
.mobile-step-nav button.is-done span { border-color: var(--el-color-success); color: var(--el-color-white); background: var(--el-color-success); }
</style>
