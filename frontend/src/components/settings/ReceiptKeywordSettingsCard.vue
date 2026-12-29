<script setup lang="ts">
import SettingsLoadError from './SettingsLoadError.vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import { Close } from '@element-plus/icons-vue'
import { ElMessageBox } from 'element-plus'
import { shortNotice } from '@/utils/shortNotice'
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'

import { apiErrorCode, apiErrorMessage, withApiErrorRequestId } from '@/api/errors'
import { getExpenseCategories } from '@/api/expenses'
import {
  createReceiptKeyword,
  deleteReceiptKeyword,
  listReceiptKeywords,
  updateReceiptKeyword,
} from '@/api/receiptKeywords'
import type { ReceiptKeywordMapping, ReceiptKeywordTransportType, WelfareKeywordType } from '@/api/receiptKeywords'
import type { ExpenseCategoryMetadata } from '@/types/expenses'

defineProps<{ mobile?: boolean }>()

const MAX_RECEIPT_KEYWORDS = 500
const keywordMappings = ref<ReceiptKeywordMapping[]>([])
const keywordLimitReached = computed(() => keywordMappings.value.length >= MAX_RECEIPT_KEYWORDS)
const keywordCategories = ref<ExpenseCategoryMetadata[]>([])
const loading = ref(false)
const saving = ref(false)
const loadError = ref('')
const dialogOpen = ref(false)
const editingKeyword = ref<ReceiptKeywordMapping | null>(null)
const editingKeywordId = computed(() => editingKeyword.value?.id ?? null)
const editConflict = ref(false)
const validationError = ref('')
const categoryError = ref('')
const saveError = ref('')
const deleteError = ref('')
const form = reactive({ keyword: '', categoryId: '', transportType: 'other' as ReceiptKeywordTransportType,
  welfareType: 'other' as WelfareKeywordType })
let disposed = false
let editorVersion = 0
let loadVersion = 0
const editorBaseline = ref('')
const hasUnsavedChanges = computed(() => dialogOpen.value && editorSignature() !== editorBaseline.value)
defineExpose({ hasUnsavedChanges, isSaving: saving })
onBeforeUnmount(() => { disposed = true; editorVersion++; loadVersion++ })
const transportGroups: Array<{ id: ReceiptKeywordTransportType; label: string }> = [
  { id: 'other', label: '通用' },
  { id: 'ride_hailing', label: '网约车' },
  { id: 'taxi', label: '出租车' },
]
const welfareGroups: Array<{ id: WelfareKeywordType; label: string }> = [
  { id: 'express', label: '快递' }, { id: 'other', label: '其他' },
]

const configurableCategories = computed(() =>
  keywordCategories.value.filter((category) => category.id !== 'other'),
)
const keywordGroups = computed(() =>
  keywordCategories.value.map((category) => ({
    category,
    mappings: keywordMappings.value.filter(
      (mapping) => mapping.categoryId === category.id,
    ),
  })),
)
function mappingGroups(categoryId: string, mappings: ReceiptKeywordMapping[]) {
  if (categoryId === 'employee_welfare') {
    return welfareGroups.map(group => ({
      ...group, mappings: mappings.filter(mapping => (mapping.welfareType ?? 'other') === group.id),
    }))
  }
  return categoryId === 'local_transport'
    ? transportGroups.map((group) => ({ ...group, mappings: mappings.filter((mapping) => (mapping.transportType ?? 'other') === group.id) }))
    : [{ id: 'other' as const, label: '', mappings }]
}
const dialogTitle = computed(() => {
  if (editingKeywordId.value !== null) return '编辑分类关键词'
  const category = keywordCategories.value.find(
    (item) => item.id === form.categoryId,
  )
  return category ? `为${category.name}添加关键词` : '新增分类关键词'
})

onMounted(load)

async function load(): Promise<void> {
  const version = ++loadVersion
  loading.value = true
  loadError.value = ''
  try {
    const [mappings, categories] = await Promise.all([
      listReceiptKeywords(),
      getExpenseCategories(),
    ])
    if (disposed || version !== loadVersion) return
    keywordMappings.value = mappings
    keywordCategories.value = categories.filter((category) => category.manualSelectable)
  } catch (error) {
    if (disposed || version !== loadVersion) return
    keywordMappings.value = []
    keywordCategories.value = []
    loadError.value = apiErrorMessage(error, '分类关键词加载失败，请重试')
  } finally {
    if (!disposed && version === loadVersion) loading.value = false
  }
}

