<script setup lang="ts" generic="Row extends { processInstanceId: string; title: string; businessId: string; linkedOnly: boolean; linkedOnlyLabel?: string }">
import { computed, ref, watch } from 'vue'
import { ArrowDown, ArrowUp } from '@element-plus/icons-vue'
import ApprovalQueryRangePicker from '@/components/ApprovalQueryRangePicker.vue'
import {
  APPROVAL_QUERY_HINT, TRAVEL_APPROVAL_PREVIOUS_QUERY_HINT,
  type ApprovalQueryRange,
} from '@/utils/approvalQueryDates'

const props = defineProps<{
  kind: 'travel' | 'general'
  title: string
  mobile?: boolean
  readonly?: boolean
  busy?: boolean
  loading: boolean
  queryNeedsAdjustment: boolean
  emptyDescription: string
  rows: Row[]
  selectedIds: ReadonlySet<string>
  resultScope?: string
  maxSelections?: number
  unavailableReason?: (row: Row) => string
  selectionHelp?: string
  previousResults?: boolean
  linkedOnlyEmptyDescription?: string
}>()
const dateRange = defineModel<ApprovalQueryRange>('dateRange', { required: true })
const keyword = defineModel<string>('keyword', { required: true })
const expanded = defineModel<boolean>('expanded', { default: true })
const emit = defineEmits<{ search: []; toggle: [row: Row, checked: boolean]; dayChange: [day: string] }>()
const pageSize = 10
const page = ref(1)
const general = computed(() => props.kind === 'general')
const queryHint = computed(() => props.previousResults && !props.mobile
  ? TRAVEL_APPROVAL_PREVIOUS_QUERY_HINT : APPROVAL_QUERY_HINT)
const orderedRows = computed<Row[]>((previous) => {
  if (!general.value || page.value === 1 || !previous) return props.rows
  // Keep pages stable while browsing; append discoveries and refresh existing rows.
  // Returning home or changing filters restores the current chronological order.
  const current = new Map(props.rows.map(row => [row.processInstanceId, row]))
  const previousIds = new Set(previous.map(row => row.processInstanceId))
  return [...previous.flatMap(row => current.get(row.processInstanceId) ?? []),
    ...props.rows.filter(row => !previousIds.has(row.processInstanceId))]
})
const pageCount = computed(() => Math.max(1, Math.ceil(orderedRows.value.length / pageSize)))
const visibleRows = computed(() => orderedRows.value.slice((page.value - 1) * pageSize, page.value * pageSize))
const filtersOpen = ref(false)
const hasFilters = computed(() => Boolean(dateRange.value || keyword.value.trim()))
const headingId = computed(() => `${props.kind}-approval-heading`)
const filtersId = computed(() => general.value ? 'general-approval-filters' : 'approval-query-filters')
const contentId = computed(() => `${props.kind}-approval-content`)
const maxReached = computed(() => props.maxSelections !== undefined && props.selectedIds.size >= props.maxSelections)
watch(() => props.queryNeedsAdjustment, (value) => { if (value) filtersOpen.value = true }, { immediate: true })
watch(() => props.resultScope, () => { page.value = 1 })
watch(pageCount, (count) => { page.value = Math.min(page.value, count) })

let longPressAt = Infinity
function startPress(event: PointerEvent) {
  longPressAt = event.pointerType === 'touch' ? event.timeStamp + 500 : Infinity
}

function clickApprovalRow(event: MouseEvent) {
  // A touch long press can still produce a click even if no text was selected.
  if (event.timeStamp >= longPressAt) return
  const row = event.currentTarget as HTMLElement
  const selection = window.getSelection()
  if (selection?.toString() && row.contains(selection.anchorNode)) return
  // Keep the checkbox as the only control and use its existing disabled and change handling.
  row.querySelector('input')?.click()
}
</script>

