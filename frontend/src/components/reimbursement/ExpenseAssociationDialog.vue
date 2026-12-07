<script setup lang="ts">
import { computed, ref, watch } from 'vue'

const props = defineProps<{
  fileName: string
  options: { id: string; description: string; category: string; date: string; amount: string }[]
  disabled: boolean
  appendTo?: HTMLElement
}>()
const emit = defineEmits<{ select: [id: string]; closeAutoFocus: []; closed: [] }>()
const visible = defineModel<boolean>({ required: true })
const search = ref('')
const list = ref<HTMLElement>()
const visibleOptions = computed(() => {
  const terms = search.value.normalize('NFKC').trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return props.options
  return props.options.filter(option => {
    const text = `${option.description} ${option.category} ${option.date} ¥${option.amount}`.normalize('NFKC').toLowerCase()
    return terms.every(term => text.includes(term))
  })
})
watch(visible, (value) => {
  if (!value) return
  search.value = ''
  if (list.value) list.value.scrollTop = 0
})
watch(search, () => { if (list.value) list.value.scrollTop = 0 })
</script>

<template>
  <el-dialog
    v-model="visible"
    class="material-association-dialog material-association-dialog--mobile expense-association-dialog"
    body-class="material-association-body"
    title="关联费用"
    width="min(560px, calc(100% - 24px))"
    top="max(12px, (100dvh - 560px) / 2)"
    :append-to="appendTo"
    @close-auto-focus="emit('closeAutoFocus')"
    @closed="emit('closed')"
  >
    <p
      class="expense-association-file"
      :title="fileName"
    >
      {{ fileName }}
    </p>
    <el-input
      v-model="search"
      class="expense-association-search"
      clearable
      aria-label="搜索费用"
      placeholder="搜索说明、金额、日期或类别"
    />
    <div
      v-if="visibleOptions.length"
      ref="list"
      class="expense-association-list"
      role="group"
      aria-label="可关联费用"
    >
      <button
        v-for="option in visibleOptions"
        :key="option.id"
        type="button"
        class="expense-association-option"
        :disabled="disabled"
        @click="emit('select', option.id)"
      >
        <strong>{{ option.description || '说明待补充' }}</strong>
        <b>{{ option.amount ? `¥${option.amount}` : '金额待补充' }}</b>
        <small>{{ option.category }}{{ option.date ? ` · ${option.date}` : '' }}</small>
      </button>
    </div>
    <p
      v-else
      class="field-help"
      role="status"
    >
      {{ options.length ? '未找到匹配的费用' : '暂无可关联费用' }}
    </p>
    <template #footer>
      <div class="material-association-footer expense-association-footer">
        <div>
          <el-button @click="visible = false">
            取消
          </el-button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.expense-association-file {
  display: -webkit-box;
  flex: none;
  margin: 0 0 8px;
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
  overflow: hidden;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.expense-association-search { flex: none; }
.expense-association-list {
  min-height: 0;
  margin-top: 8px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  overflow: auto;
  overscroll-behavior: contain;
}
.expense-association-option {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 2px 8px;
  width: 100%;
  min-height: 44px;
  padding: 10px;
  border: 0;
  background: var(--el-bg-color);
  color: var(--el-text-color-primary);
  font: inherit;
  text-align: start;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.expense-association-option + .expense-association-option { border-top: 1px solid var(--el-border-color-lighter); }
.expense-association-option:not(:disabled):is(:hover, :focus-visible) { background: var(--el-color-primary-light-9); }
.expense-association-option:focus-visible { outline-offset: -2px; }
.expense-association-option b { color: var(--expense-amount-color); text-align: end; }
.expense-association-option small { grid-column: 1 / -1; color: var(--expense-supporting-text-color); }
.expense-association-option:disabled { cursor: not-allowed; opacity: .65; }
.expense-association-footer { display: flex; justify-content: flex-end; }
</style>