function openCreate(categoryId: string, subgroup: ReceiptKeywordTransportType | WelfareKeywordType = 'other'): void {
  if (saving.value || loading.value || disposed || keywordLimitReached.value) return
  editorVersion++
  editingKeyword.value = null
  editConflict.value = false
  validationError.value = ''
  categoryError.value = ''
  saveError.value = ''
  Object.assign(form, { keyword: '', categoryId,
    transportType: subgroup === 'express' ? 'other' : subgroup,
    welfareType: subgroup === 'express' ? 'express' : 'other' })
  editorBaseline.value = editorSignature()
  dialogOpen.value = true
}

function openEdit(mapping: ReceiptKeywordMapping): void {
  if (saving.value || loading.value || disposed) return
  editorVersion++
  editingKeyword.value = mapping
  editConflict.value = false
  validationError.value = ''
  categoryError.value = ''
  saveError.value = ''
  Object.assign(form, {
    keyword: mapping.keyword,
    categoryId: mapping.categoryId,
    welfareType: mapping.welfareType ?? 'other',
    transportType: mapping.transportType ?? 'other',
  })
  editorBaseline.value = editorSignature()
  dialogOpen.value = true
}

function closeEditor(done?: () => void): void {
  if (saving.value) return
  editorVersion++
  dialogOpen.value = false
  done?.()
}

function editorSignature(): string {
  return JSON.stringify([editingKeywordId.value, form.keyword, form.categoryId, form.transportType, form.welfareType])
}

function isStaleKeyword(error: unknown): boolean {
  const code = apiErrorCode(error)
  return code === 'RECEIPT_KEYWORD_CHANGED' || code === 'RECEIPT_KEYWORD_NOT_FOUND'
}

async function save(): Promise<void> {
  if (saving.value || disposed || !dialogOpen.value || editConflict.value) return
  const keyword = form.keyword.trim().replace(/\s+/g, ' ')
  if (keyword.length < 2) {
    validationError.value = /^\d$/.test(keyword)
      ? '单个数字容易误匹配日期、金额和票据号码，请填写至少 2 个字符'
      : '关键词至少填写 2 个字符'
    return
  }
  validationError.value = ''
  if (!configurableCategories.value.some((category) => category.id === form.categoryId)) {
    categoryError.value = '请选择费用类别'
    return
  }
  saving.value = true
  saveError.value = ''
  const version = editorVersion, signature = editorSignature()
  const edited = editingKeyword.value
  const existingIds = new Set(keywordMappings.value.map(mapping => mapping.id))
  const input = { keyword, categoryId: form.categoryId,
    ...(form.categoryId === 'local_transport' ? { transportType: form.transportType } : {}),
    ...(form.categoryId === 'employee_welfare' ? { welfareType: form.welfareType } : {}),
  }
  try {
    let saved: ReceiptKeywordMapping | undefined
    try {
      saved = edited === null ? await createReceiptKeyword(input) : await updateReceiptKeyword(edited.id, edited.revision, input)
    } catch (error) {
      if (!disposed && version === editorVersion && apiErrorCode(error) === null) {
        try {
          const mappings = await listReceiptKeywords()
          saved = mappings.find(mapping => (edited === null ? !existingIds.has(mapping.id) : mapping.id === edited.id)
            && mapping.keyword === input.keyword && mapping.categoryId === input.categoryId
            && mapping.transportType === input.transportType && mapping.welfareType === input.welfareType)
        } catch { /* Keep editing when the save cannot be confirmed. */ }
      }
      if (!saved) throw error
    }
    if (disposed || version !== editorVersion) return
    if (editorSignature() === signature) {
      dialogOpen.value = false
      shortNotice.success('分类关键词已保存')
    } else {
      // A model update queued before disabling remains editable, on this same
      // saved row rather than creating a second keyword on the next save.
      editingKeyword.value = saved
      shortNotice.warning('先前关键词已保存，当前输入还有修改，请再次保存')
    }
    await load()
  } catch (error) {
    if (!disposed && version === editorVersion) {
      if (isStaleKeyword(error)) {
        editConflict.value = true
        saveError.value = withApiErrorRequestId(
          '关键词已更改或删除，本次未保存。请保留需要的内容，取消后从最新列表中重新选择。', error,
        )
        await load()
      } else if (apiErrorCode(error) === 'RECEIPT_KEYWORD_EXISTS') {
        validationError.value = '该关键词已存在'
      } else saveError.value = apiErrorMessage(error, '分类关键词保存失败，请重试')
    }
  } finally {
    if (!disposed) saving.value = false
  }
}

