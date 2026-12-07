<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import { MAX_EXPENSE_MATERIALS_PER_KIND } from '@/utils/expenseProofs'
import type { ItineraryFileOption } from '@/utils/itineraryPresentation'
import { effectiveMaterialDetails } from '@/utils/materialDetails'
import { proofAmountText } from '@/utils/receiptFiles'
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
const routeSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : undefined
let routeFontMeasure: CanvasRenderingContext2D | null | undefined

function alignRouteArrow(element: HTMLElement) {
  const origin = element.querySelector<HTMLElement>('.proof-list-route-origin')
  const end = element.querySelector<HTMLElement>('.proof-list-route-end')
  const text = origin?.firstChild
  if (!origin || !end || !(text instanceof Text) || origin.scrollWidth <= origin.clientWidth
    || Math.abs(origin.getBoundingClientRect().top - end.getBoundingClientRect().top) > 1) {
    element.style.removeProperty('--route-arrow-offset')
    return
  }
  routeFontMeasure ??= document.createElement('canvas').getContext('2d')
  if (!routeFontMeasure) return
  routeFontMeasure.font = getComputedStyle(origin).font
  const ellipsisWidth = routeFontMeasure.measureText('…').width
  const width = origin.getBoundingClientRect().width
  const segments = routeSegmenter ? Array.from(routeSegmenter.segment(text.data), part => part.segment) : Array.from(text.data)
  const offsets = [0]
  for (const segment of segments) offsets.push(offsets[offsets.length - 1]! + segment.length)
  const range = document.createRange()
  range.setStart(text, 0)
  let first = 0
  let last = segments.length
  // Native ellipsis clips at a character boundary. Use the space it leaves at the end of the flex item.
  while (first < last) {
    const middle = Math.ceil((first + last) / 2)
    range.setEnd(text, offsets[middle]!)
    if (range.getBoundingClientRect().width + ellipsisWidth <= width) first = middle
    else last = middle - 1
  }
  range.setEnd(text, offsets[first]!)
  const remainder = width - range.getBoundingClientRect().width - ellipsisWidth
  element.style.setProperty('--route-arrow-offset', `${-Math.max(0, remainder)}px`)
}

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
    const searchText = [file.name, date, amount, summary, itinerary?.searchText, waybill?.invoiceNumber,
      ...(waybill?.shipments ?? []).flatMap(shipment => [
        shipment.number, shipment.date, shipment.senderCity, shipment.recipientCity, proofAmountText(shipment.amount),
      ]),
    ].join(' ').toLowerCase()
    return { id: file.id, name: file.name, file, date, amount, summary, itinerary, searchText }
  })
})
const visibleRows = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  const filtered = rows.value.filter(row => row.searchText.includes(keyword))
  const match = selected.value.includes(revealedMatch.value)
    ? rows.value.find(row => row.id === revealedMatch.value)
    : undefined
  const ordered = match ? [match, ...filtered.filter(row => row.id !== match.id)] : filtered
  return ordered.map(row => {
    const defaultRoute = row.itinerary?.route
    const matchedRoute = keyword ? row.itinerary?.tripRoutes.find(trip => trip.searchText.includes(keyword)) : undefined
    const route = matchedRoute ?? defaultRoute
    const matchedTripSummary = route?.searchText === defaultRoute?.searchText ? row.itinerary?.matchedTripSummary : undefined
    return { ...row, route, matchedTripSummary }
  })
})

function alignVisibleRouteArrows() {
  list.value?.$el.querySelectorAll<HTMLElement>('.proof-list-route-text').forEach(alignRouteArrow)
}

watch(visibleRows, alignVisibleRouteArrows, { flush: 'post' })
watch(list, (group, _, onCleanup) => {
  if (!group || !props.itineraryOptions) return
  alignVisibleRouteArrows()
  if (typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(alignVisibleRouteArrows)
  observer.observe(group.$el)
  onCleanup(() => observer.disconnect())
}, { flush: 'post' })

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
      :class="{ 'proof-list-entry--itinerary': row.itinerary }"
      @preview="emit('preview', $event)"
    >
      <span class="proof-list-name">{{ row.name }}</span>
      <span
        v-if="row.summary || row.date || row.itinerary"
        class="proof-list-meta"
      >
        <span
          v-if="row.summary"
          class="proof-list-summary"
        >{{ row.summary }}</span>
        <span
          v-if="row.route"
          class="proof-list-route"
        >
          <span class="proof-list-route-text">
            <template v-if="row.route.origin">
              <span class="proof-list-route-origin">{{ row.route.origin }}</span>
              <span class="proof-list-route-end">
                <span> → </span>
                <span class="proof-list-route-destination">{{ row.route.destination }}</span>
              </span>
            </template>
            <template v-else>{{ row.route.text }}</template>
          </span>
        </span>
        <span
          v-if="row.matchedTripSummary"
          class="proof-list-summary"
        >{{ row.matchedTripSummary }}</span>
        <span
          v-if="row.itinerary"
          class="proof-list-file-meta"
        >{{ row.itinerary.association }}</span>
        <span v-if="row.date">{{ row.date }}</span>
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
.proof-list-entry--itinerary { align-items: start; }
.proof-list-entry--itinerary > :deep(.material-selection-row__checkbox),
.proof-list-entry--itinerary > :deep(.material-selection-row__preview) {
  align-items: flex-start;
  padding-block-start: 6px;
}
.proof-list-entry--itinerary > :deep(.material-selection-row__preview) {
  border-block-start-width: 0;
  line-height: 1.4;
}
.proof-list-entry--itinerary :deep(.el-checkbox__input) { margin-block-start: 3px; }
.proof-list-entry--itinerary .proof-list-summary { font-size: var(--expense-font-size-supporting); }
.proof-list-route {
  flex-basis: 100%;
  font-weight: 400;
}
.proof-list-route-text {
  display: flex;
  align-items: baseline;
  gap: 0 4px;
  min-width: 0;
}
.proof-list-route-end {
  display: flex;
  align-items: baseline;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  position: relative;
  inset-inline-start: var(--route-arrow-offset, 0px);
}
.proof-list-route-end > :first-child { flex: none; }
.proof-list-route-origin, .proof-list-route-destination {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@container proof-list (width < 330px) {
  .proof-list-route-text { flex-wrap: wrap; }
}
.proof-list-meta > .proof-list-file-meta { flex-basis: 100%; color: var(--el-text-color-secondary); font-weight: 400; }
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
