<script setup lang="ts">
import { computed, ref, watch } from 'vue'

const props = defineProps<{ enabled: boolean; mobile: boolean }>()
const minimumSplitWidth = 700
const layout = ref<HTMLElement>()
const narrow = ref(true)
const tab = ref('expense')
const showTabs = computed(() => props.mobile || narrow.value)
const receiptTab = { name: 'receipt', label: '原票' }
const expenseTab = { name: 'expense', label: '费用明细' }
const tabs = [expenseTab, receiptTab]

watch(() => props.enabled, enabled => { if (enabled) tab.value = 'expense' })
watch(layout, (element, _, onCleanup) => {
  if (props.mobile || !element) return
  const update = (width: number) => { narrow.value = width < minimumSplitWidth }
  update(element.clientWidth)
  if (typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(entries => update(entries[0].contentRect.width))
  observer.observe(element)
  onCleanup(() => observer.disconnect())
}, { flush: 'post' })
</script>

<template>
  <slot v-if="!enabled" />
  <div
    v-else
    ref="layout"
    class="expense-review-layout"
  >
    <el-tabs
      v-if="showTabs"
      v-model="tab"
      aria-label="原票及费用明细"
    >
      <el-tab-pane
        v-for="pane in tabs"
        :key="pane.name"
        :label="pane.label"
        :name="pane.name"
      >
        <slot
          v-if="pane.name === 'receipt'"
          name="receipt"
        />
        <slot v-else />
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
  </div>
</template>

<style scoped>
.expense-review-layout { min-width: 0; }
/* Make room inside the tabs for the radio buttons' outlines and focus rings. */
.expense-review-layout :deep(.el-tabs__content .welfare-type-options) {
  padding-inline: 3px;
}
.expense-review-splitter { height: min(65dvh, 680px); }
.expense-review-pane { height: 100%; overflow: auto; padding-inline: 8px; }
.expense-review-pane h3 { margin: 0 0 10px; }
.expense-review-pane :deep(.receipt-preview-surface) { height: 44dvh; min-height: 240px; }
</style>