async function remove(mapping: ReceiptKeywordMapping): Promise<void> {
  if (saving.value || loading.value || disposed) return
  saving.value = true
  deleteError.value = ''
  try {
    await ElMessageBox.confirm(`确定删除关键词“${mapping.keyword}”吗？`, '删除分类关键词', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
      showClose: false,
      closeOnClickModal: false,
    })
    if (disposed) return
    await deleteReceiptKeyword(mapping.id, mapping.revision)
    if (disposed) return
    shortNotice.success('分类关键词已删除')
    await load()
  } catch (error) {
    if (disposed || error === 'cancel' || error === 'close') return
    if (isStaleKeyword(error)) {
      deleteError.value = withApiErrorRequestId('原关键词已变化，本次未删除。请核对最新列表。', error)
      await load()
    } else deleteError.value = apiErrorMessage(error, '分类关键词删除失败，请重试')
  } finally {
    if (!disposed) saving.value = false
  }
}
</script>

<template>
  <el-card
    id="receipt-keywords"
    v-loading="loading"
    shadow="never"
    class="settings-config-card"
    role="region"
    aria-labelledby="receipt-keywords-heading"
    tabindex="-1"
  >
    <template #header>
      <div class="settings-card-heading">
        <h2 id="receipt-keywords-heading">
          票据分类关键词
        </h2>
      </div>
    </template>
    <ActionableAlert
      v-if="deleteError"
      :message="deleteError"
      class="settings-card-feedback"
    />
    <p class="settings-card-intro field-help">
      专用票据可按版式和专用规则分类。
      <span
        v-if="keywordLimitReached"
        id="receipt-keyword-limit"
        role="status"
      >分类关键词已达到 {{ MAX_RECEIPT_KEYWORDS }} 条上限，删除已有关键词后可继续添加。</span>
    </p>
    <SettingsLoadError
      v-if="loadError"
      :message="loadError"
      @retry="load"
    />
    <div
      v-else
      class="settings-keyword-groups"
    >
      <section
        v-for="group in keywordGroups"
        :key="group.category.id"
        class="settings-keyword-group"
        :class="{ 'settings-keyword-group--empty': !group.mappings.length && !['local_transport', 'employee_welfare', 'other'].includes(group.category.id) }"
        :aria-label="`${group.category.name}分类关键词`"
      >
        <strong>{{ group.category.name }}</strong>
        <div
          v-if="group.category.id === 'other'"
          class="settings-keyword-tags"
        >
          <span class="settings-keyword-empty">关键词未命中或命中多个类别时归入此类，无需配置关键词</span>
        </div>
        <div
          v-else
          class="settings-keyword-subgroups"
          :class="{ 'settings-keyword-subgroups--transport': ['local_transport', 'employee_welfare'].includes(group.category.id) }"
        >
          <div
            v-for="subgroup in mappingGroups(group.category.id, group.mappings)"
            :key="subgroup.id"
            class="settings-keyword-subgroup"
            :aria-label="subgroup.label ? `${group.category.name}${subgroup.label}关键词` : undefined"
          >
            <span
              v-if="subgroup.label"
              class="settings-keyword-subgroup-label"
            >{{ subgroup.label }}</span>
            <div class="settings-keyword-tags">
              <el-tag
                v-for="mapping in subgroup.mappings"
                :key="mapping.id"
                disable-transitions
                class="settings-keyword-tag"
              >
                <button
                  type="button"
                  class="keyword-edit settings-card-action"
                  :aria-label="`修改关键词 ${mapping.keyword}`"
                  :disabled="saving"
                  @click="openEdit(mapping)"
                >
                  {{ mapping.keyword }}
                </button>
                <button
                  type="button"
                  class="keyword-remove settings-card-action"
                  :aria-label="`删除关键词 ${mapping.keyword}`"
                  :disabled="saving"
                  @click="remove(mapping)"
                >
                  <Close
                    class="keyword-remove-icon"
                    aria-hidden="true"
                    focusable="false"
                  />
                </button>
              </el-tag>
            </div>
            <el-button
              link
              type="primary"
              class="settings-card-action"
              :disabled="saving || keywordLimitReached"
              :aria-describedby="keywordLimitReached ? 'receipt-keyword-limit' : undefined"
              :aria-label="`为${group.category.name}${subgroup.label}添加关键词`"
              @click="openCreate(group.category.id, subgroup.id)"
            >
              添加
            </el-button>
          </div>
        </div>
      </section>
    </div>
  </el-card>

  <el-dialog
    v-model="dialogOpen"
    :title="dialogTitle"
    :before-close="closeEditor"
    :show-close="!saving"
    :close-on-click-modal="!saving"
    :close-on-press-escape="!saving"
    width="min(520px, calc(100vw - 32px))"
    :class="{ 'settings-dialog--mobile': mobile }"
  >
    <el-form
      class="field-errors-in-flow"
      label-position="top"
      :disabled="saving"
    >
      <el-form-item label="关键词">
        <el-input
          v-model="form.keyword"
          maxlength="100"
          show-word-limit
          placeholder="例如：文具、通信服务费"
          @input="validationError = ''"
        />
        <p
          v-if="validationError"
          class="field-error"
          role="alert"
        >
          {{ validationError }}
        </p>
        <p
          v-else
          class="field-help"
        >
          至少 2 个字符，避免单个数字误匹配日期、金额和票据号码。
        </p>
      </el-form-item>
      <el-form-item
        v-if="form.categoryId === 'local_transport'"
        label="交通类型"
      >
        <el-select
          v-model="form.transportType"
          class="full-width"
          aria-label="关键词交通类型"
        >
          <el-option
            v-for="group in transportGroups"
            :key="group.id"
            :label="group.label"
            :value="group.id"
          />
        </el-select>
        <p class="field-help">
          网约车需关联行程单；出租车不提供行程单关联，通用类型不要求。
        </p>
      </el-form-item>
      <el-form-item
        v-if="form.categoryId === 'employee_welfare'"
        label="福利费细分"
      >
        <el-select
          v-model="form.welfareType"
          class="full-width"
          aria-label="关键词福利费细分"
        >
          <el-option
            v-for="group in welfareGroups"
            :key="group.id"
            :label="group.label"
            :value="group.id"
          />
        </el-select>
      </el-form-item>
      <el-form-item
        v-if="editingKeywordId !== null || categoryError"
        :label="editingKeywordId !== null ? '移动到类别' : '费用类别'"
        :error="categoryError"
      >
        <el-select
          v-model="form.categoryId"
          class="full-width"
          @change="categoryError = ''"
        >
          <el-option
            v-for="category in configurableCategories"
            :key="category.id"
            :label="category.name"
            :value="category.id"
          />
        </el-select>
      </el-form-item>
    </el-form>
    <ActionableAlert
      v-if="saveError"
      :message="saveError"
      omit-retry-hint
    />
    <template #footer>
      <el-button
        :disabled="saving"
        @click="closeEditor()"
      >
        取消
      </el-button>
      <el-button
        type="primary"
        :loading="saving"
        :disabled="saving || editConflict"
        @click="save"
      >
        保存
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.settings-keyword-tag { max-width: 100%; height: auto; padding: 0; }
.settings-keyword-tag :deep(.el-tag__content) { min-width: 0; display: flex; align-items: stretch; }
.keyword-edit, .keyword-remove {
  color: var(--el-color-primary);
  font: inherit;
  background: transparent;
  border: 0;
  border-radius: var(--el-border-radius-base);
  cursor: pointer;
}
.keyword-edit { min-width: 0; min-height: 22px; padding: 2px 6px; text-align: start; overflow-wrap: anywhere; }
.keyword-remove { display: grid; place-items: center; min-width: 22px; padding: 0 4px; }
.keyword-remove-icon { width: 14px; height: 14px; }
.keyword-edit:enabled:hover, .keyword-remove:enabled:is(:hover, :active) {
  background: var(--el-color-primary-light-8);
}
.keyword-edit:focus-visible, .keyword-remove:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: -2px; }
.keyword-edit:disabled, .keyword-remove:disabled { cursor: not-allowed; }
.keyword-remove:disabled { color: var(--el-disabled-text-color); }
:global(.page-shell--mobile .keyword-remove) { min-width: 44px; }
.settings-keyword-subgroups { min-width: 0; grid-column: 2 / -1; }
.settings-keyword-subgroup { display: flex; align-items: center; gap: 12px; }
.settings-keyword-subgroup + .settings-keyword-subgroup { margin-top: 12px; }
.settings-keyword-subgroup-label { flex: 0 0 5.5em; color: var(--el-text-color-secondary); }
.settings-keyword-subgroup .settings-keyword-tags { flex: 1; min-width: 0; }
.settings-keyword-subgroups--transport .settings-keyword-subgroup { padding: 16px 0; }
.settings-keyword-subgroups--transport .settings-keyword-subgroup:first-child { padding-top: 4px; }
.settings-keyword-subgroups--transport .settings-keyword-subgroup:last-child { padding-bottom: 4px; }
.settings-keyword-subgroups--transport .settings-keyword-subgroup + .settings-keyword-subgroup {
  margin-top: 0;
  border-top: 1px solid var(--el-border-color-lighter);
}
.settings-keyword-subgroups--transport .settings-keyword-subgroup-label {
  color: var(--el-text-color-primary);
  font-weight: 600;
}
@media (max-width: 700px) {
  .settings-keyword-group--empty { align-items: center; padding-block: 4px; }
  .settings-keyword-group--empty .settings-keyword-subgroups { grid-column: 2; grid-row: 1; }
  .settings-keyword-group--empty .settings-keyword-tags { display: none; }
  .settings-keyword-subgroups { grid-column: 1 / -1; grid-row: 2; }
}
@media (max-width: 420px) {
  .settings-keyword-subgroups--transport .settings-keyword-subgroup {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 8px;
  }
}
</style>
