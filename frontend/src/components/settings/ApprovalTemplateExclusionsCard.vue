<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { shortNotice } from '@/utils/shortNotice'
import { type ButtonInstance, type InputInstance } from 'element-plus'
import { apiErrorCode, apiErrorMessage, withRequestId } from '@/api/errors'
import {
  getGeneralApprovalQueryPolicy, getGeneralApprovalQueryTemplates, updateGeneralApprovalQueryPolicy,
  type GeneralApprovalQueryPolicy,
} from '@/api/generalApprovalQueryPolicy'
import type { GeneralApprovalTemplate } from '@/types/reimbursements'
import { keepActionVisible } from '@/utils/visibleAction'

const props = withDefaults(defineProps<{ mobile?: boolean }>(), { mobile: false })
const policy = ref<GeneralApprovalQueryPolicy | null>(null)
const loading = ref(false)
const saving = ref(false)
const loadError = ref('')
const saveError = ref('')
const saveDialogHeight = ref<number>()
const conflict = ref(false)
const dialogOpen = ref(false)
const directory = ref<GeneralApprovalTemplate[]>([])
const directoryComplete = ref(false)
const directoryLoading = ref(false)
const directoryError = ref<{ message: string; type: 'warning' | 'error' }>()
const directoryNotice = ref('')
const MAX_EXCLUDED_TEMPLATES = 1000
const selected = ref<string[]>([])
const selectedCodes = computed(() => new Set(selected.value))
const selectionFull = computed(() => selected.value.length >= MAX_EXCLUDED_TEMPLATES)
const keyword = ref('')
const templateSearch = ref<InputInstance>()
const chooseButton = ref<ButtonInstance>()
let active = true
let completeDirectory: GeneralApprovalTemplate[] = []
let directoryRequest: AbortController | undefined
let settingsRequest: AbortController | undefined
const originalCodes = computed(() => policy.value?.excludedTemplates.map(item => item.processCode) ?? [])
const hasPickerFeedback = computed(() => Boolean(saveError.value || directoryError.value
  || directoryNotice.value || policy.value?.valid === false))
const signature = (codes: string[]) => JSON.stringify([...codes].sort())
const dirty = computed(() => signature(selected.value) !== signature(originalCodes.value) || policy.value?.valid === false)
const hasUnsavedChanges = computed(() => dialogOpen.value && signature(selected.value) !== signature(originalCodes.value))
defineExpose({ hasUnsavedChanges, isSaving: saving })
const additions = computed(() => selected.value.some(code => !originalCodes.value.includes(code)))
const selectionLocked = computed(() => loading.value || saving.value)
const canSave = computed(() => !!policy.value && !selectionLocked.value && !conflict.value && dirty.value
  && (!additions.value || directoryComplete.value))
watch([keyword, selected], () => { if (!saving.value) saveDialogHeight.value = undefined })
const rows = computed(() => {
  const present = new Set(directory.value.map(item => item.processCode))
  const all = new Map([...(policy.value?.excludedTemplates ?? []), ...directory.value]
    .map(item => [item.processCode, item]))
  const query = keyword.value.trim().toLowerCase()
  return [...all.values()].filter(item => !query || `${item.name} ${item.processCode}`.toLowerCase().includes(query))
    .map(item => ({ ...item, unavailable: directoryComplete.value && !present.has(item.processCode) }))
})

