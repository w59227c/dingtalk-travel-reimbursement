<script setup lang="ts">
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import { computed, onBeforeUnmount, onMounted, ref, useId } from 'vue'
import {
  approvalQueryDateDisabled, defaultApprovalQueryWindow, shanghaiToday, type ApprovalQueryRange,
} from '@/utils/approvalQueryDates'
import { dateRangePopperOptions } from '@/utils/dateRangePopper'

defineProps<{ mobile?: boolean; disabled?: boolean; label: string }>()
const emit = defineEmits<{ dayChange: [day: string] }>()
const range = defineModel<ApprovalQueryRange>({ required: true })
const today = ref(shanghaiToday())
const anchor = ref<Date | null>(null)
const displayedRange = computed<[string, string]>(() => {
  if (range.value) return range.value
  const { from, to } = defaultApprovalQueryWindow(today.value)
  return [from, to]
})
let midnightTimer: ReturnType<typeof setTimeout> | undefined
function syncDay(): void {
  clearTimeout(midnightTimer)
  const now = new Date()
  today.value = shanghaiToday(now)
  emit('dayChange', today.value)
  const startOfDay = Date.parse(`${today.value}T00:00:00+08:00`)
  midnightTimer = setTimeout(syncDay, startOfDay + 86_400_000 - now.getTime())
}
onMounted(() => {
  syncDay()
  document.addEventListener('visibilitychange', syncDay)
})
onBeforeUnmount(() => {
  clearTimeout(midnightTimer)
  document.removeEventListener('visibilitychange', syncDay)
})

function updateRange(value: ApprovalQueryRange | undefined): void {
  anchor.value = null
  syncDay()
  range.value = value ?? null
}

function trackSelection([first, last]: [Date, Date | null]): void {
  anchor.value = last ? null : first
}

function trackVisibility(visible: boolean): void {
  anchor.value = null
  if (visible) syncDay()
}

const inputId = useId()
</script>

<template>
  <div
    class="approval-query-range"
    role="group"
    :aria-label="label"
  >
    <label
      :for="`${inputId}-from`"
      class="visually-hidden"
    >开始日期</label>
    <label
      :for="`${inputId}-to`"
      class="visually-hidden"
    >结束日期</label>
    <el-config-provider :locale="zhCn">
      <el-date-picker
        :id="[`${inputId}-from`, `${inputId}-to`]"
        :model-value="displayedRange"
        type="daterange"
        format="YYYY-MM-DD"
        value-format="YYYY-MM-DD"
        range-separator="至"
        start-placeholder="开始日期"
        end-placeholder="结束日期"
        :disabled="disabled"
        :single-panel="mobile"
        :editable="false"
        :clearable="range !== null"
        :value-on-clear="null"
        :disabled-date="(date: Date) => approvalQueryDateDisabled(date, anchor, today)"
        popper-class="approval-query-picker date-range-popper"
        :popper-options="dateRangePopperOptions"
        :fallback-placements="['top']"
        @update:model-value="updateRange"
        @calendar-change="trackSelection"
        @visible-change="trackVisibility"
      />
    </el-config-provider>
  </div>
</template>

<style scoped>
.approval-query-range,
.approval-query-range :deep(.el-date-editor) { width: 100%; min-width: 0; }
@media (max-width: 360px) {
  .approval-query-range :deep(.el-date-editor) { padding-inline: 6px; }
  .approval-query-range :deep(.el-range-input) { font-size: var(--expense-font-size-meta); }
}
</style>
