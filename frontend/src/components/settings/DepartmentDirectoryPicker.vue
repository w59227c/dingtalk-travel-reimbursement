<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { CascaderProps } from 'element-plus'

import { apiErrorMessage, withRequestId } from '@/api/errors'
import { getAdminDepartmentDirectory, syncAdminDepartmentDirectory } from '@/api/settings'
import { useDepartmentDirectoryStore } from '@/stores/departmentDirectory'
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'

const props = defineProps<{ chosen: string[]; limit: number; mobile?: boolean }>()
const emit = defineEmits<{ toggle: [id: string] }>()
const directory = useDepartmentDirectoryStore()
const rootId = '1'
const query = ref('')
const trail = ref<string[]>([])
const loading = ref(true)
const syncing = ref(false)
const error = ref('')
let controller: AbortController | undefined
let poll: ReturnType<typeof setTimeout> | undefined

interface DepartmentNode {
  value: string
  label: string
  path: string
  children: DepartmentNode[]
}

const tree = computed(() => {
  const root: DepartmentNode = { value: rootId, label: '', path: '', children: [] }
  const nodes = new Map([[rootId, root]])
  // The backend lists parents before their children.
  for (const row of directory.snapshot?.items ?? []) {
    const parent = nodes.get(row.parentId)
    if (!parent) continue
    const path = parent.path ? `${parent.path} / ${row.name}` : row.name
    const node = { value: row.id, label: row.name, path, children: [] }
    nodes.set(row.id, node)
    parent.children.push(node)
  }
  return { root, nodes }
})

const ancestors = computed(() => {
  const path: DepartmentNode[] = []
  let parent = tree.value.root
  for (const id of trail.value) {
    const node = parent.children.find(item => item.value === id)
    if (!node?.children.length) break
    path.push(node)
    parent = node
  }
  return path
})
const browseRows = computed(() => (ancestors.value.at(-1) ?? tree.value.root).children)
const searchRows = computed(() => {
  const keyword = query.value.trim().toLocaleLowerCase()
  return keyword ? [...tree.value.nodes.values()].filter(node => node.path.toLocaleLowerCase().includes(keyword)) : []
})

const cascadeOptions: CascaderProps = {
  checkStrictly: true,
  showPrefix: false,
  checkOnClickNode: false,
  checkOnClickLeaf: false,
}

function canToggle(id: string): boolean {
  return props.limit === 1 || props.chosen.includes(id) || props.chosen.length < props.limit
}

async function read(action: 'open' | 'poll' | 'sync'): Promise<void> {
  clearTimeout(poll)
  controller?.abort()
  const request = new AbortController()
  const generation = directory.generation
  const current = () => !request.signal.aborted && directory.generation === generation
  controller = request
  if (action === 'sync') syncing.value = true
  try {
    let status = action === 'sync'
      ? await syncAdminDepartmentDirectory(false, request.signal)
      : await getAdminDepartmentDirectory(request.signal)
    if (!current()) return
    if (action === 'open' && status.items === null && !status.syncing && !status.error) {
      syncing.value = true
      status = await syncAdminDepartmentDirectory(true, request.signal)
    }
    if (!current()) return
    directory.updateSnapshot(status)
    trail.value = ancestors.value.map(node => node.value)
    syncing.value = status.syncing
    if (status.error) {
      const message = status.items === null ? status.error : `${status.error.replace(/，请重试$/, '')}，仍可使用上一次同步的部门目录`
      error.value = withRequestId(message, status.requestId)
    } else if (!status.syncing) error.value = ''
    if (status.syncing) poll = setTimeout(() => void read('poll'), 1_500)
  } catch (cause) {
    if (current()) {
      error.value = apiErrorMessage(cause, action === 'sync' ? '暂时无法同步部门' : '暂时无法读取部门目录')
      syncing.value = false
    }
  } finally {
    if (current()) loading.value = false
  }
}

onMounted(() => void read('open'))
onBeforeUnmount(() => { clearTimeout(poll); controller?.abort() })
</script>

