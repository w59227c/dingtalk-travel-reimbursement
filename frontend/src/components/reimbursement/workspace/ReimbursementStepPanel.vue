<script setup lang="ts">
defineProps<{
  mobile: boolean
  index: number
  current: number
  heading: string
}>()
</script>

<template>
  <section
    v-show="!mobile || current === index"
    :id="`reimbursement-step-${index}`"
    class="mobile-step-panel"
  >
    <h2
      v-if="mobile"
      class="visually-hidden"
    >
      {{ heading }}
    </h2>
    <slot />
  </section>
</template>

<style scoped>
.mobile-step-panel { min-width: 0; }
</style>
