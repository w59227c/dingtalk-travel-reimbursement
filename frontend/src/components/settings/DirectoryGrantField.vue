<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import DepartmentDirectoryPicker from './DepartmentDirectoryPicker.vue'
import EmployeePickerDialog from './EmployeePickerDialog.vue'
import {
  lookupAdminDirectoryLabels, searchAdminEmployees,
  type DirectoryEntry, type DirectoryKind,
} from '@/api/settings'
import { useAuthStore } from '@/stores/auth'
import { useDepartmentDirectoryStore } from '@/stores/departmentDirectory'

const ids = defineModel<string[]>({ required: true })
const props = withDefaults(defineProps<{
  kind: DirectoryKind
  label: string
  limit?: number
  disabled?: boolean
  readOnly?: boolean
  mobile?: boolean
  inline?: boolean
  emptyLabel?: string
}>(), { limit: 100, disabled: false, readOnly: false, emptyLabel: '未配置' })

const auth = useAuthStore()
const directory = useDepartmentDirectoryStore()
const open = ref(false)
const chosen = ref<string[]>([])
const names = ref(new Map<string, string>())
const noun = computed(() => props.kind === 'department' ? '部门' : '员工')
const selectedEmployees = computed(() => ids.value.map(id => ({ id, name: displayName(id) })))

function remember(items: DirectoryEntry[]): void {
  for (const item of items) names.value.set(item.id, item.name)
}

function displayName(id: string): string {
  return (props.kind === 'department' && directory.snapshot?.items ? directory.names : names.value).get(id) ?? id
}

const directoryIdentity = [
  () => auth.session?.operator?.userId ?? auth.session?.user.userId,
  () => auth.session?.csrfToken,
  () => auth.isAdmin,
] as const

watch(directoryIdentity,
  () => {
    open.value = false
    names.value.clear()
  }, { flush: 'sync' })

watch([ids, ...directoryIdentity],
  ([values, , , admin], _previous, onCleanup) => {
    if (!admin || (props.kind === 'department' && directory.snapshot?.items)) return
    const self = auth.session?.operator ?? auth.session?.user
    if (props.kind === 'employee' && self && values.includes(self.userId)) {
      names.value.set(self.userId, self.name)
    }
    const pending = values.filter(id => !names.value.has(id))
    if (!pending.length) return
    const request = new AbortController()
    onCleanup(() => request.abort())
    void (async () => {
      for (let index = 0; index < pending.length && !request.signal.aborted; index += 20) {
        try {
          const items = await lookupAdminDirectoryLabels(props.kind, pending.slice(index, index + 20), request.signal)
          if (!request.signal.aborted) remember(items)
        } catch { break }
      }
    })()
  }, { immediate: true })

function start(): void {
  if (props.disabled || props.readOnly) return
  if (props.kind === 'department') chosen.value = [...ids.value]
  open.value = true
}

function confirmEmployees(entries: DirectoryEntry[]): void {
  remember(entries.filter(entry => entry.name !== entry.id))
  ids.value = entries.map(entry => entry.id)
}

function toggle(id: string): void {
  if (chosen.value.includes(id)) chosen.value = chosen.value.filter(item => item !== id)
  else if (props.limit === 1) chosen.value = [id]
  else if (chosen.value.length < props.limit) chosen.value = [...chosen.value, id]
}

function confirm(): void {
  if (props.disabled) return
  ids.value = chosen.value
  open.value = false
}

watch(() => props.disabled, value => { if (value) open.value = false })
</script>