<template>
  <div class="department-picker">
    <div class="settings-picker-toolbar">
      <el-input
        v-model="query"
        aria-label="搜索部门名称或路径"
        placeholder="搜索部门名称或路径"
        :disabled="!directory.snapshot?.items?.length"
        maxlength="128"
        clearable
      />
      <PendingActionButton
        :disabled="loading"
        :busy="syncing"
        @click="read('sync')"
      >
        {{ syncing ? '同步中' : '同步部门' }}
      </PendingActionButton>
    </div>
    <div class="department-picker-results">
      <div class="department-picker-directory">
        <p
          v-if="(syncing || loading) && !directory.snapshot?.items?.length"
          class="department-picker-status"
          role="status"
        >
          {{ syncing ? '正在同步部门…' : '正在读取部门目录…' }}
        </p>
        <p
          v-if="!loading && !syncing && !error && !directory.snapshot?.items?.length"
          class="department-picker-status"
          role="status"
        >
          暂无可选部门
        </p>
        <template v-if="directory.snapshot?.items?.length">
          <p
            v-if="query.trim() && !searchRows.length"
            class="department-picker-status"
            role="status"
          >
            未找到匹配的部门
          </p>
          <el-cascader-panel
            v-else-if="!mobile && !query.trim()"
            :options="tree.root.children"
            :props="cascadeOptions"
            class="department-cascader"
            aria-label="级联多选部门"
          >
            <template #default="{ data }">
              <el-checkbox
                :model-value="chosen.includes(data.value)"
                :disabled="!canToggle(data.value)"
                :aria-label="`选择${data.label}`"
                @click.stop
                @change="emit('toggle', data.value)"
              />
              <span
                class="department-cascade-label"
                :title="data.label"
              >{{ data.label }}</span>
            </template>
          </el-cascader-panel>
          <template v-else>
            <nav
              v-if="!query.trim()"
              class="department-breadcrumbs"
              aria-label="部门路径"
            >
              <el-button
                v-if="ancestors.length"
                link
                aria-label="上一级部门"
                @click="trail = ancestors.slice(0, -1).map(node => node.value)"
              >
                ‹ 上一级
              </el-button>
              <span>{{ ancestors.at(-1)?.label ?? '组织架构' }}</span>
            </nav>
            <ul class="department-choices">
              <li
                v-for="node in query.trim() ? searchRows : browseRows"
                :key="node.value"
              >
                <label>
                  <input
                    type="checkbox"
                    :checked="chosen.includes(node.value)"
                    :disabled="!canToggle(node.value)"
                    @change="emit('toggle', node.value)"
                  >
                  <span>{{ query.trim() ? node.path : node.label }}</span>
                </label>
                <el-button
                  v-if="!query.trim() && node.children.length"
                  link
                  type="primary"
                  :aria-label="`查看${node.label}的下级部门`"
                  @click="trail = [...ancestors.map(parent => parent.value), node.value]"
                >
                  <span aria-hidden="true">›</span>
                </el-button>
              </li>
            </ul>
          </template>
        </template>
      </div>
      <div
        v-if="error"
        class="settings-picker-feedback"
        role="region"
        tabindex="0"
        aria-label="部门同步结果"
      >
        <ActionableAlert
          :message="error"
          omit-retry-hint
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.department-picker { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; gap: 10px; }
.department-picker-results { display: flex; flex-direction: column; gap: 8px; }
.department-picker-directory { display: flex; flex-direction: column; max-height: min(220px, 40dvh); }
.department-picker-directory:has(> .department-cascader) { display: block; height: min(220px, 40dvh); }
.department-picker-status { margin: 0; color: var(--el-text-color-secondary); }
.department-cascader { height: 100%; max-width: 100%; overflow-x: auto; }
.department-cascader :deep(.el-cascader-menu) { height: 100%; }
.department-cascader :deep(.el-cascader-menu__wrap) { height: 100%; }
.department-cascade-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; padding-inline: 6px; }
.department-breadcrumbs { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: 6px; overflow-wrap: anywhere; }
.department-choices { min-height: 0; overflow: auto; list-style: none; margin: 0; padding: 0; }
.department-choices li { display: flex; justify-content: space-between; align-items: stretch; gap: 8px; }
.department-choices li + li { border-top: 1px solid var(--el-border-color-lighter); }
.department-choices label { display: flex; flex: 1; min-width: 0; min-height: 44px; align-items: center; gap: 8px; padding-block: 6px; cursor: pointer; }
.department-choices label span { min-width: 0; overflow-wrap: anywhere; }
.department-choices input { flex: none; }
.department-choices button { min-width: 44px; min-height: 44px; align-self: center; }
</style>