async function loadPolicy(event?: MouseEvent): Promise<void> {
  if (saving.value || loading.value) return
  const retry = event?.currentTarget
  const reloadingConflict = dialogOpen.value && conflict.value
  const keepRetryVisible = keepActionVisible(event, '.el-dialog__body')
  const controller = new AbortController()
  settingsRequest?.abort()
  settingsRequest = controller
  loading.value = true
  let restoreFocus = false
  try {
    const result = await getGeneralApprovalQueryPolicy(controller.signal)
    if (!active || controller.signal.aborted) return
    policy.value = result
    selected.value = result.excludedTemplates.map(item => item.processCode)
    restoreFocus = retry instanceof HTMLElement && document.activeElement === retry
    loadError.value = ''
    saveError.value = ''; conflict.value = false
  } catch (error) {
    if (active && !controller.signal.aborted) {
      const message = apiErrorMessage(error, '审批查询范围加载失败，请重试')
      if (reloadingConflict && dialogOpen.value) {
        saveError.value = message
        keepRetryVisible()
      } else loadError.value = message
    }
  } finally {
    if (settingsRequest === controller) loading.value = false
  }
  if (restoreFocus) {
    await nextTick()
    if (document.activeElement === document.body) {
      if (reloadingConflict && dialogOpen.value) templateSearch.value?.input?.focus({ preventScroll: true })
      else chooseButton.value?.ref?.focus({ preventScroll: true })
    }
  }
}

async function loadDirectory(refresh = false): Promise<void> {
  directoryRequest?.abort()
  const controller = new AbortController()
  directoryRequest = controller
  directoryLoading.value = true
  directoryComplete.value = false
  try {
    const result = await getGeneralApprovalQueryTemplates(controller.signal, refresh)
    if (!active || !dialogOpen.value || controller.signal.aborted) return
    directoryComplete.value = result.complete
    directoryError.value = undefined; directoryNotice.value = ''
    if (result.complete) {
      completeDirectory = result.items
      directory.value = result.items
      const available = new Set([...originalCodes.value, ...result.items.map(item => item.processCode)])
      const retained = selected.value.filter(code => available.has(code))
      const removed = selected.value.length - retained.length
      if (removed > 0) {
        selected.value = retained
        directoryNotice.value = `有模板已不在目录中，已移除 ${removed} 个未保存的选择。`
        if (!conflict.value) saveError.value = ''
      }
    } else {
      directory.value = [...new Map([...directory.value, ...result.items]
        .map(item => [item.processCode, item])).values()]
      directoryError.value = {
        message: result.limitReached
          ? '企业模板目录达到读取上限，暂不能新增排除项。仍可取消已有排除项。'
          : withRequestId('企业模板目录尚未读取完整，暂不能新增排除项；当前选择仍可取消。', result.requestId),
        type: 'warning',
      }
    }
  } catch (error) {
    if (active && dialogOpen.value && !controller.signal.aborted) {
      directoryError.value = {
        message: apiErrorMessage(error, '模板获取失败，请重试；已有排除项仍可取消。'),
        type: 'error',
      }
    }
  } finally {
    if (directoryRequest === controller) directoryLoading.value = false
  }
}

function open(): void {
  if (!policy.value || loading.value || saving.value) return
  selected.value = [...originalCodes.value]
  keyword.value = ''; saveError.value = ''; conflict.value = false
  saveDialogHeight.value = undefined
  directoryError.value = undefined; directoryNotice.value = ''
  directory.value = completeDirectory
  directoryComplete.value = false
  dialogOpen.value = true
  void loadDirectory()
}

function close(): void {
  if (saving.value) return
  directoryRequest?.abort()
  dialogOpen.value = false
}

function onDialogChange(value: boolean): void {
  if (!value) close()
}

function cannotSelect(code: string): boolean {
  return selectionFull.value || (!directoryComplete.value && !originalCodes.value.includes(code))
}

function toggle(code: string, checked: boolean): void {
  if (selectionLocked.value || (checked && cannotSelect(code))) return
  selected.value = checked ? [...new Set([...selected.value, code])] : selected.value.filter(value => value !== code)
}

