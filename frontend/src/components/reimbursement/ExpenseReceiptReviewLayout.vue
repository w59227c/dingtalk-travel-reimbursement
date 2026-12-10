<script setup lang="ts">
import { computed, ref, watch } from 'vue'

const props = withDefaults(defineProps<{
  enabled: boolean
  mobile: boolean
  receiptLabel?: string
  formLabel?: string
}>(), { receiptLabel: '原票', formLabel: '费用明细' })
const minimumSplitWidth = 700
const layout = ref<HTMLElement>()
const narrow = ref(true)
const tab = ref('expense')
defineExpose({ showForm: () => { tab.value = 'expense' } })
const showTabs = computed(() => props.mobile || narrow.value)
const tabs = computed(() => [
  { name: 'expense', label: props.formLabel },
  { name: 'receipt', label: props.receiptLabel },
])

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
      :aria-label="`${receiptLabel}及${formLabel}`"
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
      :aria-label="`并排核对${receiptLabel === '原票' ? '票据' : receiptLabel}和${formLabel}`"
    >
      <el-splitter-panel
        size="54%"
        :min="210"
      >
        <section
          class="expense-review-pane"
          :aria-label="receiptLabel"
        >
          <slot name="receipt" />
        </section>
      </el-splitter-panel>
      <el-splitter-panel :min="200">
        <section
          class="expense-review-pane"
          :aria-label="formLabel"
        >
          <h3>{{ formLabel }}</h3>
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
.expense-review-splitter { height: var(--expense-review-splitter-height, min(65dvh, 680px)); }
.expense-review-pane { height: 100%; overflow: auto; padding-inline: 8px; }
.expense-review-pane h3 { margin: 0 0 10px; }
.expense-review-pane :deep(.receipt-preview) {
  --document-preview-surface-height: 44dvh;
  --document-preview-surface-min-height: 240px;
}
</style>
