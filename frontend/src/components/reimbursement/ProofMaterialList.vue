<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { MAX_EXPENSE_MATERIALS_PER_KIND } from '@/utils/expenseProofs'
import { formatFileSize } from '@/utils/receiptFiles'
import MaterialSelectionRow from './MaterialSelectionRow.vue'

const props = defineProps<{
  files: ReimbursementDraftFile[]
  label: string
  mobile: boolean
  previewLoading?: boolean
}>()
const emit = defineEmits<{ preview: [file: ReimbursementDraftFile] }>()
const selected = defineModel<string[]>({ required: true })
const search = ref('')
const rows = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  return props.files.map(file => {
    const payment = file.paymentDetails
    const hotel = file.hotelBillDetails
    const date = payment?.date || [hotel?.checkIn, hotel?.checkOut].filter(Boolean).join(' 至 ')
    const amount = payment?.amount ? `¥${payment.amount}`
      : [hotel?.currency, hotel?.total].filter(Boolean).join(' ')
    return { id: file.id, name: file.name, file, date, amount, size: formatFileSize(file.sizeBytes) }
  }).filter(row => [row.name, row.date, row.amount].join(' ').toLowerCase().includes(keyword))
})
</script>

<template>
  <el-input
    v-model="search"
    clearable
    placeholder="搜索文件名、日期或金额"
    :aria-label="`搜索${label}`"
    data-testid="proof-material-search"
  />
  <el-checkbox-group
    v-model="selected"
    :max="MAX_EXPENSE_MATERIALS_PER_KIND"
    class="proof-list"
    :aria-label="`可关联的${label}`"
    data-testid="proof-material-list"
  >
    <MaterialSelectionRow
      v-for="row in rows"
      :key="row.id"
      :file="row.file"
      :mobile="mobile"
      :preview-loading="previewLoading"
      class="proof-list-entry"
      @preview="emit('preview', $event)"
    >
      <span class="proof-list-name">{{ row.name }}</span>
      <span class="proof-list-meta">
        <span v-if="row.date">{{ row.date }}</span>
        <span :class="{ 'proof-list-size--after-date': row.date }">{{ row.size }}</span>
      </span>
      <span
        v-if="row.amount"
        class="proof-list-amount"
      >{{ row.amount }}</span>
    </MaterialSelectionRow>
    <p
      v-if="!rows.length"
      class="proof-list-empty"
    >
      未找到匹配的{{ label }}
    </p>
  </el-checkbox-group>
</template>

<style scoped>
.proof-list {
  container: proof-list / inline-size;
  width: 100%;
  max-height: 244px;
  margin-top: 8px;
  overflow: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
}
.proof-list-entry > :deep(.material-selection-row__checkbox) {
  padding: 8px 10px;
  padding-inline-end: 0;
}
.proof-list-entry {
  padding-inline-end: 10px;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.proof-list-entry:last-of-type { border-bottom: 0; }
.proof-list-entry:hover:not(:has(.is-checked)) { background: var(--el-fill-color-light); }
.proof-list-entry .proof-list-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0 4px;
  min-width: 0;
}
.proof-list-meta > span { white-space: nowrap; }
.proof-list-size--after-date::before { content: '·'; margin-inline-end: 4px; }
.proof-list-entry :deep(.el-checkbox__label) {
  grid-template-columns: minmax(0, 1fr) auto;
  flex: 1;
  gap: 2px 8px;
  line-height: 1.4;
}
.proof-list-name { color: var(--el-text-color-primary); overflow-wrap: anywhere; }
.proof-list-meta, .proof-list-amount { color: var(--expense-supporting-text-color); font-size: 12px; }
.proof-list-meta { grid-column: 1; }
.proof-list-amount { grid-area: 1 / 2 / 3 / 3; align-self: center; }
@container proof-list (width < 284px) {
  .proof-list-entry :deep(.el-checkbox__label) { grid-template-columns: minmax(0, 1fr); }
  .proof-list-entry .proof-list-amount { grid-area: 3 / 1; justify-self: start; white-space: normal; overflow-wrap: anywhere; }
  .proof-list-meta > span { white-space: normal; overflow-wrap: anywhere; }
}
.proof-list-empty { margin: 0; padding: 10px; text-align: center; color: var(--el-text-color-secondary); font-size: 13px; }
</style>
