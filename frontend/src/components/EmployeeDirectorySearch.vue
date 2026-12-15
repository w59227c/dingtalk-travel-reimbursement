<script setup lang="ts" generic="Employee">
import type { InputInstance } from 'element-plus'
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { apiErrorMessage } from '@/api/errors'
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import { keepActionVisible } from '@/utils/visibleAction'

const props = defineProps<{
  open: boolean
  search: (query: string, signal: AbortSignal) => Promise<Employee[] | { items: Employee[]; warning?: string }>
  picker?: boolean
  busy?: boolean
  selectionError?: string
  help?: string
  formatSearchError?: (error: unknown) => string
}>()
const emit = defineEmits<{ 'search-start': [] }>()

const query = ref('')
const searchInput = ref<InputInstance>()
const loading = ref(false)
const searched = ref(false)
const error = ref('')
const warning = ref('')
const matches = shallowRef<Employee[]>([])
let pendingSearch: AbortController | undefined

function stopSearch(): void {
  pendingSearch?.abort()
  pendingSearch = undefined
  loading.value = false
}

function resetResults(): void {
  stopSearch()
  matches.value = []
  searched.value = false
  error.value = ''
  warning.value = ''
}

watch(() => props.open, (visible) => {
  if (!visible && props.picker) return stopSearch()
  query.value = ''
  resetResults()
}, { flush: 'sync' })
onBeforeUnmount(stopSearch)

async function lookup(event?: Event): Promise<void> {
  const trigger = event?.currentTarget
  const text = query.value.trim()
  if (!props.open || !text || props.busy || loading.value) return
  const keepRetryVisible = keepActionVisible(event, '.el-dialog__body')
  const request = new AbortController()
  pendingSearch = request
  emit('search-start')
  loading.value = true
  try {
    const result = await props.search(text, request.signal)
    if (pendingSearch === request && props.open) {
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
    if (pendingSearch === request && props.open) {
      error.value = props.formatSearchError?.(cause) ?? apiErrorMessage(cause, props.picker ? '暂时无法查找员工，请重试' : '员工查询失败，请重试')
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
</script>

<template>
  <component
    :is="picker ? 'div' : 'form'"
    :class="picker ? 'employee-picker-search' : 'employee-search'"
    @submit.prevent="lookup"
  >
    <el-input
      ref="searchInput"
      v-model="query"
      aria-label="员工姓名或 userId"
      placeholder="输入员工姓名或 userId"
      maxlength="128"
      :disabled="!picker && busy"
      :class="{ 'employee-picker-search-input': picker }"
      @keyup.enter="picker && lookup($event)"
      @input="resetResults"
    />
    <PendingActionButton
      :native-type="picker ? 'button' : 'submit'"
      type="primary"
      :disabled="!query.trim() || busy"
      :busy="loading"
      @click="picker && lookup($event)"
    >
      搜索
    </PendingActionButton>
  </component>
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
    <slot
      :matches="matches"
      :stop-search="stopSearch"
    />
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
      class="field-help"
      :class="{ 'employee-search-status': !picker }"
      role="status"
    >
      {{ loading ? (matches.length ? '上次查询 · 更新中' : '正在查找员工…') : picker ? '没有匹配的员工' : '未找到可选择的员工' }}
    </p>
    <p
      v-if="error && matches.length"
      class="field-help"
      :class="{ 'employee-search-status': !picker }"
    >
      上次查询
    </p>
  </div>
</template>

<style scoped>
.employee-search, .employee-picker-search { display: flex; gap: 8px; }
.employee-search .el-button, .employee-picker-search .el-button { flex: 0 0 88px; }
.employee-search-help, .employee-search-status { color: var(--el-text-color-secondary); margin: 8px 0 0; }
</style>
