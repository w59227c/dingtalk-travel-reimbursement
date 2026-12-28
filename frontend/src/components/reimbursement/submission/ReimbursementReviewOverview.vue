<script setup lang="ts">
withDefaults(defineProps<{
  mobile?: boolean
  company: string
  budget: string
  department: string
  periods: Array<{ startDate: string; endDate: string }>
  approvalCount: number
  general?: boolean
  subjects?: string[]
  pendingSubjects?: number
  readonly?: boolean
}>(), { mobile: false, subjects: () => [], pendingSubjects: 0 })
const emit = defineEmits<{ approvals: []; selectSubject: [] }>()
</script>

<template>
  <section
    class="review-overview"
    :class="{ 'review-overview--mobile': mobile }"
    aria-label="本次报销信息"
    data-testid="review-overview"
  >
    <header>
      <h3>本次报销</h3>
      <el-button
        link
        type="primary"
        @click="emit('approvals')"
      >
        查看关联审批
      </el-button>
    </header>
    <p
      v-if="!general && !approvalCount"
      class="review-overview__approval-hint"
    >
      尚未关联出差审批
    </p>
    <dl>
      <div><dt>{{ general ? '报销主体' : '所属公司' }}</dt><dd>{{ company || (general ? '待选择' : '—') }}</dd></div>
      <div><dt>报销部门</dt><dd>{{ department }}</dd></div>
      <div>
        <dt>预算代码</dt><dd>{{ budget || (general ? '待选择' : '—') }}</dd>
      </div>
      <template v-if="general">
        <div><dt>关联审批单</dt><dd>{{ approvalCount ? `已关联 ${approvalCount} 张` : '未关联' }}</dd></div>
        <div>
          <dt>费用科目</dt>
          <dd>
            <el-button
              v-if="pendingSubjects && !readonly"
              link
              type="primary"
              @click="emit('selectSubject')"
            >
              还有 {{ pendingSubjects }} 笔待选择
            </el-button>
            <template v-else-if="pendingSubjects">
              还有 {{ pendingSubjects }} 笔待选择
            </template>
            <template v-else>
              {{ subjects.join('、') || '—' }}
            </template>
          </dd>
        </div>
      </template>
      <div
        v-else
        class="review-overview__dates"
      >
        <dt>出差日期</dt>
        <dd>
          <span
            v-for="period in periods"
            :key="`${period.startDate}-${period.endDate}`"
            class="review-overview__period"
          >
            <span class="review-overview__date">{{ period.startDate }}</span><template v-if="period.startDate !== period.endDate">{{ ' ' }}<span class="review-overview__date">至 {{ period.endDate }}</span></template>
          </span>
          <span v-if="!periods.length">—</span>
          <small v-if="approvalCount">已关联 {{ approvalCount }} 张审批</small>
        </dd>
      </div>
    </dl>
  </section>
</template>

<style scoped>
.review-overview { margin-bottom: 16px; padding: 14px 16px; border: 1px solid var(--el-border-color-light); border-radius: 12px; background: var(--el-color-white); }
header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
h3 { margin: 0; font-size: var(--expense-font-size-emphasis); }
.review-overview__approval-hint {
  margin: 4px 0 0;
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
}
dl { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 32px; margin: 12px 0 0; }
dl > div { min-width: 0; }
dt { margin-bottom: 4px; color: var(--el-text-color-secondary); line-height: 1.6; }
dd { margin: 0; min-width: 0; overflow-wrap: anywhere; line-height: 1.6; }
dd .el-button.is-link { display: flex; padding: 0; border: 0; font-size: inherit; line-height: inherit; }
.review-overview__period { display: block; }
.review-overview__period + .review-overview__period { margin-top: 4px; }
.review-overview__date { white-space: nowrap; }
small { display: block; margin-top: 4px; color: var(--el-text-color-secondary); font-size: var(--expense-font-size-meta); }
.review-overview--mobile dl { grid-template-columns: minmax(0, 1fr); gap: 10px; }
.review-overview--mobile dl > div { display: grid; grid-template-columns: 5.5em minmax(0, 1fr); gap: 8px; }
.review-overview--mobile dt { margin-bottom: 0; }
@media (max-width: 600px) { .review-overview:not(.review-overview--mobile) dl { grid-template-columns: minmax(0, 1fr); } }
</style>
