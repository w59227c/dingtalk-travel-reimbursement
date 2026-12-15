<script setup lang="ts" generic="Employee extends { name: string; departmentNames?: string[] }">
import EmployeeDirectorySearch from './EmployeeDirectorySearch.vue'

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

function choose(employee: Employee, stopSearch: () => void): void {
  if (props.busy) return
  stopSearch()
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
    <EmployeeDirectorySearch
      v-slot="{ matches, stopSearch }"
      :open="open"
      :search="search"
      :busy="busy"
      :help="help"
      :selection-error="selectionError"
      :format-search-error="formatSearchError"
      @search-start="emit('search-start')"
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
            @click="choose(employee, stopSearch)"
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
    </EmployeeDirectorySearch>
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
.employee-matches {
  padding: 0;
  margin: 0;
  list-style: none;
}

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
