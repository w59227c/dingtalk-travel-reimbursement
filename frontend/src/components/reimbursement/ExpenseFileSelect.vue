<script setup lang="ts">
import { ArrowDown, Close } from '@element-plus/icons-vue'
import type { PopoverInstance } from 'element-plus'
import { computed, nextTick, ref, shallowRef, useId, watch } from 'vue'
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
const visibleSelectionLimit = 5
const expanded = ref(false)
const search = ref('')
const panelId = useId()
const trigger = ref<HTMLButtonElement>()
const control = ref<HTMLDivElement>()
const popover = ref<PopoverInstance>()
const panel = ref<HTMLDivElement>()
const searchInput = ref<{ input?: HTMLInputElement }>()
const popupHost = shallowRef<HTMLElement>()
const popupWidth = ref(320)
let focusOnOpen = false
const selectedFiles = computed(() => selection.value.length > visibleSelectionLimit ? []
  : selection.value.map(id => ({
    id, name: props.options.find(({ file }) => file.id === id)?.file.name ?? '文件不可用',
  })))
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

async function removeSelection(event: MouseEvent, id: string): Promise<void> {
  const focused = document.activeElement === event.currentTarget
  selection.value = selection.value.filter(selected => selected !== id)
  if (!focused) return
  await nextTick()
  if (document.activeElement === document.body) trigger.value?.focus({ preventScroll: true })
}

watch(control, (element, _, onCleanup) => {
  if (!element) return
  popupHost.value = element.closest<HTMLElement>('.el-dialog') ?? undefined
  const updatePopup = () => {
    const width = element.getBoundingClientRect().width
    if (width) popupWidth.value = width
    if (expanded.value) void popover.value?.popperRef?.popperInstanceRef?.update()
  }
  updatePopup()
  if (typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(updatePopup)
  observer.observe(element)
  onCleanup(() => observer.disconnect())
}, { flush: 'post' })

function closeOnOutsideClick(event: MouseEvent): void {
  if (props.previewOpen || !(event.target instanceof Node)) return
  if (control.value?.contains(event.target) || panel.value?.contains(event.target)) return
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
  <div
    class="expense-file-select"
    :class="{ 'expense-file-select--mobile': mobile }"
  >
    <div
      ref="control"
      class="expense-file-select__control"
      @keydown.esc="closeFromList"
    >
      <button
        ref="trigger"
        type="button"
        class="expense-file-select__trigger"
        :aria-label="label"
        :aria-expanded="expanded"
        :aria-controls="panelId"
        :disabled="disabled"
        @click="togglePicker"
      >
        <template v-if="!selectedFiles.length">
          <span
            v-if="selection.length"
            class="expense-file-selection-tag"
          >已选 {{ selection.length }} 份</span>
          <span
            v-else
            class="expense-file-select__placeholder"
          >{{ placeholder }}</span>
        </template>
        <ArrowDown
          class="expense-file-select__arrow"
          aria-hidden="true"
          focusable="false"
        />
      </button>
      <ul
        v-if="selectedFiles.length"
        class="expense-file-select__selected"
        aria-label="已选文件"
      >
        <li
          v-for="file in selectedFiles"
          :key="file.id"
          class="expense-file-selection-tag"
        >
          <span>{{ file.name }}</span>
          <button
            type="button"
            class="expense-file-select__remove"
            :aria-label="`取消选择 ${file.name}`"
            :disabled="disabled"
            title="取消选择"
            @click="removeSelection($event, file.id)"
          >
            <Close
              aria-hidden="true"
              focusable="false"
            />
          </button>
        </li>
      </ul>
    </div>
    <el-popover
      ref="popover"
      :visible="expanded"
      role="group"
      virtual-triggering
      :virtual-ref="control"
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
.expense-file-select__control {
  position: relative;
  min-height: 32px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--el-border-radius-base);
  background: var(--el-fill-color-blank);
}
.expense-file-select__control:hover:has(.expense-file-select__trigger:enabled) { border-color: var(--el-border-color-hover); }
.expense-file-select__control:has(.expense-file-select__trigger:enabled[aria-expanded='true']) { border-color: var(--el-color-primary); }
.expense-file-select__control:has(.expense-file-select__trigger:disabled) {
  background: var(--el-disabled-bg-color);
  border-color: var(--el-disabled-border-color);
}
.expense-file-select__trigger {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 11px;
  border: 0;
  border-radius: inherit;
  background: transparent;
  color: var(--el-text-color-regular);
  font: inherit;
  line-height: 1.5;
  text-align: start;
  cursor: pointer;
}
.expense-file-select__trigger:focus-visible { outline: 2px solid var(--expense-info-text-color); outline-offset: 2px; }
.expense-file-select__trigger:disabled { color: var(--el-disabled-text-color); cursor: not-allowed; }
.expense-file-select__placeholder { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.expense-file-select__selected {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 3px 34px 3px 7px;
  margin: 0;
  list-style: none;
  pointer-events: none;
}
.expense-file-selection-tag {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 1px 7px;
  border-radius: 4px;
  background: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
  font-size: var(--expense-font-size-meta);
  line-height: 1.45;
}
.expense-file-select__selected .expense-file-selection-tag { min-width: 0; padding-inline-end: 0; }
.expense-file-selection-tag > span { min-width: 0; overflow-wrap: anywhere; }
.expense-file-select__remove {
  display: grid;
  flex: none;
  width: 24px;
  min-height: 22px;
  padding: 0;
  place-items: center;
  border: 0;
  border-radius: 4px;
  background: none;
  color: var(--el-text-color-secondary);
  cursor: pointer;
  pointer-events: auto;
}
.expense-file-select__remove:enabled:hover { background: var(--el-fill-color); color: var(--el-text-color-primary); }
.expense-file-select__remove:focus-visible { outline-offset: -2px; }
.expense-file-select__remove:disabled { color: var(--el-disabled-text-color); cursor: not-allowed; }
.expense-file-select__remove svg { width: 14px; height: 14px; }
.expense-file-select--mobile .expense-file-select__remove { width: 44px; min-height: 44px; }
.expense-file-select__placeholder,
.expense-file-select__arrow { color: var(--el-text-color-placeholder); }
.expense-file-select__arrow { width: 14px; height: 14px; flex: none; margin-inline-start: auto; }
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
.expense-file-select__size { color: var(--el-text-color-secondary); font-size: var(--expense-font-size-meta); }
.expense-file-select__size { white-space: nowrap; }
.expense-file-select__row > :deep(.material-selection-row__preview) { min-width: 36px; }
.expense-file-select__empty { margin: 0; padding: 8px; color: var(--el-text-color-secondary); text-align: center; }
</style>
