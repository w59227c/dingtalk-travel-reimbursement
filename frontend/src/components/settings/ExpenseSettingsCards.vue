<script setup lang="ts">
import AccessibleFormItem from '@/components/AccessibleFormItem.vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { ElMessageBox } from 'element-plus'
import { shortNotice } from '@/utils/shortNotice'
import { computed, nextTick, onMounted, reactive, ref, shallowRef } from 'vue'

import { apiErrorCode, apiErrorMessage, splitRequestError, withRequestId } from '@/api/errors'
import {
  getAdminExpenseSettings,
  normalizeSubsidyRate,
  updateExpenseSettings,
  type AdminExpenseSettings,
} from '@/api/settings'
import DirectoryGrantField from '@/components/settings/DirectoryGrantField.vue'
import { useAuthStore } from '@/stores/auth'
import type { SubsidyRateType } from '@/types/expenses'

defineProps<{ mobile?: boolean }>()

const auth = useAuthStore()
const sections = [
  { id: 'app-display', title: '应用显示' },
  { id: 'admin-permissions', title: '管理员权限' },
  { id: 'subsidy-rates', title: '补助标准' },
] as const
type SettingsSection = typeof sections[number]
type SectionId = SettingsSection['id']
type EditableSettings = Pick<AdminExpenseSettings, 'appTitle' | 'adminUserIds' | 'adminDepartmentIds' | 'subsidyRates'>

const savedSettings = shallowRef<AdminExpenseSettings>()
const loading = ref(false)
const savingSection = ref<SectionId>()
const loadError = ref('')
const conflictError = ref('')
const sharedConflictMessage = computed(() => withRequestId(
  '设置版本已更新，应用显示、管理员权限和补助标准暂不能保存。',
  splitRequestError(conflictError.value).requestId,
))

function showConflictNotice(): void {
  const notice = document.getElementById('settings-version-conflict')
  notice?.focus({ preventScroll: true })
  notice?.scrollIntoView({ block: 'start' })
}
const saveErrors = reactive<Partial<Record<SectionId, string>>>({})
const checkedSections = reactive<Partial<Record<SectionId, boolean>>>({})
const unsavedAfterSave = reactive<Partial<Record<SectionId, boolean>>>({})
const form = reactive({
  appTitle: '智能差旅费报销申请',
  adminUserIds: [] as string[],
  adminDepartmentIds: [] as string[],
  subsidyRates: {
    business: '100.00',
    short_term_project: '100.00',
    long_term_project: '150.00',
    same_city_project: '50.00',
    short_term_internal: '100.00',
    long_term_internal: '100.00',
    short_term_overseas: '0.00',
    long_term_overseas: '0.00',
  },
})
const unavailable = computed(() => loading.value || !!loadError.value || !savedSettings.value?.revision)
const hasUnsavedChanges = computed(() => {
  const saved = savedSettings.value
  return !!saved && writableSignature({ ...saved, ...form }) !== writableSignature(saved)
})
defineExpose({ hasUnsavedChanges, isSaving: computed(() => !!savingSection.value) })
const rateFields: Array<{ id: SubsidyRateType; label: string }> = [
  { id: 'business', label: '境内商务出差' },
  { id: 'long_term_project', label: '境内市外项目出差（长期）' },
  { id: 'short_term_project', label: '境内市外项目出差（短期）' },
  { id: 'same_city_project', label: '境内市内项目出差（长/短期）' },
  { id: 'long_term_internal', label: '公司内部出差（长期）' },
  { id: 'short_term_internal', label: '公司内部出差（短期）' },
  { id: 'long_term_overseas', label: '境外商务出差（长期）' },
  { id: 'short_term_overseas', label: '境外商务出差（短期）' },
]
const titleError = computed(() => !form.appTitle.trim() || form.appTitle.trim().length > 40
  ? '页面标题需要填写，最多 40 个字符' : '')
const adminUsers = computed(() => form.adminUserIds.map(value => value.trim()))
const adminUsersError = computed(() => adminUsers.value.some(value => !value || value.includes(',') || /\s/.test(value))
  || new Set(adminUsers.value).size !== adminUsers.value.length
  ? '员工 ID 不能重复，也不能包含空格或逗号' : '')
function rateError(id: SubsidyRateType): string {
  return normalizeSubsidyRate(form.subsidyRates[id]) === null ? '须在 0 至 10000 元之间，最多两位小数' : ''
}

onMounted(load)

async function load(): Promise<void> {
  if (loading.value || savingSection.value) return
  loading.value = true
  try {
    const settings = await getAdminExpenseSettings()
    savedSettings.value = settings
    for (const { id } of sections) {
      Object.assign(form, sectionValues(id, settings))
      delete saveErrors[id]
      delete checkedSections[id]
      delete unsavedAfterSave[id]
    }
    conflictError.value = ''
    loadError.value = ''
  } catch (error) {
    loadError.value = apiErrorMessage(error, '系统设置加载失败，请重试')
  } finally {
    loading.value = false
  }
}

