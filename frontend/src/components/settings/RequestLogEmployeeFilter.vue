<script setup lang="ts">
import { ref, watch } from 'vue'
import type { ButtonInstance } from 'element-plus'
import { searchRequestLogEmployees } from '@/api/requestDiagnostics'
import type { DirectoryEntry } from '@/api/settings'
import EmployeeSearchDialog from '@/components/EmployeeSearchDialog.vue'
import { useAuthStore } from '@/stores/auth'

const employee = defineModel<DirectoryEntry | null>({ required: true })
defineProps<{ mobile: boolean }>()

const auth = useAuthStore()
const open = ref(false)
const chooseButton = ref<ButtonInstance>()

function chooseEmployee(entry: DirectoryEntry): void {
  employee.value = entry
  open.value = false
}

function clearFilter(): void {
  chooseButton.value?.ref?.focus({ preventScroll: true })
  employee.value = null
}

watch([() => auth.isAdmin, () => auth.session?.csrfToken], () => {
  open.value = false
}, { flush: 'sync' })
</script>

<template>
  <div
    class="log-employee-filter"
    :class="{ 'log-employee-filter--mobile': mobile }"
    role="group"
    aria-label="员工筛选"
  >
    <span :class="{ 'log-employee-filter__empty': !employee }">{{ employee?.name ?? '全部员工' }}</span>
    <div class="log-employee-filter__actions">
      <el-button
        v-if="employee"
        type="primary"
        link
        @click="clearFilter"
      >
        清除筛选
      </el-button>
      <el-button
        ref="chooseButton"
        @click="open = true"
      >
        选择员工
      </el-button>
    </div>
    <EmployeeSearchDialog
      v-model="open"
      title="选择员工"
      :search="searchRequestLogEmployees"
      :employee-id="entry => entry.id"
      :mobile="mobile"
      append-to-body
      @choose="chooseEmployee"
    />
  </div>
</template>

<style scoped>
.log-employee-filter { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.log-employee-filter > span { min-width: 0; overflow-wrap: anywhere; font-size: var(--expense-font-size-supporting); }
.log-employee-filter__actions { display: flex; flex-shrink: 0; gap: 8px; }
.log-employee-filter__actions :deep(.el-button + .el-button) { margin-inline-start: 0; }
.log-employee-filter__empty { color: var(--expense-supporting-text-color); }
.log-employee-filter--mobile :deep(.log-employee-filter__actions .el-button) { min-height: 44px; }
</style>
