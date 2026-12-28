<script setup lang="ts">
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import { onBeforeUnmount, ref, watch } from 'vue'
import { apiErrorMessage } from '@/api/errors'
import { getReimbursementStatistics, type ReimbursementStatistics } from '@/api/reimbursementStatistics'
import { shanghaiToday } from '@/utils/approvalQueryDates'
import PendingActionButton from '@/components/PendingActionButton.vue'
import SettingsLoadError from './SettingsLoadError.vue'

const month = ref(shanghaiToday().slice(0, 7))
const statistics = ref<ReimbursementStatistics>()
const loading = ref(false)
const error = ref('')
const queryButton = ref<InstanceType<typeof PendingActionButton>>()
const loadError = ref<InstanceType<typeof SettingsLoadError>>()
const controller = new AbortController()
onBeforeUnmount(() => controller.abort())

watch(month, () => {
  statistics.value = undefined
  error.value = ''
})

async function query() {
  if (!month.value || loading.value) return
  loading.value = true
  const requestedMonth = month.value
  try {
    const result = await getReimbursementStatistics(requestedMonth, controller.signal)
    if (controller.signal.aborted || month.value !== requestedMonth) return
    statistics.value = result
    if (loadError.value?.$el.contains(document.activeElement)) queryButton.value?.focus()
    error.value = ''
  } catch (failure) {
    if (!controller.signal.aborted && month.value === requestedMonth) {
      error.value = apiErrorMessage(failure, '报销统计暂时无法读取，请重试')
    }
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
        <span
          v-if="statistics && (loading || error)"
          class="field-help"
        >上次查询</span>
      </div>
    </template>
    <p class="settings-card-intro field-help">
      代报计入报销人。提交成功不代表审批通过。
    </p>
    <form @submit.prevent="query">
      <label for="statistics-month">统计月份</label>
      <el-config-provider :locale="zhCn">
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
        />
      </el-config-provider>
      <PendingActionButton
        ref="queryButton"
        type="primary"
        class="settings-card-action"
        native-type="submit"
        :busy="loading"
        :disabled="!month"
      >
        查询
      </PendingActionButton>
    </form>
    <SettingsLoadError
      v-if="error"
      ref="loadError"
      :message="error"
      :loading="loading"
      @retry="query"
    />
    <div
      aria-live="polite"
      :aria-busy="loading"
    >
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
              成功提交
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
              合计（去重）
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
.settings-card-heading .field-help { margin: 0; line-height: inherit; }
form { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
form :deep(.el-date-editor) { width: 164px; min-width: 0; }
table {
  width: 100%;
  margin-top: 16px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 10px;
  border-spacing: 0;
  overflow: hidden;
  font-variant-numeric: tabular-nums;
}
th, td { text-align: right; padding: 12px 16px; }
th:first-child { text-align: left; }
thead { background: var(--expense-list-background); color: var(--expense-emphasis-text-color); }
thead th { font-size: var(--expense-font-size-supporting); font-weight: 500; }
tbody th { font-weight: normal; }
tbody :is(th, td), tfoot :is(th, td) { border-top: 1px solid var(--el-border-color-lighter); }
td { font-size: var(--expense-font-size-emphasis); font-weight: 500; }
tfoot { background: var(--el-color-primary-light-9); color: var(--expense-info-text-color); }
tfoot td { font-weight: 700; }
@media (max-width: 480px) {
  label { width: 100%; }
  form :deep(.el-date-editor) { flex: 1; min-height: 44px; }
  th, td { padding: 11px 8px; }
}
</style>