async function reloadSettings(event: MouseEvent): Promise<void> {
  if (loading.value || savingSection.value) return
  const button = event.currentTarget
  const returnFocus = button instanceof HTMLElement && document.activeElement === button
    ? button.closest<HTMLElement>('.settings-config-card') : null
  if (hasUnsavedChanges.value) {
    try {
      await ElMessageBox.confirm('重新加载会替换应用显示、管理员权限和补助标准中尚未保存的修改，是否继续？', '重新加载设置', {
        confirmButtonText: '重新加载',
        cancelButtonText: '取消',
        type: 'warning',
        closeOnClickModal: false,
        showClose: false,
      })
    } catch {
      return
    }
  }
  await load()
  if (returnFocus?.isConnected && savedSettings.value && !loadError.value) {
    await nextTick()
    if (document.activeElement === document.body) returnFocus.focus({ preventScroll: true })
  }
}

function sectionValues(id: SectionId, settings: EditableSettings): Partial<EditableSettings> {
  switch (id) {
    case 'app-display':
      return { appTitle: settings.appTitle }
    case 'admin-permissions':
      return { adminUserIds: [...settings.adminUserIds], adminDepartmentIds: [...(settings.adminDepartmentIds ?? [])] }
    case 'subsidy-rates':
      return { subsidyRates: { ...settings.subsidyRates } }
  }
}

function writableSignature(value: AdminExpenseSettings): string {
  return JSON.stringify({
    appTitle: value.appTitle.trim(),
    adminUserIds: [...value.adminUserIds].sort(),
    adminDepartmentIds: [...(value.adminDepartmentIds ?? [])].sort(),
    subsidyRates: rateFields.map(({ id }) => normalizeSubsidyRate(value.subsidyRates[id])
      ?? value.subsidyRates[id]),
    calculationMode: value.calculationMode,
  })
}

function acceptSaved(section: SettingsSection, updated: AdminExpenseSettings, sent: AdminExpenseSettings): void {
  const id = section.id
  const newerInput = writableSignature({ ...sent, ...sectionValues(id, form) }) !== writableSignature(sent)
  if (!newerInput) Object.assign(form, sectionValues(id, updated))
  savedSettings.value = updated
  unsavedAfterSave[id] = newerInput
  delete saveErrors[id]
  auth.appTitle = updated.appTitle
  document.title = updated.appTitle
  void auth.refreshMe().catch(() => { /* Admin access is rechecked on the next request. */ })
  if (!newerInput) shortNotice.success(`${section.title}已保存`)
}

function validateSection(id: SectionId): boolean {
  if (id === 'app-display') {
    form.appTitle = form.appTitle.trim()
    return !titleError.value
  }
  if (id === 'admin-permissions') {
    if (adminUsersError.value) return false
    form.adminUserIds = adminUsers.value
    return true
  }
  const rates = { ...form.subsidyRates }
  for (const field of rateFields) {
    const normalized = normalizeSubsidyRate(rates[field.id])
    if (normalized === null) return false
    rates[field.id] = normalized
  }
  form.subsidyRates = rates
  return true
}

async function save(section: SettingsSection, event: MouseEvent): Promise<void> {
  const current = savedSettings.value
  if (!current || unavailable.value || savingSection.value || conflictError.value) return
  const id = section.id
  checkedSections[id] = true
  if (!validateSection(id)) return
  // Keep unsubmitted cards out of this request while using the current server revision.
  const sent = { ...current, ...sectionValues(id, form) }
  const button = event.currentTarget as HTMLElement | null
  savingSection.value = id
  try {
    acceptSaved(section, await updateExpenseSettings(sent), sent)
  } catch (error) {
    const code = apiErrorCode(error)
    if (code === null) {
      try {
        const readback = await getAdminExpenseSettings()
        if (writableSignature(readback) === writableSignature(sent)) {
          acceptSaved(section, readback, sent)
          return
        }
      } catch {
        // Keep local input when the server cannot be checked.
      }
    }
    const message = apiErrorMessage(error, `${section.title}保存失败，请重试`)
    if (code === 'SETTINGS_REVISION_CONFLICT') {
      conflictError.value = message
      await nextTick()
      if (document.activeElement === button) {
        document.getElementById(`${id}-save-paused`)?.querySelector('button')?.focus({ preventScroll: true })
      }
    } else saveErrors[id] = message
  } finally {
    savingSection.value = undefined
  }
}
</script>

