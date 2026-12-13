<script setup lang="ts">
defineProps<{
  mobile: boolean
  company: string
  budget: string
  travelType: string
  periods: Array<{ startDate: string; endDate: string }>
}>()
</script>

<template>
  <section
    class="derived-accounting-section"
    data-testid="derived-accounting-summary"
    aria-labelledby="derived-accounting-heading"
  >
    <header class="derived-accounting-heading">
      <h2 id="derived-accounting-heading">
        已自动带入
      </h2>
      <p>以所选出差审批为准，无需重复填写。</p>
    </header>
    <dl
      :class="{ 'derived-accounting-list--desktop': !mobile }"
      class="derived-accounting-list"
    >
      <div class="derived-accounting-list__row">
        <dt>所属公司</dt>
        <dd>{{ company || '选择出差审批后自动填入' }}</dd>
      </div>
      <div class="derived-accounting-list__row">
        <dt>预算代码</dt>
        <dd>{{ budget || '选择出差审批后自动填入' }}</dd>
      </div>
      <div class="derived-accounting-list__row">
        <dt>出差类别</dt>
        <dd>{{ travelType || '选择出差审批后自动填入' }}</dd>
      </div>
      <div class="derived-accounting-list__row">
        <dt>
          出差日期
          <span
            v-if="periods.length > 1"
            class="travel-periods__count"
          >共 {{ periods.length }} 个时间段</span>
        </dt>
        <dd>
          <div
            v-if="periods.length"
            class="travel-periods"
            data-testid="travel-periods"
          >
            <span
              v-for="period in periods"
              :key="`${period.startDate}-${period.endDate}`"
              class="travel-periods__item"
              :aria-label="period.startDate === period.endDate
                ? period.startDate
                : `${period.startDate} 至 ${period.endDate}`"
            >
              <time :datetime="period.startDate">{{ period.startDate }}</time>
              <template v-if="period.startDate !== period.endDate">
                <span class="travel-periods__end">
                  <span aria-hidden="true">至</span>
                  <time :datetime="period.endDate">{{ period.endDate }}</time>
                </span>
              </template>
            </span>
          </div>
          <template v-else>
            选择出差审批后自动填入
          </template>
        </dd>
      </div>
    </dl>
  </section>
</template>

<style scoped>
.derived-accounting-section { container: derived-accounting / inline-size; margin-top: 22px; padding-top: 22px; border-top: 1px solid var(--el-border-color-lighter); }
.derived-accounting-heading h2 { margin: 0; color: var(--el-text-color-primary); font-size: var(--expense-font-size-emphasis); }
.derived-accounting-heading p { margin: 6px 0 14px; color: var(--el-text-color-secondary); font-size: var(--expense-font-size-supporting); }
.derived-accounting-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  margin: 0 0 12px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 10px;
  background: var(--el-fill-color-blank);
}
.derived-accounting-list__row { min-width: 0; padding: 11px 12px; border-bottom: 1px solid var(--el-border-color-lighter); }
.derived-accounting-list__row:last-child { border-bottom: 0; }
.derived-accounting-list dt {
  margin: 0 0 5px;
  color: var(--el-text-color-secondary);
  font-size: var(--expense-font-size-meta);
  font-weight: 600;
  line-height: 1.4;
}
.derived-accounting-list dd {
  min-width: 0;
  margin: 0;
  color: var(--el-text-color-primary);
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.travel-periods { display: grid; grid-template-columns: minmax(0, 1fr); justify-items: start; gap: 4px; }
.travel-periods__count { margin-inline-start: 8px; font-weight: 400; }
.travel-periods__item {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  color: var(--el-text-color-primary);
  font-variant-numeric: tabular-nums;
}
.travel-periods__item::before {
  flex: none;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--el-color-primary-light-3);
  content: '';
}
.travel-periods__item time { white-space: nowrap; }
.travel-periods__end { display: inline-flex; align-items: baseline; gap: inherit; }
.travel-periods__end > span { color: var(--expense-supporting-text-color); }
@container derived-accounting (min-width: 768px) {
  .derived-accounting-list--desktop {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    overflow: clip;
  }
  .derived-accounting-list--desktop .derived-accounting-list__row {
    display: grid;
    grid-template-columns: 128px minmax(0, 1fr);
    padding: 0;
  }
  .derived-accounting-list--desktop .derived-accounting-list__row:nth-child(even) dt {
    border-inline-start: 1px solid var(--el-border-color-lighter);
  }
  .derived-accounting-list--desktop .derived-accounting-list__row:nth-last-child(-n+2) { border-bottom: 0; }
  .derived-accounting-list--desktop :is(dt, dd) { padding: 10px 12px; }
  .derived-accounting-list--desktop dt {
    margin: 0;
    border-inline-end: 1px solid var(--el-border-color-lighter);
    background: var(--el-fill-color-light);
    color: var(--el-text-color-regular);
    font-size: var(--expense-font-size-supporting);
    line-height: 1.8;
  }
  .derived-accounting-list--desktop .travel-periods__count {
    display: block;
    margin: 2px 0 0;
    color: var(--expense-supporting-text-color);
    font-size: var(--expense-font-size-meta);
    line-height: 1.4;
  }
}
</style>