async function save(event: MouseEvent): Promise<void> {
  if (!canSave.value || !policy.value) return
  const button = event.currentTarget as HTMLElement | null
  const dialog = button?.closest<HTMLElement>('.approval-exclusions-dialog')
  const body = dialog?.querySelector<HTMLElement>('.el-dialog__body')
  const scrollTop = body?.scrollTop
  const focused = document.activeElement
  // Use the space already available while saving or showing a save failure.
  if (dialog) saveDialogHeight.value = dialog.getBoundingClientRect().height
  saving.value = true
  const sent = [...selected.value]
  const controller = new AbortController()
  settingsRequest = controller
  let updated: GeneralApprovalQueryPolicy | undefined
  try {
    updated = await updateGeneralApprovalQueryPolicy(sent, policy.value.revision, controller.signal)
  } catch (error) {
    if (!active) return
    conflict.value = apiErrorCode(error) === 'SETTINGS_REVISION_CONFLICT'
    if (!conflict.value && apiErrorCode(error) === null) {
      try {
        const readback = await getGeneralApprovalQueryPolicy(controller.signal)
        if (readback.valid && signature(readback.excludedTemplates.map(item => item.processCode)) === signature(sent)) updated = readback
      } catch { /* Keep the selection when a lost save response cannot be verified. */ }
    }
    if (!updated) {
      saveError.value = apiErrorMessage(error, '审批查询范围保存失败，请重试')
      await nextTick()
      const conflictRetry = body?.querySelector<HTMLElement>('[data-testid="reload-template-policy-conflict"]')
      const stillFocused = document.activeElement === focused
      if (body?.isConnected && stillFocused && body.scrollTop === scrollTop) {
        const failure = body.querySelector('.template-save-error')?.getBoundingClientRect()
        if (failure) {
          const viewport = body.getBoundingClientRect()
          body.scrollTop += Math.max(0, Math.min(failure.top - viewport.top, failure.bottom - viewport.bottom))
        }
      }
      if (stillFocused && focused === button) conflictRetry?.focus({ preventScroll: true })
    }
  } finally {
    if (active) saving.value = false
  }
  if (updated && active) {
    policy.value = updated
    selected.value = updated.excludedTemplates.map(item => item.processCode)
    dialogOpen.value = false
    directoryRequest?.abort()
    shortNotice.success('审批查询范围已保存')
  }
}

onMounted(loadPolicy)
onBeforeUnmount(() => {
  active = false
  settingsRequest?.abort()
  directoryRequest?.abort()
})
</script>