<template>
  <div
    class="directory-grant-field"
    :class="{ 'directory-grant-field--inline': inline, 'directory-grant-field--mobile': mobile }"
    role="group"
    :aria-label="label"
  >
    <div class="directory-grant-list">
      <el-tag
        v-for="id in ids"
        :key="id"
        :closable="!disabled && !readOnly"
        :title="id"
        :class="{ 'directory-employee-tag': kind === 'employee' }"
        @close="ids = ids.filter(item => item !== id)"
      >
        {{ displayName(id) }}
        <small
          v-if="kind === 'employee' && names.has(id) && names.get(id) !== id"
          class="directory-employee-id"
        >{{ id }}</small>
      </el-tag>
      <span v-if="!ids.length">{{ emptyLabel }}</span>
    </div>
    <el-button
      v-if="!readOnly"
      :disabled="disabled"
      @click="start"
    >
      选择{{ noun }}
    </el-button>
    <EmployeePickerDialog
      v-if="!readOnly && kind === 'employee'"
      v-model="open"
      :selected="selectedEmployees"
      :search="searchAdminEmployees"
      :limit="limit"
      :mobile="mobile"
      :disabled="disabled"
      @confirm="confirmEmployees"
    />
    <el-dialog
      v-else-if="!readOnly"
      v-model="open"
      title="选择部门"
      :width="mobile ? 'min(520px, calc(100vw - 32px))' : 'min(680px, calc(100vw - 32px))'"
      :top="mobile ? '4vh' : undefined"
      class="department-directory-dialog"
      :class="{ 'settings-dialog--mobile': mobile }"
      append-to-body
    >
      <DepartmentDirectoryPicker
        v-if="open"
        :chosen="chosen"
        :limit="limit"
        :mobile="mobile"
        @toggle="toggle"
      />
      <div
        v-if="chosen.length"
        class="directory-picked"
        :aria-label="`已选${noun}`"
      >
        <el-tag
          v-for="id in chosen"
          :key="id"
          closable
          effect="plain"
          @close="toggle(id)"
        >
          {{ displayName(id) }}
        </el-tag>
      </div>
      <template #footer>
        <div class="settings-picker-footer">
          <span
            class="settings-picker-count"
            role="status"
          >已选 {{ chosen.length }} 项</span>
          <div class="settings-picker-actions">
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
  </div>
</template>

<style scoped>
.directory-grant-field { width: 100%; }
.directory-grant-list { display: flex; flex-wrap: wrap; gap: 6px; }
.directory-grant-list { margin-bottom: 6px; }
.directory-grant-field--inline {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
}
.directory-grant-field--inline .directory-grant-list { margin: 0; }
.directory-grant-field--inline .directory-grant-list > span:not(.el-tag) {
  color: var(--el-text-color-secondary);
  font-size: var(--expense-font-size-supporting);
}
.directory-grant-field--inline .directory-grant-list .el-tag { max-width: 100%; height: auto; min-height: 24px; white-space: normal; }
.directory-grant-field--inline .directory-grant-list :deep(.el-tag__content) { min-width: 0; overflow-wrap: anywhere; }
.directory-grant-field--inline.directory-grant-field--mobile > .el-button { min-height: 44px; }
.directory-employee-tag { max-width: 100%; height: auto; min-height: 24px; white-space: normal; }
.directory-employee-tag :deep(.el-tag__content) { min-width: 0; overflow-wrap: anywhere; }
.directory-employee-id { margin-inline-start: 6px; color: var(--el-text-color-secondary); font-size: var(--expense-font-size-meta); }
.directory-picked { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
.directory-picked .el-tag { max-width: 100%; height: auto; min-height: 24px; white-space: normal; }
.directory-picked :deep(.el-tag__content) { min-width: 0; overflow-wrap: anywhere; }
:global(.department-directory-dialog) {
  display: flex;
  flex-direction: column;
  max-height: calc(100dvh - var(--el-dialog-margin-top, 15vh) - 16px);
  margin-bottom: 0;
}
:global(.department-directory-dialog > .el-dialog__body) {
  min-height: 0;
  overflow-y: auto;
}
:global(.department-directory-dialog > :is(.el-dialog__header, .el-dialog__footer)) { flex-shrink: 0; }
</style>
