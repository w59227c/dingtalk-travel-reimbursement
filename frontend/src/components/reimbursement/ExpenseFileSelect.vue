<script setup lang="ts">
import { ArrowDown } from '@element-plus/icons-vue'
import { computed, ref, shallowRef, useId, watch } from 'vue'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import MaterialSelectionRow from './MaterialSelectionRow.vue'

const props = defineProps<{
  label: string
  placeholder: string
  searchPlaceholder: string
  options: readonly {
    file: ReimbursementDraftFile
    searchText?: string
    fileSize?: string
    summary?: string
    route?: string
    matchedTripSummary?: string
    association?: string
    recommended?: boolean
  }[]
  multipleLimit?: number
  disabled?: boolean
  previewLoading?: boolean
  previewOpen?: boolean
  mobile?: boolean
}>()
const emit = defineEmits<{ preview: [file: ReimbursementDraftFile] }>()
const selection = defineModel<string[]>({ required: true })
const expanded = ref(false)
const search = ref('')
const panelId = useId()
const trigger = ref<HTMLButtonElement>()
const panel = ref<HTMLDivElement>()
const searchInput = ref<{ input?: HTMLInputElement }>()
const popupHost = shallowRef<HTMLElement>()
const popupWidth = ref(320)
let focusOnOpen = false
const singleFile = computed(() => selection.value.length === 1
  ? props.options.find(({ file }) => file.id === selection.value[0])?.file.name : undefined)
const visibleOptions = computed(() => {
  const query = search.value.trim().toLowerCase()
  return props.options.filter(option => !query || (option.searchText ?? option.file.name).toLowerCase().includes(query))
})

function focusSearch(): void {
  if (expanded.value && focusOnOpen) searchInput.value?.input?.focus({ preventScroll: true })
}

function togglePicker(event: MouseEvent): void {
  // Keyboard and assistive technology activate the native button without a click count.
  focusOnOpen = !props.mobile || event.detail === 0
  expanded.value = !expanded.value
}

