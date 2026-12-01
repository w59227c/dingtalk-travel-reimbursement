<script setup lang="ts" generic="Employee extends { name: string; departmentNames?: string[] }">
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { apiErrorMessage } from '@/api/errors'
import ActionableAlert from '@/components/ActionableAlert.vue'

const open = defineModel<boolean>({ required: true })
const props = defineProps<{
  title: string
  search: (query: string, signal: AbortSignal) => Promise<Employee[]>
  employeeId: (employee: Employee) => string
  busy?: boolean
  selectionError?: string
  help?: string
  formatSearchError?: (error: unknown) => string
  mobile?: boolean
  appendToBody?: boolean
}>()
const emit = defineEmits<{ choose: [employee: Employee] }>()

const query = ref('')
const loading = ref(false)
const searched = ref(false)
const error = ref('')
const matches = shallowRef<Employee[]>([])
let pendingSearch: AbortController | undefined

function resetResults(): void {
  pendingSearch?.abort()
  pendingSearch = undefined
  matches.value = []
  loading.value = false
  searched.value = false
  error.value = ''
}

watch(open, () => {
  query.value = ''
  resetResults()
}, { flush: 'sync' })
onBeforeUnmount(resetResults)

async function lookup(): Promise<void> {
  const text = query.value.trim()
  if (!open.value || !text || props.busy) return
  resetResults()
  const request = new AbortController()
  pendingSearch = request
  loading.value = true
  try {
    const result = await props.search(text, request.signal)
    if (pendingSearch === request && open.value) {
      matches.value = result
      searched.value = true
    }
  } catch (cause) {
    if (pendingSearch === request && open.value) {
      error.value = props.formatSearchError?.(cause) ?? apiErrorMessage(cause, '员工查询失败，请重试')
    }
  } finally {
    if (pendingSearch === request) {
      pendingSearch = undefined
      loading.value = false
    }
  }
}
</script>

<template>
  <el-dialog
    v-model="open"
    :title="title"
    width="min(480px, calc(100vw - 32px))"
    class="employee-search-dialog"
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
        v-model="query"
        aria-label="员工姓名或 userId"
        placeholder="输入员工姓名或 userId"
        maxlength="128"
        :disabled="busy"
        @input="resetResults"
      />
      <el-button
        native-type="submit"
        type="primary"
        :disabled="!query.trim() || busy"
        :loading="loading"
      >
        搜索
      </el-button>
    </form>
    <p
      v-if="help"
      class="employee-search-help"
    >
      {{ help }}
    </p>
    <ActionableAlert
      v-if="error || selectionError"
      :message="error || selectionError || ''"
      :omit-retry-hint="Boolean(error)"
    />
    <p
      v-if="searched && !matches.length"
      role="status"
    >
      未找到可选择的员工
    </p>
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
          :disabled="busy"
          @click="emit('choose', employee)"
        >
          <strong>{{ employee.name }}</strong>
          <span v-if="employee.departmentNames?.length">{{ employee.departmentNames.join('、') }}</span>
          <span v-if="employeeId(employee) !== employee.name">{{ employeeId(employee) }}</span>
        </button>
      </li>
    </ul>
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
.employee-search .el-button { flex-shrink: 0; }

.employee-matches {
  padding: 0;
  margin: 12px 0 0;
  list-style: none;
  max-height: min(48vh, 320px);
  overflow-y: auto;
}

.employee-search-help { color: var(--el-text-color-secondary); margin: 8px 0 0; }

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

.employee-match:hover:not(:disabled) { background: var(--el-fill-color-light); }
.employee-match strong, .employee-match span { overflow-wrap: anywhere; min-inline-size: 0; }
.employee-match span { font-size: 12px; }
:global(.employee-search-dialog--mobile .el-input__wrapper),
:global(.employee-search-dialog--mobile .el-button),
:global(.employee-search-dialog--mobile .employee-match) { min-height: 44px; }
</style>
