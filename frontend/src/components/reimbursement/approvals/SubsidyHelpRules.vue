<script setup lang="ts">
import { subsidyHelp } from './subsidyHelp'

defineProps<{ attendance: boolean }>()
</script>

<template>
  <dl class="subsidy-help">
    <div
      v-for="[label, explanation] in subsidyHelp[attendance ? 'attendance' : 'halfDays']"
      :key="label"
    >
      <dt>{{ label }}</dt>
      <dd>{{ explanation }}</dd>
    </div>
  </dl>
</template>

<style scoped>
.subsidy-help { display: grid; gap: 6px; margin: 4px 0 0; }
.subsidy-help > div { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 8px; }
.subsidy-help dt { min-width: 4em; color: var(--el-text-color-regular); font-weight: 600; }
.subsidy-help dd { margin: 0; overflow-wrap: anywhere; }
</style>