<template>
  <template
    v-for="section in sections"
    :key="section.id"
  >
    <slot
      v-if="section.id === 'subsidy-rates'"
      name="before-subsidy"
    />

    <el-card
      :id="section.id"
      v-loading="loading && Boolean(savedSettings) && section.id !== 'app-display'"
      shadow="never"
      role="region"
      :aria-labelledby="`${section.id}-heading`"
      tabindex="-1"
      class="settings-config-card"
      :class="{ 'expense-settings-card--mobile': mobile }"
    >
      <template #header>
        <div class="settings-card-heading">
          <h2 :id="`${section.id}-heading`">
            {{ section.title }}
          </h2>
          <span v-if="section.id === 'subsidy-rates'">元/天</span>
        </div>
      </template>

      <div
        v-if="(section.id === 'app-display' || !savedSettings) && (conflictError || loadError)"
        :id="section.id === 'app-display' ? (conflictError ? 'settings-version-conflict' : 'settings-load-error') : undefined"
        tabindex="-1"
      >
        <ActionableAlert
          :message="section.id === 'app-display'
            ? (conflictError ? sharedConflictMessage : loadError)
            : `设置尚未读取，暂时无法查看${section.title}`"
          :data-testid="section.id === 'app-display' ? (conflictError ? 'settings-save-error' : 'settings-load-error') : undefined"
          :class="{ 'settings-conflict-notice': conflictError }"
          omit-retry-hint
        >
          <template #actions>
            <PendingActionButton
              link
              type="primary"
              :busy="loading"
              @click="reloadSettings"
            >
              重新加载设置
            </PendingActionButton>
            <RequestErrorMessage
              v-if="conflictError && loadError"
              class="settings-conflict-reload-error"
              :message="loadError"
              omit-retry-hint
            />
          </template>
        </ActionableAlert>
      </div>
      <p
        v-else-if="!savedSettings"
        class="field-help settings-initial-loading"
        role="status"
      >
        正在读取设置…
      </p>

      <el-form
        v-if="savedSettings"
        class="field-errors-in-flow"
        label-position="top"
        :disabled="unavailable || savingSection === section.id"
        @submit.prevent
      >
        <AccessibleFormItem
          v-if="section.id === 'app-display'"
          v-slot="{ inputAttrs }"
          label="页面标题"
          :error="checkedSections[section.id] ? titleError : ''"
        >
          <el-input
            v-bind="inputAttrs"
            v-model="form.appTitle"
            maxlength="40"
            show-word-limit
          />
        </AccessibleFormItem>

        <div
          v-else-if="section.id === 'admin-permissions'"
        >
          <div class="settings-card-row">
            <p class="settings-card-label">
              配置文件管理员 <span class="settings-card-label-note">由部署配置管理</span>
            </p>
            <DirectoryGrantField
              :model-value="savedSettings?.environmentAdminUserIds ?? []"
              kind="employee"
              label="配置文件管理员"
              read-only
            />
          </div>
          <div class="settings-card-row">
            <p class="settings-card-label">
              按员工授权
            </p>
            <DirectoryGrantField
              v-model="form.adminUserIds"
              kind="employee"
              label="按员工授权"
              :limit="50"
              :mobile="mobile"
              :disabled="unavailable || savingSection === section.id"
              inline
            />
            <p
              v-if="checkedSections[section.id] && adminUsersError"
              class="field-error"
              role="alert"
            >
              {{ adminUsersError }}
            </p>
          </div>
          <div class="settings-card-row">
            <p class="settings-card-label">
              按部门授权
            </p>
            <DirectoryGrantField
              v-model="form.adminDepartmentIds"
              kind="department"
              label="按部门授权"
              :limit="50"
              :mobile="mobile"
              :disabled="unavailable || savingSection === section.id"
              inline
            />
            <p class="field-help">
              所选部门的直接成员拥有系统管理员权限。
            </p>
          </div>
        </div>

        <template v-else>
          <div class="settings-rate-list">
            <div
              v-for="field in rateFields"
              :key="field.id"
              class="settings-rate-row"
            >
              <label :for="`rate-${field.id}`">{{ field.label }}</label>
              <el-input
                :id="`rate-${field.id}`"
                v-model="form.subsidyRates[field.id]"
                inputmode="decimal"
                maxlength="8"
                placeholder="0.00"
                :aria-label="`${field.label}每日补助标准`"
                :aria-invalid="checkedSections[section.id] && Boolean(rateError(field.id)) ? 'true' : undefined"
                :aria-describedby="checkedSections[section.id] && rateError(field.id) ? `rate-${field.id}-error` : undefined"
              >
                <template #prepend>
                  ¥
                </template>
              </el-input>
              <p
                v-if="checkedSections[section.id] && rateError(field.id)"
                :id="`rate-${field.id}-error`"
                class="field-error settings-rate-error"
                role="alert"
              >
                {{ rateError(field.id) }}
              </p>
            </div>
          </div>
          <section
            class="settings-rule-summary"
            aria-labelledby="subsidy-rule-heading"
          >
            <h3 id="subsidy-rule-heading">
              补助计算规则
            </h3>
            <div class="settings-rule-row">
              <span>计算方式</span>
              <strong>市内按出勤日期计整天；其他类别按 12:00 半天边界计算</strong>
            </div>
            <div class="settings-rule-row">
              <span>补助类别</span>
              <strong>采用已通过出差审批中的类别和长短期，按对应每日标准计算</strong>
            </div>
            <div class="settings-rule-row">
              <span>有效天数</span>
              <strong>市内按所选出勤日期计算；其他类别按补助时段扣除非补助时段</strong>
            </div>
          </section>
        </template>
      </el-form>

      <div
        v-if="savedSettings"
        class="settings-card-actions"
      >
        <PendingActionButton
          type="primary"
          :busy="savingSection === section.id"
          :disabled="unavailable || !!savingSection || !!conflictError"
          :aria-describedby="conflictError ? `${section.id}-save-paused` : saveErrors[section.id] ? `${section.id}-save-error` : undefined"
          @click="save(section, $event)"
        >
          保存{{ section.title }}
        </PendingActionButton>
      </div>
      <ActionableAlert
        v-if="!conflictError && !loadError && saveErrors[section.id]"
        :id="`${section.id}-save-error`"
        :message="saveErrors[section.id] || ''"
        omit-retry-hint
        data-testid="settings-save-error"
        class="settings-card-feedback"
      />
      <p
        v-if="conflictError"
        :id="`${section.id}-save-paused`"
        class="field-help"
      >
        保存已暂停。
        <el-button
          link
          type="primary"
          @click="showConflictNotice"
        >
          查看版本冲突
        </el-button>
      </p>
      <p
        v-else-if="unsavedAfterSave[section.id]"
        class="field-help"
        role="status"
      >
        此处还有修改未保存，请再次保存。
      </p>
    </el-card>
  </template>
