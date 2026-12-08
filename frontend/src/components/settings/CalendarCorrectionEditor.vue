<script setup lang="ts">
import { computed } from 'vue'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import type { AttendanceCalendarCorrection, AttendanceCorrectionRange } from '@/types/attendance'
import { dateRangePopperOptions } from '@/utils/dateRangePopper'
import { restoreFocusAfterRowRemoval } from '@/utils/visibleAction'

const props = defineProps<{ modelValue: AttendanceCalendarCorrection; disabled?: boolean; mobile?: boolean; standalone?: boolean; yearLocked?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: AttendanceCalendarCorrection] }>()
const year = computed(() => props.modelValue.year)
function updateYear(value: number | undefined): void { emit('update:modelValue', { ...props.modelValue, year: value ?? 0 }) }
function update(index: number, value: Partial<AttendanceCorrectionRange>): void {
  emit('update:modelValue', { ...props.modelValue, ranges: props.modelValue.ranges.map((item, position) => position === index ? { ...item, ...value } : item) })
}
function add(): void {
  emit('update:modelValue', { ...props.modelValue, ranges: [...props.modelValue.ranges, { name: '', startDate: '', endDate: '', working: false }] })
}
function remove(index: number, event: MouseEvent): void {
  emit('update:modelValue', { ...props.modelValue, ranges: props.modelValue.ranges.filter((_, position) => position !== index) })
  const trigger = event.currentTarget
  void restoreFocusAfterRowRemoval({
    trigger,
    list: trigger instanceof HTMLElement ? trigger.closest<HTMLElement>('.calendar-correction-editor') : null,
    rowHeading: '.correction-row-heading strong',
    removedIndex: index,
    fallback: '.correction-add',
  })
}
function outside(date: Date): boolean { return !year.value || Math.abs(date.getFullYear() - year.value) > 1 }
const initialMonth = computed(() => {
  const date = new Date(0)
  date.setHours(0, 0, 0, 0)
  date.setFullYear(year.value || new Date().getFullYear(), 0, 1)
  return date
})
function updateDates(index: number, dates: unknown): void {
  const [startDate = '', endDate = ''] = Array.isArray(dates) ? dates : []
  update(index, { startDate, endDate })
}
</script>

<template>
  <el-config-provider :locale="zhCn">
    <section
      class="calendar-correction-editor"
      :class="{ 'is-mobile': mobile }"
      :aria-label="standalone ? '手动填写年度安排' : '手动修正年度安排'"
    >
      <p class="correction-intro">
        只需填写放假和补班日期，其余按周一至周五。请覆盖元旦、春节、清明、劳动、端午、中秋、国庆的全年安排；跨年日期需写实际年份，每段最多 32 天。
      </p>
      <label class="correction-year">适用年份<el-input-number
        :model-value="year || undefined"
        :min="1"
        :max="9999"
        :precision="0"
        :disabled="disabled || yearLocked"
        aria-label="修正安排的适用年份"
        @update:model-value="updateYear"
      /></label>
      <div class="correction-rows">
        <section
          v-for="(item, index) in modelValue.ranges"
          :key="index"
          class="correction-row"
          :aria-label="`修正安排 ${index + 1}`"
        >
          <div class="correction-row-heading">
            <strong tabindex="-1">安排 {{ index + 1 }}</strong><el-button
              link
              type="danger"
              :disabled="disabled"
              :aria-label="`删除修正安排 ${index + 1}`"
              @click="remove(index, $event)"
            >
              删除
            </el-button>
          </div>
          <div class="correction-fields">
            <label>节日名称<el-input
              :model-value="item.name"
              maxlength="80"
              :disabled="disabled"
              placeholder="如：春节；合并可填国庆节、中秋节"
              :aria-label="`安排 ${index + 1} 节日名称`"
              @update:model-value="update(index, { name: $event })"
            /></label>
            <div class="correction-type">
              安排<el-radio-group
                :model-value="item.working"
                :disabled="disabled"
                :aria-label="`安排 ${index + 1} 类型`"
                @update:model-value="update(index, { working: $event === true })"
              >
                <el-radio-button
                  :value="false"
                >
                  放假
                </el-radio-button><el-radio-button
                  :value="true"
                >
                  补班
                </el-radio-button>
              </el-radio-group>
            </div>
            <label class="correction-date">
              日期范围
              <el-date-picker
                :model-value="item.startDate && item.endDate ? [item.startDate, item.endDate] : null"
                type="daterange"
                :single-panel="mobile"
                value-format="YYYY-MM-DD"
                range-separator="至"
                start-placeholder="开始日期"
                end-placeholder="结束日期"
                :disabled="disabled || !year"
                :disabled-date="outside"
                :default-value="initialMonth"
                :editable="false"
                :aria-label="`安排 ${index + 1} 日期范围`"
                popper-class="calendar-correction-picker date-range-popper"
                :popper-options="dateRangePopperOptions"
                :fallback-placements="['top']"
                @update:model-value="updateDates(index, $event)"
              />
              <small v-if="Boolean(item.startDate) !== Boolean(item.endDate)">
                {{ item.startDate || '开始待选' }} 至 {{ item.endDate || '结束待选' }}
              </small>
            </label>
          </div>
        </section>
      </div>
      <el-button
        class="correction-add"
        :disabled="disabled || modelValue.ranges.length >= 80"
        @click="add"
      >
        添加日期安排
      </el-button>
    </section>
  </el-config-provider>
</template>

<style scoped>
.correction-intro { color: var(--el-text-color-secondary); line-height: 1.7; margin: 0 0 16px; }
.correction-year { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; font-weight: 600; }
.correction-rows { display: grid; gap: 12px; margin-bottom: 16px; }
.correction-row { container-type: inline-size; padding: 12px; border: 1px solid var(--el-border-color-lighter); border-radius: 6px; min-width: 0; }
.correction-row-heading { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
.correction-fields { display: grid; grid-template-columns: minmax(112px,1fr) max-content minmax(235px,1.4fr); gap: 12px; }
.correction-fields label, .correction-type { display: flex; flex-direction: column; gap: 6px; min-width: 0; font-size: var(--expense-font-size-meta); color: var(--el-text-color-regular); }
.correction-fields :deep(.el-input), .correction-fields :deep(.el-date-editor) { width: 100%; min-width: 0; }
.is-mobile .correction-fields { grid-template-columns: minmax(0, 1fr) max-content; }
.is-mobile .correction-date { grid-column: 1 / -1; }
@container (max-width: 472px) {
  .correction-fields { grid-template-columns: minmax(0, 1fr) max-content; }
  .correction-date { grid-column: 1 / -1; }
}
</style>
