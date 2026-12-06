<script setup lang="ts" generic="Employee extends { name: string; departmentNames?: string[] }">
import type { InputInstance } from 'element-plus'
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { apiErrorMessage } from '@/api/errors'
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import { keepActionVisible } from '@/utils/visibleAction'

const open = defineModel<boolean>({ required: true })
const props = defineProps<{
  title: string
  search: (query: string, signal: AbortSignal) => Promise<Employee[] | { items: Employee[]; warning?: string }>
  employeeId: (employee: Employee) => string
  busy?: boolean
  selectionError?: string
  help?: string
  formatSearchError?: (error: unknown) => string
  mobile?: boolean
  appendToBody?: boolean
}>()
const emit = defineEmits<{ choose: [employee: Employee]; 'search-start': [] }>()

const query = ref('')
const searchInput = ref<InputInstance>()
const loading = ref(false)
const searched = ref(false)
const error = ref('')
const warning = ref('')
const matches = shallowRef<Employee[]>([])
let pendingSearch: AbortController | undefined

function resetResults(): void {
  pendingSearch?.abort()
  pendingSearch = undefined
  matches.value = []
  loading.value = false
  searched.value = false
  error.value = ''
  warning.value = ''
}

watch(open, () => {
  query.value = ''
  resetResults()
}, { flush: 'sync' })
onBeforeUnmount(resetResults)

async function lookup(event?: Event): Promise<void> {
  const trigger = event?.currentTarget
  const text = query.value.trim()
  if (!open.value || !text || props.busy || loading.value) return
  const keepRetryVisible = keepActionVisible(event, '.el-dialog__body')
  const request = new AbortController()
  pendingSearch = request
  emit('search-start')
  loading.value = true
  try {
    const result = await props.search(text, request.signal)
    if (pendingSearch === request && open.value) {
      const notice = Array.isArray(result) ? '' : (result.warning ?? '')
      matches.value = Array.isArray(result) ? result : result.items
      searched.value = true
      if (!notice && (error.value || warning.value)
        && trigger instanceof HTMLElement && trigger.closest('.employee-directory-feedback')
        && document.activeElement === trigger) searchInput.value?.input?.focus({ preventScroll: true })
      error.value = ''
      warning.value = notice
      if (notice) keepRetryVisible()
    }
  } catch (cause) {
    if (pendingSearch === request && open.value) {
      error.value = props.formatSearchError?.(cause) ?? apiErrorMessage(cause, '员工查询失败，请重试')
      warning.value = ''
      keepRetryVisible()
    }
  } finally {
    if (pendingSearch === request) {
      pendingSearch = undefined
      loading.value = false
    }
  }
}

function choose(employee: Employee): void {
  if (props.busy) return
  pendingSearch?.abort()
  pendingSearch = undefined
  loading.value = false
  emit('choose', employee)
}
</script>

<template>
  <el-dialog
    v-model="open"
    :title="title"
    width="min(480px, calc(100vw - 32px))"
    class="employee-directory-dialog employee-search-dialog"
    :class="{ 'employee-search-dialog--mobile': mobile }"
    :append-to-body="appendToBody"
    :close-on-click-modal="!busy"
    :close-on-press-escape="!busy"
    :show-close="!busy"
  >
    <form
      class="employee-search"
      @submit.prevent="lookup"
    >
      <el-input
        ref="searchInput"
        v-model="query"
        aria-label="员工姓名或 userId"
        placeholder="输入员工姓名或 userId"
        maxlength="128"
        :disabled="busy"
        @input="resetResults"
      />
      <PendingActionButton
        native-type="submit"
        type="primary"
        :disabled="!query.trim() || busy"
        :busy="loading"
      >
        搜索
      </PendingActionButton>
    </form>
    <p
      v-if="help"
      class="employee-search-help"
    >
      {{ help }}
    </p>
    <div
      class="employee-directory-results"
      :aria-busy="loading"
    >
      <ul
        v-if="matches.length"
        class="employee-matches"
        aria-label="匹配的员工"
      >
        <li
          v-for="employee in matches"
          :key="employeeId(employee)"
        >
          <button
            type="button"
            class="employee-match"
            :aria-disabled="busy || undefined"
            @click="choose(employee)"
          >
            <strong>{{ employee.name }}</strong>
            <span v-if="employee.departmentNames?.length">{{ employee.departmentNames.join('、') }}</span>
            <span
              v-if="employeeId(employee) !== employee.name"
              class="reference-number"
            >{{ employeeId(employee) }}</span>
          </button>
        </li>
      </ul>
    </div>
    <div class="employee-directory-feedback">
      <ActionableAlert
        v-if="selectionError || error || warning"
        :message="selectionError || error || warning"
        :type="selectionError || error ? 'error' : 'warning'"
        :omit-retry-hint="Boolean(error && !selectionError)"
      >
        <template
          v-if="(error || warning) && !selectionError"
          #actions
        >
          <PendingActionButton
            type="primary"
            link
            :busy="loading"
            :disabled="busy"
            @click="lookup"
          >
            重试查询
          </PendingActionButton>
        </template>
      </ActionableAlert>
      <p
        v-else-if="loading || (searched && !matches.length)"
        class="field-help employee-search-status"
        role="status"
      >
        {{ loading ? (matches.length ? '上次查询 · 更新中' : '正在查找员工…') : '未找到可选择的员工' }}
      </p>
      <p
        v-if="error && matches.length"
        class="field-help employee-search-status"
      >
        上次查询
      </p>
    </div>
    <template #footer>
      <el-button
        :disabled="busy"
        @click="open = false"
      >
        取消
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.employee-search { display: flex; gap: 8px; }
.employee-search .el-button { flex: 0 0 88px; }

.employee-matches {
  padding: 0;
  margin: 0;
  list-style: none;
}

.employee-search-help, .employee-search-status { color: var(--el-text-color-secondary); margin: 8px 0 0; }

.employee-match {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  padding: 10px 4px;
  width: 100%;
  border: 0;
  border-bottom: 1px solid var(--el-border-color-lighter);
  background: transparent;
  color: var(--el-text-color-regular);
  text-align: left;
  cursor: pointer;
}

.employee-match:hover:not([aria-disabled='true']) {
  --expense-reference-color: var(--expense-reference-on-tint);
  background: var(--el-fill-color-light);
}
.employee-match[aria-disabled='true'] { cursor: wait; }
.employee-match strong, .employee-match span { overflow-wrap: anywhere; min-inline-size: 0; }
.employee-match span:not(.reference-number) { font-size: var(--expense-font-size-supporting); }
:global(.employee-search-dialog--mobile .el-input__wrapper),
:global(.employee-search-dialog--mobile .el-button),
:global(.employee-search-dialog--mobile .employee-match) { min-height: 44px; }
</style>
