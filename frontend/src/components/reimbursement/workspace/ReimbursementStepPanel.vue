<script setup lang="ts">
defineProps<{
  mobile: boolean
  index: number
  current: number
  heading: string
  description?: string
}>()
</script>

<template>
  <section
    v-show="!mobile || current === index"
    :id="`reimbursement-step-${index}`"
    class="mobile-step-panel"
  >
    <header
      v-if="mobile"
      class="mobile-step-heading"
    >
      <h2>{{ heading }}</h2>
      <p v-if="description">
        {{ description }}
      </p>
    </header>
    <slot />
  </section>
</template>

<style scoped>
.mobile-step-panel { min-width: 0; }
.mobile-step-heading { padding: 2px 2px 12px; scroll-margin-block-start: 76px; }
.mobile-step-heading h2 { margin: 0; font-size: 20px; }
.mobile-step-heading p { margin: 6px 0 0; color: var(--el-text-color-secondary); font-size: var(--expense-font-size-supporting); line-height: 1.55; }
</style>