<template>
  <el-card
    id="general-approval-query-policy"
    data-testid="approval-exclusions-card"
    shadow="never"
    class="settings-config-card"
    role="region"
    aria-labelledby="general-approval-query-policy-heading"
    tabindex="-1"
  >
    <template #header>
      <div class="settings-card-heading">
        <h2 id="general-approval-query-policy-heading">
          普通费用关联审批查询范围
        </h2>
      </div>
    </template>
    <p class="field-help settings-card-intro">
      排除的模板不再出现在员工的查询列表中，不影响已关联的审批。
    </p>
    <ActionableAlert
      v-if="loadError"
      :message="loadError"
      omit-retry-hint
      class="settings-card-feedback"
    >
      <template #actions>
        <PendingActionButton
          link
          type="primary"
          :busy="loading"
          class="settings-card-action"
          @click="loadPolicy"
        >
          重新加载
        </PendingActionButton>
      </template>
    </ActionableAlert>
    <el-alert
      v-else-if="policy?.valid === false"
      title="查询范围配置无效，请打开选择窗口，清空选择后保存以恢复员工可见类别。"
      type="error"
      show-icon
      :closable="false"
      class="settings-card-feedback"
    />
    <div class="exclusions-summary">
      <div>
        <p class="settings-card-label">
          排除模板
        </p>
        <p
          v-if="policy?.valid || loading"
          class="exclusions-status"
          role="status"
        >
          {{ loading ? '正在加载查询范围…' : policy?.excludedTemplates.length ? `已排除 ${policy.excludedTemplates.length} 个模板` : '当前未排除任何模板' }}
        </p>
      </div>
      <el-button
        ref="chooseButton"
        :loading="loading && !loadError && !dialogOpen"
        :disabled="!policy || !!loadError || loading"
        class="settings-card-action"
        data-testid="choose-excluded-templates"
        @click="open"
      >
        选择排除模板
      </el-button>
    </div>
    <div
      v-if="policy?.excludedTemplates.length"
      class="excluded-tags"
    >
      <el-tag
        v-for="item in policy.excludedTemplates"
        :key="item.processCode"
        :title="item.processCode"
        type="info"
      >
        {{ item.name || '未命名审批单' }}
      </el-tag>
    </div>
    <el-dialog
      :model-value="dialogOpen"
      title="选择要排除的审批模板"
      :width="props.mobile ? 'min(520px, calc(100vw - 32px))' : 'min(680px, calc(100vw - 32px))'"
      :top="props.mobile ? '4vh' : '12vh'"
      :show-close="!saving"
      :close-on-click-modal="false"
      :close-on-press-escape="!saving"
      append-to-body
      class="approval-exclusions-dialog"
      :class="{ 'settings-dialog--mobile': props.mobile }"
      :style="saveDialogHeight ? { height: `${saveDialogHeight}px` } : undefined"
      @update:model-value="onDialogChange"
    >
      <div class="settings-picker-toolbar">
        <el-input
          ref="templateSearch"
          v-model="keyword"
          placeholder="模板名称或代码"
          aria-label="搜索审批模板"
          clearable
          :disabled="saving"
        />
        <PendingActionButton
          :busy="directoryLoading"
          :disabled="saving"
          @click="loadDirectory(true)"
        >
          刷新模板
        </PendingActionButton>
      </div>
      <div
        class="template-options"
        :aria-busy="directoryLoading"
        :aria-describedby="selectionFull ? 'template-exclusions-limit' : undefined"
        role="group"
        aria-label="企业审批模板"
      >
        <el-checkbox
          v-for="item in rows"
          :key="item.processCode"
          class="template-option"
          :data-template-code="item.processCode"
          :model-value="selectedCodes.has(item.processCode)"
          :disabled="selectionLocked || (!selectedCodes.has(item.processCode) && cannotSelect(item.processCode))"
          :aria-label="`排除 ${item.name || '未命名审批单'}（${item.processCode}）`"
          @change="toggle(item.processCode, Boolean($event))"
        >
          <span class="template-option-text">
            <span>{{ item.name || '未命名审批单' }}</span>
            <small class="template-option-code">{{ item.processCode }}</small>
            <small v-if="item.unavailable">当前目录未找到，原排除设置仍保留</small>
          </span>
        </el-checkbox>
        <p
          v-if="!rows.length"
          class="field-help template-empty"
        >
          {{ directoryLoading ? '正在加载模板…' : keyword ? '没有匹配的模板' : '暂无可显示的模板' }}
        </p>
      </div>
      <p
        v-if="selectionFull"
        id="template-exclusions-limit"
        class="field-help template-limit"
        role="status"
      >
        排除模板已达到 {{ MAX_EXCLUDED_TEMPLATES }} 项上限，取消勾选后可改选。
      </p>
      <div
        v-if="hasPickerFeedback"
        class="settings-picker-feedback"
        role="region"
        tabindex="0"
        aria-label="模板操作结果"
      >
        <ActionableAlert
          v-if="saveError"
          class="template-save-error"
          :message="saveError"
          omit-retry-hint
        >
          <template
            v-if="conflict"
            #actions
          >
            <PendingActionButton
              link
              type="primary"
              :busy="loading"
              data-testid="reload-template-policy-conflict"
              @click="loadPolicy"
            >
              重新加载设置并重选
            </PendingActionButton>
          </template>
        </ActionableAlert>
        <ActionableAlert
          v-if="directoryError"
          :message="directoryError.message"
          :type="directoryError.type"
        />
        <el-alert
          v-else-if="directoryNotice"
          :title="directoryNotice"
          type="warning"
          :closable="false"
        />
        <el-alert
          v-if="policy?.valid === false"
          title="当前配置无效。清空排除项并保存后，将按员工在钉钉可见的类别查询。"
          type="error"
          :closable="false"
        />
      </div>
      <template #footer>
        <div class="settings-picker-footer exclusions-footer">
          <el-button
            link
            :disabled="selectionLocked || (!selected.length && policy?.valid !== false)"
            data-testid="restore-all-templates"
            @click="selected = []"
          >
            清空选择
          </el-button>
          <span
            class="settings-picker-count"
            role="status"
          >已选 {{ selected.length }} 项</span>
          <div class="settings-picker-actions">
            <el-button
              :disabled="saving"
              @click="close"
            >
              取消
            </el-button>
            <PendingActionButton
              type="primary"
              :busy="saving"
              :disabled="!canSave"
              data-testid="save-template-exclusions"
              @click="save"
            >
              保存排除设置
            </PendingActionButton>
          </div>
        </div>
      </template>
    </el-dialog>
  </el-card>
