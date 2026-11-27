<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { formatFileSize } from '@/utils/receiptFiles'

const props = defineProps<{ files: ReimbursementDraftFile[]; label: string; mobile: boolean }>()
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
    return { id: file.id, name: file.name, date, amount, size: formatFileSize(file.sizeBytes) }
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
    class="proof-list"
    :class="{ 'proof-list--mobile': mobile }"
    :aria-label="`可关联的${label}`"
    data-testid="proof-material-list"
  >
    <el-checkbox
      v-for="row in rows"
      :key="row.id"
      :value="row.id"
      :aria-label="row.name"
      class="proof-list-row"
    >
      <span class="proof-list-name">{{ row.name }}</span>
      <span class="proof-list-meta">{{ [row.date, row.size].filter(Boolean).join(' · ') }}</span>
      <span
        v-if="row.amount"
        class="proof-list-amount"
      >{{ row.amount }}</span>
    </el-checkbox>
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
  width: 100%;
  max-height: 244px;
  margin-top: 8px;
  overflow: auto;
  overscroll-behavior: contain;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
}
.proof-list-row.el-checkbox {
  display: flex;
  height: auto;
  min-height: 40px;
  margin: 0;
  padding: 8px 10px;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.proof-list-row:last-child { border-bottom: 0; }
.proof-list-row:hover { background: var(--el-fill-color-light); }
.proof-list-row.is-checked { background: var(--el-color-primary-light-9); }
.proof-list--mobile .proof-list-row { min-height: 44px; }
.proof-list-row :deep(.el-checkbox__label) {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  flex: 1;
  gap: 2px 8px;
  min-width: 0;
  white-space: normal;
}
.proof-list-name { color: var(--el-text-color-primary); overflow-wrap: anywhere; }
.proof-list-meta, .proof-list-amount { color: var(--el-text-color-secondary); font-size: 12px; }
.proof-list-meta { grid-column: 1; }
.proof-list-amount { grid-area: 1 / 2 / 3 / 3; align-self: center; }
.proof-list-empty { margin: 0; padding: 10px; text-align: center; color: var(--el-text-color-secondary); font-size: 13px; }
</style>
