<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { apiErrorMessage } from '@/api/errors'
import type { DirectoryEntry } from '@/api/settings'
import ActionableAlert from '@/components/ActionableAlert.vue'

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
const entries = ref<DirectoryEntry[]>([])
const query = ref('')
const searched = ref(false)
const error = ref('')
const loading = ref(false)
let controller: AbortController | undefined

function stopSearch(): void {
  controller?.abort()
  controller = undefined
  loading.value = false
}

function resetSearch(): void {
  stopSearch()
  entries.value = []
  searched.value = false
  error.value = ''
}

watch(open, visible => {
  if (visible) {
    chosen.value = [...props.selected]
    query.value = ''
    resetSearch()
  } else {
    stopSearch()
  }
}, { flush: 'sync' })
onBeforeUnmount(stopSearch)

async function lookup(): Promise<void> {
  const keyword = query.value.trim()
  if (!keyword || !open.value || props.disabled) return
  resetSearch()
  const pending = new AbortController()
  controller = pending
  loading.value = true
  try {
    const found = await props.search(keyword, pending.signal)
    if (controller === pending) {
      entries.value = found
      searched.value = true
    }
  } catch (failure) {
    if (controller === pending) error.value = apiErrorMessage(failure, '暂时无法查找员工，请重试')
  } finally {
    if (controller === pending) {
      controller = undefined
      loading.value = false
    }
  }
}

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
    class="employee-picker-dialog"
    :class="{ 'settings-dialog--mobile': mobile }"
    append-to-body
  >
    <div class="employee-picker-search">
      <el-input
        v-model="query"
        aria-label="员工姓名或 userId"
        placeholder="输入员工姓名或 userId"
        maxlength="128"
        class="employee-picker-search-input"
        @input="resetSearch"
        @keyup.enter="lookup"
      />
      <el-button
        type="primary"
        :disabled="disabled || !query.trim()"
        :loading="loading"
        @click="lookup"
      >
        搜索
      </el-button>
    </div>
    <ActionableAlert
      v-if="error"
      class="employee-picker-status"
      :message="error"
      omit-retry-hint
    />
    <p
      v-else-if="loading || (searched && !entries.length)"
      class="employee-picker-status field-help"
      role="status"
    >
      {{ loading ? '正在查找员工…' : '没有匹配的员工' }}
    </p>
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
          :disabled="limit > 1 && chosen.length >= limit && !chosenIds.has(entry.id)"
          @change="toggle(entry)"
        >
        <span>
          {{ displayName(entry) }}
          <small v-if="entry.departmentNames?.length">{{ entry.departmentNames.join('、') }}</small>
          <small v-if="displayName(entry) !== entry.id">{{ entry.id }}</small>
        </span>
      </label>
    </div>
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
.employee-picker-search { display: flex; gap: 8px; }
.employee-picker-search .el-button { flex-shrink: 0; }
.employee-picker-status { margin-block: 8px 0; }
.employee-picker-options { display: grid; margin-block-start: 8px; max-height: 45vh; overflow: auto; }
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
.employee-picker-options small { display: block; color: var(--expense-supporting-text-color); }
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
.employee-picker-actions .settings-picker-count { font-size: 14px; }
.employee-picker-chosen .el-tag { max-width: 100%; height: auto; min-height: 24px; white-space: normal; }
.employee-picker-chosen .el-tag :deep(.el-tag__content) { min-width: 0; overflow-wrap: anywhere; }
:global(.settings-dialog--mobile .employee-picker-search-input .el-input__wrapper),
:global(.settings-dialog--mobile .employee-picker-search .el-button),
:global(.settings-dialog--mobile .employee-picker-options label) { min-height: 44px; }
</style>
