<script setup lang="ts">
import { ref, watch } from 'vue'

const props = defineProps<{ enabled: boolean; mobile: boolean }>()
const tab = ref('receipt')
watch(() => props.enabled, enabled => { if (enabled) tab.value = 'receipt' })
</script>

<template>
  <slot v-if="!enabled" />
  <el-tabs
    v-else-if="mobile"
    v-model="tab"
    aria-label="原票及费用明细"
  >
    <el-tab-pane
      label="原票"
      name="receipt"
    >
      <slot name="receipt" />
    </el-tab-pane>
    <el-tab-pane
      label="费用明细"
      name="expense"
    >
      <slot />
    </el-tab-pane>
  </el-tabs>
  <el-splitter
    v-else
    class="expense-review-splitter"
    aria-label="并排核对票据和费用明细"
  >
    <el-splitter-panel
      size="54%"
      :min="210"
    >
      <section
        class="expense-review-pane"
        aria-label="原票"
      >
        <h3>原票</h3>
        <slot name="receipt" />
      </section>
    </el-splitter-panel>
    <el-splitter-panel :min="200">
      <section
        class="expense-review-pane"
        aria-label="费用明细"
      >
        <h3>费用明细</h3>
        <slot />
      </section>
    </el-splitter-panel>
  </el-splitter>
</template>

<style scoped>
.expense-review-splitter { height: min(65dvh, 680px); }
.expense-review-pane { height: 100%; overflow: auto; padding-inline: 8px; }
.expense-review-pane h3 { margin: 0 0 10px; }
.expense-review-pane :deep(.receipt-preview-surface) { height: 44dvh; min-height: 240px; }
</style>