<template>
  <section
    class="travel-approval-section"
    :class="{ 'travel-approval-section--mobile': mobile }"
    :data-testid="`${kind}-approval-section`"
    :aria-labelledby="headingId"
    :aria-busy="busy || loading"
    :tabindex="general ? -1 : undefined"
  >
    <div
      class="travel-approval-heading"
      :class="{ 'travel-approval-heading--mobile': mobile, 'travel-approval-heading--collapsed': !expanded }"
    >
      <div class="travel-approval-heading-row">
        <h2
          :id="headingId"
          tabindex="-1"
        >
          {{ title }}
        </h2>
        <div class="travel-approval-heading-actions">
          <el-tag
            v-if="expanded || selectedIds.size"
            class="travel-approval-count"
            :type="selectedIds.size ? 'primary' : 'info'"
            effect="light"
            :disable-transitions="!general"
          >
            已选 {{ selectedIds.size }} 张
          </el-tag>
          <el-button
            v-if="general"
            link
            type="primary"
            class="approval-disclosure"
            :icon="expanded ? ArrowUp : ArrowDown"
            :aria-label="expanded ? '收起关联审批单' : '展开关联审批单'"
            :aria-expanded="expanded"
            :aria-controls="contentId"
            @click="expanded = !expanded"
          />
        </div>
      </div>
      <slot name="intro" />
    </div>

    <div
      v-show="expanded"
      :id="contentId"
    >
      <div
        v-if="mobile && !readonly"
        class="approval-filter-heading"
      >
        <div
          v-if="$slots['category-filter']"
          class="approval-filter-category"
        >
          <slot name="category-filter" />
        </div>
        <span v-else>{{ previousResults ? '上次查询结果' : hasFilters ? '筛选结果' : '近期审批' }}</span>
        <el-button
          link
          type="primary"
          aria-label="筛选审批"
          :aria-expanded="filtersOpen"
          :aria-controls="filtersId"
          @click="filtersOpen = !filtersOpen"
        >
          {{ filtersOpen ? '收起筛选' : hasFilters ? '筛选审批 · 已设置' : '筛选审批' }}
        </el-button>
      </div>
      <fieldset
        v-show="!mobile || filtersOpen"
        :id="filtersId"
        class="plain-fieldset"
        :disabled="readonly"
      >
        <div
          class="travel-query-grid"
          :class="{
            'travel-query-grid--mobile': mobile,
            'travel-query-grid--category': !mobile && !readonly && Boolean($slots['category-filter']),
          }"
        >
          <div
            v-if="!mobile && !readonly && $slots['category-filter']"
            class="approval-query-category"
          >
            <slot name="category-filter" />
          </div>
          <ApprovalQueryRangePicker
            v-model="dateRange"
            :mobile="mobile"
            :disabled="readonly"
            :label="general ? '审批查询日期范围' : '出差审批查询日期范围'"
            @day-change="emit('dayChange', $event)"
          />
          <el-input
            v-model="keyword"
            clearable
            maxlength="100"
            :disabled="readonly"
            :placeholder="general ? '标题、审批编号或说明' : '标题或审批编号'"
            :aria-label="general ? '搜索本人审批' : '搜索出差审批'"
          />
          <el-button
            class="travel-query-button"
            :loading="loading"
            :disabled="readonly"
            @click="emit('search')"
          >
            查询审批
          </el-button>
        </div>
        <p class="travel-query-help">
          {{ queryHint }}
        </p>
      </fieldset>

      <div class="approval-query-feedback">
        <slot name="notifications" />
      </div>

      <el-skeleton
        v-if="loading && rows.length === 0"
        :rows="3"
        animated
        class="travel-result-loading"
      />
      <div :aria-live="general ? 'polite' : undefined">
        <el-empty
          v-if="!loading && !rows.length && emptyDescription"
          class="approval-query-empty"
          :description="emptyDescription"
          :image-size="48"
          :tabindex="general ? -1 : undefined"
        >
          <slot name="empty-actions" />
        </el-empty>
        <p
          v-else-if="linkedOnlyEmptyDescription"
          class="field-help"
        >
          {{ linkedOnlyEmptyDescription }}
        </p>
      </div>
      <div
        v-if="rows.length > 0"
        class="travel-approval-list"
        :tabindex="general ? -1 : undefined"
        :aria-label="general ? '可关联的本人审批' : '可关联的出差审批'"
        aria-live="polite"
      >
        <article
          v-for="row in visibleRows"
          :key="row.processInstanceId"
          class="travel-approval-row"
          :class="{ 'is-selected': selectedIds.has(row.processInstanceId), 'is-filtered-selection': general && row.linkedOnly }"
          @pointerdown="startPress"
          @click="clickApprovalRow"
        >
          <el-checkbox
            :model-value="selectedIds.has(row.processInstanceId)"
            :disabled="readonly || busy || Boolean(unavailableReason?.(row)) || (maxReached && !selectedIds.has(row.processInstanceId))"
            :aria-label="`选择${general ? '' : '出差'}审批 ${row.title}`"
            @click.stop
            @change="(checked: boolean) => emit('toggle', row, checked)"
          />
          <span class="travel-approval-main">
            <span class="travel-approval-title">
              <strong>{{ row.title }}</strong>
              <el-tag
                v-if="row.linkedOnly"
                size="small"
                type="info"
              >
                {{ row.linkedOnlyLabel || '已关联' }}
              </el-tag>
              <slot
                name="status"
                :row="row"
              />
            </span>
            <slot
              name="details"
              :row="row"
            />
            <slot
              name="accounting"
              :row="row"
            />
            <small
              v-if="row.businessId"
              class="approval-business-id reference-number"
            >审批编号：{{ row.businessId }}</small>
            <small
              v-if="unavailableReason?.(row)"
              class="approval-unavailable-reason"
              role="status"
            >不可选择：{{ unavailableReason?.(row) }}</small>
          </span>
        </article>
      </div>

      <el-pagination
        v-if="pageCount > 1"
        v-model:current-page="page"
        :page-count="pageCount"
        :pager-count="5"
        :disabled="busy || (loading && !general)"
        layout="prev, pager, next"
        size="small"
        class="approval-pagination"
        aria-label="审批结果分页"
      />

      <p
        v-if="maxReached || selectionHelp"
        class="field-help"
      >
        {{ maxReached ? `已选满 ${maxSelections} 张。取消已选审批后可继续选择。` : selectionHelp }}
      </p>
    </div>
  </section>
</template>

<style scoped src="./approvalSelector.css"></style>