</template>

<style scoped>
.settings-initial-loading { margin: 0; }
.settings-conflict-notice :deep(.el-alert__description) { display: contents; }
.settings-conflict-notice :deep(.el-alert__description > .el-button) {
  grid-area: 1 / 3;
  justify-self: end;
}
.settings-conflict-reload-error {
  grid-area: 3 / 2 / auto / -1;
  margin-top: 4px;
  color: var(--el-text-color-regular);
}
@container actionable-alert (width < 360px) {
  .settings-conflict-notice :deep(.el-alert__description > .el-button) {
    grid-area: 2 / 2 / auto / -1;
  }
}
.settings-card-heading span, .settings-card-label-note { color: var(--expense-supporting-text-color); font-size: var(--expense-font-size-supporting); }
.settings-card-label-note { margin-inline-end: auto; font-weight: 400; white-space: nowrap; }
.settings-rate-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 128px;
  align-items: center;
  gap: 10px;
  min-height: 46px;
  padding: 6px 0;
}
.settings-rate-row + .settings-rate-row { border-top: 1px solid var(--el-border-color-lighter); }
.settings-rate-error { grid-column: 1 / -1; text-align: end; }
.settings-rate-row label { font-size: var(--expense-font-size-body); line-height: 1.45; text-wrap: pretty; }
.settings-rate-row :deep(.el-input-group__prepend) { padding-inline: 9px; }
.settings-rate-row :deep(.el-input__inner) { text-align: right; font-variant-numeric: tabular-nums; }
.settings-rule-summary {
  display: grid;
  gap: 10px;
  margin: 12px 0 0;
  padding: 14px 16px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  background: var(--expense-panel-background);
}
.settings-rule-summary h3 { margin: 0; color: var(--expense-emphasis-text-color); font-size: var(--expense-font-size-body); }
.settings-rule-row {
  display: grid;
  grid-template-columns: minmax(4.5em, max-content) minmax(0, 1fr);
  gap: 8px;
  align-items: baseline;
  font-size: var(--expense-font-size-supporting);
  line-height: 1.5;
}
.settings-rule-row span { color: var(--expense-supporting-text-color); white-space: nowrap; }
.settings-rule-row strong { color: var(--expense-emphasis-text-color); font-weight: 500; text-wrap: pretty; }
.expense-settings-card--mobile .settings-rate-row { grid-template-columns: minmax(0, 1fr) 108px; }
.expense-settings-card--mobile .settings-rate-row :deep(.el-input__wrapper) { padding-inline: 8px; }
</style>
