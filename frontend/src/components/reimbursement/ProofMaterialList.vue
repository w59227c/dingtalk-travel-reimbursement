<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { MAX_EXPENSE_MATERIALS_PER_KIND } from '@/utils/expenseProofs'
import type { ItineraryFileOption } from '@/utils/itineraryPresentation'
import { effectiveMaterialDetails } from '@/utils/materialDetails'
import { formatFileSize, proofAmountText } from '@/utils/receiptFiles'
import MaterialSelectionRow from './MaterialSelectionRow.vue'

const props = defineProps<{
  files: ReimbursementDraftFile[]
  label: string
  mobile: boolean
  disabled?: boolean
  clearSelection?: boolean
  previewLoading?: boolean
  keepSearchHeight?: boolean
  itineraryOptions?: readonly ItineraryFileOption[]
}>()
const emit = defineEmits<{ preview: [file: ReimbursementDraftFile] }>()
const selected = defineModel<string[]>({ required: true })
const search = defineModel<string>('search', { default: '' })
const revealedMatch = defineModel<string>('revealedMatch', { default: '' })
const list = ref<{ $el: HTMLElement }>()
const unfilteredHeight = ref(0)
watch(search, (query, previous) => {
  revealedMatch.value = ''
  if (!props.keepSearchHeight) return
  if (!query.trim()) unfilteredHeight.value = 0
  else if (!previous.trim()) unfilteredHeight.value = list.value?.$el.offsetHeight ?? 0
}, { flush: 'sync' })
const rows = computed(() => {
  const itineraryOptions = new Map(props.itineraryOptions?.map(option => [option.file.id, option]))
  return props.files.map(file => {
    const details = effectiveMaterialDetails(file)
    const itinerary = itineraryOptions.get(file.id)
    const payment = details?.kind === 'payment_proof' ? details : undefined
    const hotel = details?.kind === 'hotel_bill' ? details : undefined
    const waybill = details?.kind === 'waybill' ? details : undefined
    const date = payment?.date || waybill?.invoiceDate || [hotel?.checkIn, hotel?.checkOut].filter(Boolean).join(' 至 ')
    const total = payment?.amount ?? hotel?.total ?? waybill?.total
    const amount = proofAmountText(total)
    const summary = itinerary?.summary || payment?.description || [
      waybill?.invoiceNumber && `发票号 ${waybill.invoiceNumber}`,
      waybill?.shipments?.length && `${waybill.shipments.length} 条运单`,
    ].filter(Boolean).join(' · ')
    const route = itinerary?.route || ''
    const searchText = [file.name, date, amount, summary, route, itinerary?.searchText, waybill?.invoiceNumber,
      ...(waybill?.shipments ?? []).flatMap(shipment => [
        shipment.number, shipment.date, shipment.senderCity, shipment.recipientCity, proofAmountText(shipment.amount),
      ]),
    ].join(' ').toLowerCase()
    return { id: file.id, name: file.name, file, date, amount, summary, route, matchedTripSummary: itinerary?.matchedTripSummary,
      association: itinerary?.association, searchText, size: formatFileSize(file.sizeBytes) }
  })
})
const visibleRows = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  const filtered = rows.value.filter(row => row.searchText.includes(keyword))
  const match = selected.value.includes(revealedMatch.value)
    ? rows.value.find(row => row.id === revealedMatch.value)
    : undefined
  return match ? [match, ...filtered.filter(row => row.id !== match.id)] : filtered
})

async function revealMatch(id: string): Promise<void> {
  revealedMatch.value = id
  await nextTick()
  const element = list.value?.$el
  if (element && revealedMatch.value === id) element.scrollTop = 0
}

defineExpose({ revealMatch })
</script>

