<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { DirectoryEntry } from '@/api/settings'
import EmployeeDirectorySearch from '@/components/EmployeeDirectorySearch.vue'

const open = defineModel<boolean>({ required: true })
const props = withDefaults(defineProps<{
  selected: DirectoryEntry[]
  search: (query: string, signal: AbortSignal) => Promise<DirectoryEntry[]>
  limit?: number
  mobile?: boolean
  disabled?: boolean
}>(), { limit: 100 })
const emit = defineEmits<{ confirm: [employees: DirectoryEntry[]] }>()

const chosen = ref<DirectoryEntry[]>([])
const chosenIds = computed(() => new Set(chosen.value.map(entry => entry.id)))

watch(open, visible => {
  if (visible) chosen.value = [...props.selected]
}, { flush: 'sync' })

function toggle(entry: DirectoryEntry): void {
  if (chosenIds.value.has(entry.id)) remove(entry.id)
  else if (props.limit === 1) chosen.value = [entry]
  else if (chosen.value.length < props.limit) chosen.value = [...chosen.value, entry]
}

function remove(id: string): void {
  chosen.value = chosen.value.filter(entry => entry.id !== id)
}

function displayName(entry: DirectoryEntry): string {
  if (entry.name !== entry.id) return entry.name
  return props.selected.find(selected => selected.id === entry.id)?.name ?? entry.name
}

function confirm(): void {
  if (props.disabled) return
  emit('confirm', chosen.value)
  open.value = false
}
</script>

<template>
  <el-dialog
    v-model="open"
    title="选择员工"
    width="min(520px, calc(100vw - 32px))"
    class="employee-directory-dialog employee-picker-dialog"
    :class="{ 'settings-dialog--mobile': mobile }"
    append-to-body
  >
    <EmployeeDirectorySearch
      v-slot="{ matches: entries }"
      picker
      :open="open"
      :search="search"
      :busy="disabled"
    >
      <div
        v-if="entries.length"
        class="employee-picker-options"
        role="group"
        aria-label="员工搜索结果"
      >
        <label
          v-for="entry in entries"
          :key="entry.id"
        >
          <input
            type="checkbox"
            :checked="chosenIds.has(entry.id)"
            :disabled="disabled || (limit > 1 && chosen.length >= limit && !chosenIds.has(entry.id))"
            @change="toggle(entry)"
          >
          <span>
            {{ displayName(entry) }}
            <small v-if="entry.departmentNames?.length">{{ entry.departmentNames.join('、') }}</small>
            <small
              v-if="displayName(entry) !== entry.id"
              class="reference-number"
            >{{ entry.id }}</small>
          </span>
        </label>
      </div>
    </EmployeeDirectorySearch>
    <template #footer>
      <div class="settings-picker-footer">
        <div
          v-if="chosen.length"
          class="employee-picker-chosen"
          aria-label="已选员工"
        >
          <el-tag
            v-for="entry in chosen"
            :key="entry.id"
            closable
            :disable-transitions="limit === 1"
            effect="plain"
            @close="remove(entry.id)"
          >
            {{ displayName(entry) }}
          </el-tag>
        </div>
        <div class="settings-picker-actions employee-picker-actions">
          <span
            v-if="limit > 1"
            class="settings-picker-count"
            role="status"
          >已选 {{ chosen.length }} 项</span>
          <el-button @click="open = false">
            取消
          </el-button>
          <el-button
            type="primary"
            :disabled="disabled"
            @click="confirm"
          >
            确定
          </el-button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.employee-picker-options { display: grid; }
.employee-picker-options label {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
  min-height: 34px;
  cursor: pointer;
}
.employee-picker-options input { flex-shrink: 0; margin: 0; }
.employee-picker-options span { min-width: 0; overflow-wrap: anywhere; }
.employee-picker-options small { display: block; }
.employee-picker-options small:not(.reference-number) {
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
}
.employee-picker-chosen {
  display: flex;
  flex-wrap: wrap;
  min-inline-size: 0;
  max-inline-size: 100%;
  margin-inline-end: auto;
  gap: 6px;
  text-align: start;
}
.employee-picker-actions { flex-shrink: 0; align-items: center; }
.employee-picker-actions .settings-picker-count { font-size: var(--expense-font-size-body); }
.employee-picker-chosen .el-tag { max-width: 100%; height: auto; min-height: 24px; white-space: normal; }
.employee-picker-chosen .el-tag :deep(.el-tag__content) { min-width: 0; overflow-wrap: anywhere; }
:global(.settings-dialog--mobile .employee-picker-search-input .el-input__wrapper),
:global(.settings-dialog--mobile .employee-picker-search .el-button),
:global(.settings-dialog--mobile .employee-picker-options label) { min-height: 44px; }
</style>
