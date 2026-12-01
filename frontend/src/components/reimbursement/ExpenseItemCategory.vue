<script setup lang="ts">
import type { ExpenseItem } from '@/types/expenses'
import type { ExpenseReviewHint } from '@/utils/expenseReview'
import ExpenseReviewHints from './ExpenseReviewHints.vue'

defineProps<{
  item: Pick<ExpenseItem, 'category' | 'subjectValue' | 'description'>
  label: string
  name: string
  options: readonly { value: string; label: string }[]
  generalMode: boolean
  readonly: boolean
  loading: boolean
  disabled: boolean
  recognition: { label: string; type: 'info' | 'warning' } | null
  hints: readonly ExpenseReviewHint[]
  cardLayout?: boolean
}>()

defineEmits<{ change: [value: unknown] }>()
</script>

<template>
  <div :class="cardLayout ? 'mobile-expense-title' : 'expense-category-cell'">
    <el-select
      v-if="!readonly"
      :model-value="generalMode ? item.subjectValue ?? '' : item.category"
      :aria-label="`${label}：${item.description || '本笔费用'}`"
      :placeholder="`选择${label}`"
      :disabled="disabled"
      :loading="loading"
      :filterable="generalMode"
      class="expense-category-select"
      @update:model-value="$emit('change', $event)"
    >
      <template #label>
        {{ name }}
      </template>
      <el-option
        v-for="option in options"
        :key="option.value"
        :label="option.label"
        :value="option.value"
      />
    </el-select>
    <strong v-else-if="cardLayout">{{ name }}</strong>
    <span v-else>{{ name }}</span>
    <el-tag
      v-if="recognition"
      class="recognition-status-tag"
      size="small"
      :type="recognition.type"
    >
      {{ recognition.label }}
    </el-tag>
    <slot name="attention" />
    <ExpenseReviewHints
      :hints="hints"
      field="category"
      :class="{ 'mobile-expense-category-review': cardLayout }"
    />
  </div>
</template>

<style scoped>
.expense-category-cell { width: 100%; }
.expense-category-select { width: 100%; min-width: 0; }
.recognition-status-tag { width: 82px; justify-content: center; }
.mobile-expense-title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.mobile-expense-title > .expense-category-select { flex: 1 1 100%; }
.mobile-expense-category-review { flex-basis: 100%; }
</style>
