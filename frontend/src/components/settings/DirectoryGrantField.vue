<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { CascaderProps } from 'element-plus'

import ActionableAlert from '@/components/ActionableAlert.vue'
import { apiErrorMessage } from '@/api/errors'
import {
  listAdminDepartments, lookupAdminDirectoryLabels, searchAdminEmployees,
  type DirectoryEntry, type DirectoryKind,
} from '@/api/settings'
import { useAuthStore } from '@/stores/auth'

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
  employeeLookup?: (query: string, signal: AbortSignal) => Promise<DirectoryEntry[]>
}>(), { limit: 100, disabled: false, readOnly: false, emptyLabel: '未配置', employeeLookup: undefined })

const auth = useAuthStore()
const open = ref(false)
const chosen = ref<string[]>([])
const names = ref(new Map<string, string>())
const entries = ref<DirectoryEntry[]>([])
const ancestors = ref<DirectoryEntry[]>([])
const query = ref('')
const busy = ref(false)
const searched = ref(false)
const error = ref('')
let active: AbortController | undefined

const noun = computed(() => props.kind === 'department' ? '部门' : '员工')
const currentParent = computed(() => ancestors.value.at(-1)?.id ?? '1')
const cascadeDepartments = computed(() => props.kind === 'department' && !props.mobile)
const rootDepartments = computed(() => entries.value.map(entry => ({ value: entry.id, label: entry.name })))
let activeChild: AbortController | undefined
const childError = ref('')
const cascadeOptions: CascaderProps = {
  lazy: true,
  checkStrictly: true,
  showPrefix: false,
  checkOnClickNode: false,
  checkOnClickLeaf: false,
  async lazyLoad(node, resolve, reject) {
    if (!open.value || !node.value) return reject()
    activeChild?.abort()
    const request = new AbortController()
    activeChild = request
    childError.value = ''
    try {
      const path = new Set(['1', ...node.pathValues.map(String)])
      const children = await listAdminDepartments(String(node.value), request.signal)
      if (request.signal.aborted || !open.value) return reject()
      remember(children)
      resolve(children.filter(entry => !path.has(entry.id)).map(entry => ({ value: entry.id, label: entry.name })))
    } catch (cause) {
      if (!request.signal.aborted && open.value) childError.value = apiErrorMessage(cause, '无法读取下级部门')
      reject()
    } finally { if (activeChild === request) activeChild = undefined }
  },
}

function stopRequests(): void {
  active?.abort()
  activeChild?.abort()
  activeChild = undefined
  childError.value = ''
}

function remember(items: DirectoryEntry[]): void {
  for (const item of items) names.value.set(item.id, item.name)
}

const directoryIdentity = [
  () => auth.session?.operator?.userId ?? auth.session?.user.userId,
  () => auth.session?.csrfToken,
  () => auth.isAdmin,
] as const

watch(directoryIdentity,
  () => {
    stopRequests()
    open.value = false
    names.value.clear()
  }, { flush: 'sync' })

