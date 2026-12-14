<script setup lang="ts">
defineProps<{
  mobile: boolean
  hasApproval: boolean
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
        审批信息
      </h2>
      <p>{{ hasApproval ? '以所选出差审批为准，无需重复填写。' : '关联出差审批后自动带入以下信息。' }}</p>
    </header>
    <dl
      :class="{ 'derived-accounting-list--desktop': !mobile }"
      class="derived-accounting-list"
    >
      <div class="derived-accounting-list__row">
        <dt>所属公司</dt>
        <dd>{{ company || '—' }}</dd>
      </div>
      <div class="derived-accounting-list__row">
        <dt>预算代码</dt>
        <dd>{{ budget || '—' }}</dd>
      </div>
      <div class="derived-accounting-list__row">
        <dt>出差类别</dt>
        <dd>{{ travelType || '—' }}</dd>
      </div>
      <div class="derived-accounting-list__row">
        <dt>
          出差日期
          <span
            v-if="periods.length > 1"
            class="travel-periods__count"
          >共 {{ periods.length }} 个时间段</span>
        </dt>
        <dd class="travel-periods-cell">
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
              <time :datetime="period.startDate">
                <span
                  v-for="(character, index) in period.startDate"
                  :key="index"
                >{{ character }}</span>
              </time>
              <template v-if="period.startDate !== period.endDate">
                <span class="travel-periods__end">
                  <span aria-hidden="true">至</span>
                  <time :datetime="period.endDate">
                    <span
                      v-for="(character, index) in period.endDate"
                      :key="index"
                    >{{ character }}</span>
                  </time>
                </span>
              </template>
            </span>
          </div>
          <template v-else>
            —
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
.travel-periods-cell { container: travel-periods / inline-size; }
.travel-periods { display: grid; grid-template-columns: minmax(0, 1fr); justify-items: start; gap: 4px; }
.travel-periods__count { margin-inline-start: 8px; font-weight: 400; }
.travel-periods__item {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  color: var(--el-text-color-primary);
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
/* The two ISO date separators keep their natural width. */
.travel-periods__item time > span:not(:nth-child(5), :nth-child(8)) {
  display: inline-block;
  inline-size: 1ch;
  text-align: center;
}
.travel-periods__end { display: inline-flex; align-items: baseline; gap: inherit; }
.travel-periods__end > span { color: var(--expense-supporting-text-color); }
@supports (grid-template-columns: subgrid) {
  @container travel-periods (min-width: 15em) {
    .travel-periods { grid-template-columns: 5px max-content minmax(0, 1fr); column-gap: 6px; }
    .travel-periods__item {
      display: grid;
      grid-column: 1 / -1;
      grid-template-columns: subgrid;
      justify-self: stretch;
    }
  }
}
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