watch(trigger, (button, _, onCleanup) => {
  if (!button) return
  popupHost.value = button.closest<HTMLElement>('.el-dialog') ?? undefined
  const updateWidth = () => {
    const width = button.getBoundingClientRect().width
    if (width) popupWidth.value = width
  }
  updateWidth()
  if (typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(updateWidth)
  observer.observe(button)
  onCleanup(() => observer.disconnect())
}, { flush: 'post' })

function closeOnOutsideClick(event: MouseEvent): void {
  if (props.previewOpen || !(event.target instanceof Node)) return
  if (trigger.value?.contains(event.target) || panel.value?.contains(event.target)) return
  expanded.value = false
}

watch(expanded, (open, _, onCleanup) => {
  if (!open) return
  search.value = ''
  document.addEventListener('click', closeOnOutsideClick, true)
  onCleanup(() => document.removeEventListener('click', closeOnOutsideClick, true))
})

function closePicker(): void {
  expanded.value = false
  trigger.value?.focus({ preventScroll: true })
}

function closeFromList(event: KeyboardEvent): void {
  if (!expanded.value) return
  event.stopPropagation()
  closePicker()
}

watch(() => props.disabled, disabled => {
  if (disabled) expanded.value = false
})
</script>

<template>
  <div class="expense-file-select">
    <button
      ref="trigger"
      type="button"
      class="expense-file-select__trigger"
      :aria-label="label"
      :aria-expanded="expanded"
      :aria-controls="panelId"
      :disabled="disabled"
      @click="togglePicker"
      @keydown.esc="closeFromList"
    >
      <span
        v-if="selection.length"
        class="expense-file-selection-tag"
        :title="singleFile"
      >
        {{ singleFile || `已选 ${selection.length} 份` }}
      </span>
      <span
        v-else
        class="expense-file-select__placeholder"
      >{{ placeholder }}</span>
      <ArrowDown
        class="expense-file-select__arrow"
        aria-hidden="true"
        focusable="false"
      />
    </button>
    <el-popover
      :visible="expanded"
      role="group"
      virtual-triggering
      :virtual-ref="trigger"
      placement="bottom-start"
      :append-to="popupHost"
      :width="popupWidth"
      :offset="4"
      :show-arrow="false"
      :disabled="disabled"
      :popper-style="{ padding: '0', minWidth: '0', maxWidth: 'calc(100vw - 16px)' }"
      @after-enter="focusSearch"
    >
      <div
        :id="panelId"
        ref="panel"
        class="expense-file-select__panel"
        @keydown.esc="closeFromList"
      >
        <div class="expense-file-select__search">
          <el-input
            ref="searchInput"
            v-model="search"
            clearable
            :placeholder="searchPlaceholder"
            :aria-label="`搜索${label}`"
          />
          <el-button
            v-if="selection.length"
            type="primary"
            link
            @click="selection = []"
          >
            清空
          </el-button>
        </div>
        <el-checkbox-group
          v-model="selection"
          :max="multipleLimit"
          :disabled="disabled"
          class="expense-file-select__list"
          :aria-label="label"
        >
          <MaterialSelectionRow
            v-for="option in visibleOptions"
            :key="option.file.id"
            :file="option.file"
            :mobile="mobile"
            :preview-loading="previewLoading"
            class="expense-file-select__row"
            @preview="emit('preview', $event)"
          >
            <span class="expense-file-select__heading">
              <span class="expense-file-select__name">{{ option.file.name }}</span>
              <span
                v-if="option.fileSize"
                class="expense-file-select__size"
              >{{ option.fileSize }}</span>
            </span>
            <span
              v-if="option.summary"
              class="expense-file-select__details"
            >
              {{ option.summary }}<template v-if="option.recommended"> · 推荐</template>
            </span>
            <span
              v-if="option.route"
              class="expense-file-select__details"
            >{{ option.route }}</span>
            <span
              v-if="option.matchedTripSummary"
              class="expense-file-select__details"
            >{{ option.matchedTripSummary }}</span>
            <span
              v-if="option.association"
              class="expense-file-select__details"
            >{{ option.association }}</span>
          </MaterialSelectionRow>
          <p
            v-if="!visibleOptions.length"
            class="expense-file-select__empty"
          >
            未找到匹配的文件
          </p>
        </el-checkbox-group>
        <p
          v-if="multipleLimit !== undefined && selection.length >= multipleLimit"
          class="field-help expense-file-select__limit"
          role="status"
        >
          已选满 {{ multipleLimit }} 份。取消勾选后可改选。
        </p>
      </div>
    </el-popover>
  </div>
</template>

<style scoped>
.expense-file-select__limit { margin: 0; padding: 6px 10px; }
.expense-file-select { width: 100%; min-width: 0; }
.expense-file-select__trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  padding: 4px 11px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--el-border-radius-base);
  background: var(--el-fill-color-blank);
  color: var(--el-text-color-regular);
  font: inherit;
  line-height: 1.5;
  text-align: start;
  cursor: pointer;
}
.expense-file-select__trigger:hover { border-color: var(--el-border-color-hover); }
.expense-file-select__trigger[aria-expanded='true'] { border-color: var(--el-color-primary); }
.expense-file-select__trigger:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
.expense-file-select__trigger:disabled { background: var(--el-fill-color-light); cursor: not-allowed; }
.expense-file-selection-tag,
.expense-file-select__placeholder { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.expense-file-selection-tag { padding: 1px 7px; border-radius: 4px; background: var(--el-fill-color-light); color: var(--el-text-color-secondary); font-size: 12px; }
.expense-file-select__placeholder,
.expense-file-select__arrow { color: var(--el-text-color-placeholder); }
.expense-file-select__arrow { width: 14px; height: 14px; flex: none; }
.expense-file-select__trigger[aria-expanded='true'] .expense-file-select__arrow { transform: rotate(180deg); }
.expense-file-select__panel { min-width: 0; }
.expense-file-select__search { display: flex; align-items: center; gap: 8px; padding: 8px; }
.expense-file-select__list { max-height: min(224px, 42dvh); overflow: auto; overscroll-behavior: contain; }
.expense-file-select__row { padding: 0 10px; border-top: 1px solid var(--el-border-color-lighter); }
.expense-file-select__row > :deep(.material-selection-row__checkbox) { padding: 6px 0; }
.expense-file-select__row :deep(.el-checkbox__label) { gap: 2px; line-height: 1.45; }
.expense-file-select__name,
.expense-file-select__details { overflow-wrap: anywhere; }
.expense-file-select__heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; }
.expense-file-select__name { min-width: 0; color: var(--el-text-color-primary); }
.expense-file-select__details,
.expense-file-select__size { color: var(--el-text-color-secondary); font-size: 12px; }
.expense-file-select__size { white-space: nowrap; }
.expense-file-select__row > :deep(.material-selection-row__preview) { min-width: 36px; }
.expense-file-select__empty { margin: 0; padding: 8px; color: var(--el-text-color-secondary); text-align: center; }
</style>