watch([ids, ...directoryIdentity],
  ([values, , , admin], _previous, onCleanup) => {
    if (!admin || props.employeeLookup) return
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

async function requestEntries(): Promise<void> {
  const lookup = query.value.trim()
  if (props.kind === 'employee' && !lookup) return
  active?.abort()
  const request = new AbortController()
  active = request
  busy.value = true
  error.value = ''
  searched.value = false
  entries.value = []
  try {
    const results = props.kind === 'department'
      ? await listAdminDepartments(currentParent.value, request.signal)
      : await (props.employeeLookup ?? searchAdminEmployees)(lookup, request.signal)
    if (!request.signal.aborted && open.value) {
      const parentIds = new Set(['1', ...ancestors.value.map(value => value.id)])
      entries.value = props.kind === 'department'
        ? results.filter(entry => !parentIds.has(entry.id)) : results
      remember(entries.value)
      searched.value = true
    }
  } catch (cause) {
    if (!request.signal.aborted) error.value = apiErrorMessage(cause, `无法读取${noun.value}，请重试`)
  } finally {
    if (active === request) {
      active = undefined
      busy.value = false
    }
  }
}

function clearSearch(): void {
  active?.abort()
  entries.value = []
  searched.value = false
  error.value = ''
}

function start(): void {
  if (props.disabled || props.readOnly) return
  chosen.value = [...ids.value]
  ancestors.value = []
  query.value = ''
  clearSearch()
  open.value = true
  if (props.kind === 'department') void requestEntries()
}

function navigate(next: DirectoryEntry[]): void {
  ancestors.value = next
  void requestEntries()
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

function useEnteredEmployeeId(): void {
  const id = query.value.trim()
  if (!id || props.disabled) return
  ids.value = [id]
  open.value = false
}

watch(open, value => { if (!value) stopRequests() })
watch(() => props.disabled, value => { if (value) open.value = false })
onBeforeUnmount(stopRequests)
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
        {{ names.get(id) ?? id }}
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
    <el-dialog
      v-if="!readOnly"
      v-model="open"
      :title="`选择${noun}`"
      :width="cascadeDepartments ? 'min(680px, calc(100vw - 32px))' : 'min(520px, calc(100vw - 32px))'"
      :class="{ 'settings-dialog--mobile': mobile }"
      append-to-body
    >
      <div
        v-if="kind === 'employee'"
        class="directory-search"
      >
        <el-input
          v-model="query"
          aria-label="员工姓名或 userId"
          placeholder="输入员工姓名或 userId"
          maxlength="128"
          @input="clearSearch"
          @keyup.enter="requestEntries"
        />
        <el-button
          type="primary"
          :disabled="!query.trim()"
          :loading="busy"
          @click="requestEntries"
        >
          搜索
        </el-button>
      </div>
      <nav
        v-else-if="!cascadeDepartments"
        class="directory-breadcrumbs"
        aria-label="部门路径"
      >
        <el-button
          v-if="ancestors.length"
          link
          aria-label="上一级部门"
          @click="navigate(ancestors.slice(0, -1))"
        >
          ‹ 上一级
        </el-button>
        <el-button
          link
          :disabled="!ancestors.length"
          @click="navigate([])"
        >
          组织架构
        </el-button>
        <el-button
          v-for="(item, index) in ancestors"
          :key="item.id"
          link
          :disabled="index === ancestors.length - 1"
          @click="navigate(ancestors.slice(0, index + 1))"
        >
          {{ item.name }}
        </el-button>
      </nav>
      <ActionableAlert
        v-if="error"
        :message="error"
        omit-retry-hint
        class="directory-error"
      >
        <template
          v-if="kind === 'department'"
          #actions
        >
          <el-button
            link
            type="primary"
            @click="requestEntries"
          >
            重试
          </el-button>
        </template>
      </ActionableAlert>
      <p
        v-else-if="busy || (searched && !entries.length)"
        role="status"
      >
        {{ busy ? (employeeLookup ? '正在查找员工…' : '正在读取通讯录…') : `没有可选的${noun}` }}
      </p>
      <div v-else-if="cascadeDepartments && open && entries.length">
        <el-cascader-panel
          :options="rootDepartments"
          :props="cascadeOptions"
          class="directory-cascader"
          aria-label="级联多选部门"
        >
          <template #default="{ data }">
            <el-checkbox
              :model-value="chosen.includes(String(data.value))"
              :disabled="chosen.length >= limit && !chosen.includes(String(data.value))"
              :aria-label="`选择${data.label}`"
              @click.stop
              @change="toggle(String(data.value))"
            />
            <span class="directory-cascade-label">{{ data.label }}</span>
          </template>
        </el-cascader-panel>
        <ActionableAlert
          v-if="childError"
          :message="childError"
          omit-retry-hint
          class="directory-error"
        >
          <span class="directory-retry-help">再次点开该部门可重试。</span>
        </ActionableAlert>
      </div>
      <ul
        v-else-if="entries.length && !cascadeDepartments"
        class="directory-choices"
      >
        <li
          v-for="entry in entries"
          :key="entry.id"
        >
          <label>
            <input
              type="checkbox"
              :checked="chosen.includes(entry.id)"
              :disabled="limit > 1 && chosen.length >= limit && !chosen.includes(entry.id)"
              @change="toggle(entry.id)"
            >
            <span class="directory-choice-text">
              <span>{{ entry.name }}</span>
              <template v-if="kind === 'employee'">
                <small v-if="entry.departmentNames?.length">{{ entry.departmentNames.join('、') }}</small>
                <small>{{ entry.id }}</small>
              </template>
            </span>
          </label>
          <el-button
            v-if="kind === 'department'"
            link
            type="primary"
            :aria-label="`查看${entry.name}的下级部门`"
            @click="navigate([...ancestors, entry])"
          >
            <span aria-hidden="true">›</span>
          </el-button>
        </li>
      </ul>
      <el-button
        v-if="employeeLookup && query.trim() && !entries.some(entry => entry.id === query.trim())"
        class="directory-direct-id"
        type="primary"
        link
        @click="useEnteredEmployeeId"
      >
        用输入的 userId 筛选
      </el-button>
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
          {{ names.get(id) ?? id }}
        </el-tag>
      </div>
      <template #footer>
        <span class="directory-count">已选 {{ chosen.length }} 项</span>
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
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.directory-grant-field { width: 100%; }
.directory-grant-list, .directory-breadcrumbs { display: flex; flex-wrap: wrap; gap: 6px; }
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
  font-size: 13px;
}
.directory-grant-field--inline .directory-grant-list .el-tag { max-width: 100%; height: auto; min-height: 24px; white-space: normal; }
.directory-grant-field--inline .directory-grant-list :deep(.el-tag__content) { min-width: 0; overflow-wrap: anywhere; }
.directory-grant-field--inline.directory-grant-field--mobile > .el-button { min-height: 44px; }
.directory-employee-tag { max-width: 100%; height: auto; min-height: 24px; white-space: normal; }
.directory-employee-tag :deep(.el-tag__content) { min-width: 0; overflow-wrap: anywhere; }
.directory-employee-id { margin-inline-start: 6px; color: var(--el-text-color-secondary); }
.directory-search { display: flex; gap: 8px; }
.directory-direct-id { margin-top: 8px; }
.directory-choices { list-style: none; margin: 12px 0 0; padding: 0; max-height: 45vh; overflow-y: auto; }
.directory-choices li { display: flex; justify-content: space-between; gap: 8px; align-items: center; padding: 6px 0; }
.directory-choices label { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; cursor: pointer; }
.directory-choice-text { display: grid; min-width: 0; overflow-wrap: anywhere; }
.directory-choices small, .directory-count { color: var(--el-text-color-secondary); }
.directory-count { margin-right: 10px; }
.directory-cascader { max-width: 100%; overflow-x: auto; }
.directory-cascade-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; padding-inline: 6px; }
.directory-picked { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
.directory-error { margin-top: 8px; }
.directory-retry-help { display: block; margin-top: 4px; }
</style>
