<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { apiErrorMessage } from '@/api/errors'
import { getReimbursementStatistics, type ReimbursementStatistics } from '@/api/reimbursementStatistics'
import { shanghaiToday } from '@/utils/approvalQueryDates'
import SettingsLoadError from './SettingsLoadError.vue'

const month = ref(shanghaiToday().slice(0, 7))
const statistics = ref<ReimbursementStatistics>()
const loading = ref(false)
const error = ref('')
const controller = new AbortController()
onBeforeUnmount(() => controller.abort())

function clearResult() {
  statistics.value = undefined
  error.value = ''
}

async function query() {
  if (!month.value || loading.value) return
  loading.value = true
  clearResult()
  try {
    statistics.value = await getReimbursementStatistics(month.value, controller.signal)
  } catch (failure) {
    if (!controller.signal.aborted) error.value = apiErrorMessage(failure, '报销统计暂时无法读取，请重试')
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <el-card
    id="reimbursement-statistics"
    shadow="never"
    class="settings-config-card"
    role="region"
    aria-labelledby="reimbursement-statistics-heading"
    tabindex="-1"
  >
    <template #header>
      <div class="settings-card-heading">
        <h2 id="reimbursement-statistics-heading">
          报销统计
        </h2>
      </div>
    </template>
    <p class="settings-card-intro field-help">
      按上海时间统计成功提交到钉钉 OA 的报销单。提交成功不代表审批通过。代报计入报销人，合计人数跨类型去重。
    </p>
    <form @submit.prevent="query">
      <label for="statistics-month">统计月份</label>
      <el-date-picker
        id="statistics-month"
        v-model="month"
        type="month"
        format="YYYY 年 M 月"
        value-format="YYYY-MM"
        :clearable="false"
        :editable="false"
        :disabled="loading"
        popper-class="settings-period-picker statistics-month-picker"
        @update:model-value="clearResult"
      />
      <el-button
        type="primary"
        class="settings-card-action"
        native-type="submit"
        :loading="loading"
        :disabled="!month"
      >
        查询
      </el-button>
    </form>
    <SettingsLoadError
      v-if="error"
      :message="error"
      @retry="query"
    />
    <div aria-live="polite">
      <table
        v-if="statistics"
        :aria-label="statistics.month + ' 报销统计'"
      >
        <thead>
          <tr>
            <th scope="col">
              报销类型
            </th>
            <th scope="col">
              报销人数
            </th>
            <th scope="col">
              提交单量
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">
              差旅报销
            </th>
            <td>{{ statistics.travel.people }}</td>
            <td>{{ statistics.travel.count }}</td>
          </tr>
          <tr>
            <th scope="row">
              普通费用
            </th>
            <td>{{ statistics.general.people }}</td>
            <td>{{ statistics.general.count }}</td>
          </tr>
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">
              合计
            </th>
            <td>{{ statistics.total.people }}</td>
            <td>{{ statistics.total.count }}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  </el-card>
</template>

<style scoped>
form { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
form :deep(.el-date-editor) { width: 164px; min-width: 0; }
table { width: 100%; margin-top: 12px; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th, td { text-align: right; padding: 10px 0; }
th:first-child { text-align: left; }
tbody th { font-weight: normal; }
tbody tr, tfoot { border-top: 1px solid var(--el-border-color-lighter); }
tfoot { font-weight: 600; }
@media (max-width: 480px) {
  label { width: 100%; }
  form :deep(.el-date-editor) { flex: 1; min-height: 44px; }
}
</style>