</template>

<style scoped>
.exclusions-summary {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
}
.settings-card-feedback + .exclusions-summary { margin-top: 12px; }
.exclusions-status { margin: 0; color: var(--el-text-color-regular); font-size: var(--expense-font-size-supporting); line-height: 1.5; }
.excluded-tags {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 12px;
}
.excluded-tags { margin-top: 10px; }
.excluded-tags :deep(.el-tag) {
  max-width: 100%;
  height: auto;
  min-height: 24px;
  padding-block: 3px;
  line-height: 1.5;
  white-space: normal;
  overflow-wrap: anywhere;
}
.exclusions-footer > .el-button { margin-inline-end: auto; }
@container (max-width: 340px) {
  .exclusions-footer { display: grid; grid-template-columns: minmax(0, 1fr) auto; row-gap: 0; }
  .exclusions-footer .settings-picker-actions { grid-column: 1 / -1; justify-self: end; }
}
.template-options {
  flex: 0 1 auto;
  min-height: 0;
  max-height: min(440px, 50dvh);
  overflow-y: auto;
  overscroll-behavior-y: contain;
  border: 1px solid var(--el-border-color);
  border-radius: var(--el-border-radius-base);
}
.template-option {
  width: 100%;
  height: auto;
  min-height: 44px;
  padding: 7px 12px;
  margin: 0;
  align-items: center;
  white-space: normal;
}
.template-option + .template-option { border-top: 1px solid var(--el-border-color-lighter); }
.template-option:not(.is-disabled, .is-checked):hover { background: var(--el-fill-color-light); }
.template-option.is-checked { background: var(--el-color-primary-light-9); }
.template-option :deep(.el-checkbox__label) { min-width: 0; }
.template-option-text { min-width: 0; display: flex; flex-direction: column; gap: 2px; line-height: 1.35; overflow-wrap: anywhere; }
.template-option-text small { color: var(--el-text-color-secondary); font-size: var(--expense-font-size-supporting); }
.template-option-text .template-option-code { font-size: var(--expense-font-size-meta); }
.template-empty { margin: 0; padding: 10px; }
.template-limit { margin: 0; }
</style>

<style>
.approval-exclusions-dialog {
  display: flex;
  flex-direction: column;
  max-height: min(660px, calc(100dvh - var(--el-dialog-margin-top, 12vh) - 16px));
  margin-bottom: 0;
}
.approval-exclusions-dialog > .el-dialog__header,
.approval-exclusions-dialog > .el-dialog__footer { flex-shrink: 0; }
.approval-exclusions-dialog > .el-dialog__footer { container-type: inline-size; }
.approval-exclusions-dialog > .el-dialog__body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  gap: 10px;
  min-height: 0;
  overflow-y: auto;
}
.approval-exclusions-dialog > .el-dialog__body > :not(.template-options) { flex-shrink: 0; }
.approval-exclusions-dialog:has(.template-save-error, .template-limit) .template-options:has(.template-option) {
  min-height: 44px;
  overscroll-behavior-y: auto;
}
</style>