<template>
  <div class="proof-search">
    <el-input
      v-model="search"
      clearable
      :placeholder="itineraryOptions ? '搜索文件名、日期、金额或路线' : '搜索文件名、日期或金额'"
      :aria-label="`搜索${label}`"
      :disabled="disabled"
      data-testid="proof-material-search"
      @keydown.enter.prevent
    />
    <el-button
      v-if="clearSelection"
      type="primary"
      link
      :aria-label="`清空所选${label}`"
      :disabled="disabled || !selected.length"
      @click="selected = []"
    >
      清空
    </el-button>
  </div>
  <el-checkbox-group
    ref="list"
    v-model="selected"
    :max="MAX_EXPENSE_MATERIALS_PER_KIND"
    :disabled="disabled"
    class="proof-list"
    :style="unfilteredHeight ? { minHeight: `min(${unfilteredHeight}px, var(--proof-list-max-height, 244px))` } : undefined"
    :aria-label="`可关联的${label}`"
    data-testid="proof-material-list"
  >
    <MaterialSelectionRow
      v-for="row in visibleRows"
      :key="row.id"
      :file="row.file"
      :mobile="mobile"
      :preview-loading="previewLoading"
      class="proof-list-entry"
      @preview="emit('preview', $event)"
    >
      <span class="proof-list-name">{{ row.name }}</span>
      <span class="proof-list-meta">
        <span
          v-if="row.summary"
          class="proof-list-summary"
        >{{ row.summary }}</span>
        <span
          v-if="row.route"
          class="proof-list-summary"
        >{{ row.route }}</span>
        <span
          v-if="row.matchedTripSummary"
          class="proof-list-summary"
        >{{ row.matchedTripSummary }}</span>
        <span
          v-if="row.association"
          class="proof-list-summary"
        >{{ row.association }}</span>
        <span v-if="row.date">{{ row.date }}</span>
        <span :class="{ 'proof-list-size--after-date': row.date }">{{ row.size }}</span>
      </span>
      <span
        v-if="row.amount"
        class="proof-list-amount"
      >{{ row.amount }}</span>
    </MaterialSelectionRow>
    <p
      v-if="!visibleRows.length"
      class="proof-list-empty"
    >
      未找到匹配的{{ label }}
    </p>
  </el-checkbox-group>
</template>

<style scoped>
.proof-search { display: flex; align-items: center; gap: 8px; width: 100%; }
.proof-search :deep(.el-input) { min-width: 0; }
.proof-list {
  container: proof-list / inline-size;
  width: 100%;
  max-height: var(--proof-list-max-height, 244px);
  margin-top: 8px;
  overflow: auto;
  overscroll-behavior: contain var(--proof-list-overscroll-y, contain);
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
.proof-list-meta > span { min-width: 0; overflow-wrap: anywhere; }
.proof-list-meta > .proof-list-summary { flex-basis: 100%; white-space: normal; overflow-wrap: anywhere; }
.proof-list-size--after-date::before { content: '·'; margin-inline-end: 4px; }
.proof-list-entry :deep(.el-checkbox__label) {
  grid-template-columns: minmax(0, 1fr) auto;
  flex: 1;
  gap: 2px 8px;
  line-height: 1.4;
}
.proof-list-name { color: var(--el-text-color-primary); overflow-wrap: anywhere; }
.proof-list-meta, .proof-list-amount { color: var(--expense-supporting-text-color); font-size: var(--expense-font-size-meta); }
.proof-list-meta { grid-column: 1; }
.proof-list-amount { grid-area: 1 / 2 / 3 / 3; align-self: center; }
@container proof-list (width < 284px) {
  .proof-list-entry :deep(.el-checkbox__label) { grid-template-columns: minmax(0, 1fr); }
  .proof-list-entry .proof-list-amount { grid-area: 3 / 1; justify-self: start; white-space: normal; overflow-wrap: anywhere; }
}
.proof-list-empty { margin: 0; padding: 10px; text-align: center; color: var(--expense-supporting-text-color); font-size: var(--expense-font-size-supporting); }
</style>
