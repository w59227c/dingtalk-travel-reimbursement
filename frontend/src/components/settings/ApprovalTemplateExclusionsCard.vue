<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { apiErrorCode, apiErrorMessage, withRequestId } from '@/api/errors'
import {
  getGeneralApprovalQueryPolicy, getGeneralApprovalQueryTemplates, updateGeneralApprovalQueryPolicy,
  type GeneralApprovalQueryPolicy,
} from '@/api/generalApprovalQueryPolicy'
import type { GeneralApprovalTemplate } from '@/types/reimbursements'

const props = withDefaults(defineProps<{ mobile?: boolean }>(), { mobile: false })
const policy = ref<GeneralApprovalQueryPolicy | null>(null)
const loading = ref(false)
const saving = ref(false)
const loadError = ref('')
const saveError = ref('')
const conflict = ref(false)
const dialogOpen = ref(false)
const directory = ref<GeneralApprovalTemplate[]>([])
const directoryComplete = ref(false)
const directoryLoading = ref(false)
const directoryError = ref('')
const directoryNotice = ref('')
const selected = ref<string[]>([])
const keyword = ref('')
let active = true
let directoryRequest: AbortController | undefined
let settingsRequest: AbortController | undefined
const originalCodes = computed(() => policy.value?.excludedTemplates.map(item => item.processCode) ?? [])
const signature = (codes: string[]) => JSON.stringify([...codes].sort())
const dirty = computed(() => signature(selected.value) !== signature(originalCodes.value) || policy.value?.valid === false)
const hasUnsavedChanges = computed(() => dialogOpen.value && signature(selected.value) !== signature(originalCodes.value))
defineExpose({ hasUnsavedChanges, isSaving: saving })
const additions = computed(() => selected.value.some(code => !originalCodes.value.includes(code)))
const canSave = computed(() => !!policy.value && !saving.value && !conflict.value && dirty.value
  && (!additions.value || directoryComplete.value))
const rows = computed(() => {
  const present = new Set(directory.value.map(item => item.processCode))
  const all = new Map([...(policy.value?.excludedTemplates ?? []), ...directory.value]
    .map(item => [item.processCode, item]))
  const query = keyword.value.trim().toLowerCase()
  return [...all.values()].filter(item => !query || `${item.name} ${item.processCode}`.toLowerCase().includes(query))
    .map(item => ({ ...item, unavailable: directoryComplete.value && !present.has(item.processCode) }))
})

async function loadPolicy(): Promise<void> {
  if (saving.value || loading.value) return
  const controller = new AbortController()
  settingsRequest?.abort()
  settingsRequest = controller
  loading.value = true
  loadError.value = ''
  try {
    const result = await getGeneralApprovalQueryPolicy(controller.signal)
    if (!active || controller.signal.aborted) return
    policy.value = result
    selected.value = result.excludedTemplates.map(item => item.processCode)
    saveError.value = ''; conflict.value = false
  } catch (error) {
    if (active && !controller.signal.aborted) loadError.value = apiErrorMessage(error, '审批查询范围加载失败，请重试')
  } finally {
    if (settingsRequest === controller) loading.value = false
  }
}

async function loadDirectory(): Promise<void> {
  directoryRequest?.abort()
  const controller = new AbortController()
  directoryRequest = controller
  directoryLoading.value = true
  directoryError.value = ''; directoryNotice.value = ''; directoryComplete.value = false
  try {
    const result = await getGeneralApprovalQueryTemplates(controller.signal)
    if (!active || !dialogOpen.value || controller.signal.aborted) return
    directoryComplete.value = result.complete
    if (result.complete) {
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
      const picked = new Set(selected.value)
      const previousPicks = directory.value.filter(item => picked.has(item.processCode))
      directory.value = [...new Map([...previousPicks, ...result.items]
        .map(item => [item.processCode, item])).values()]
      directoryError.value = result.limitReached
        ? '企业模板目录达到读取上限，暂不能新增排除项。仍可取消已有排除项。'
        : withRequestId('企业模板目录尚未读取完整，暂不能新增排除项；当前选择仍可取消。', result.requestId)
    }
  } catch (error) {
    if (active && dialogOpen.value && !controller.signal.aborted) {
      directoryError.value = apiErrorMessage(error, '模板获取失败，请重试；已有排除项仍可取消。')
    }
  } finally {
    if (directoryRequest === controller) directoryLoading.value = false
  }
}

function open(): void {
  if (!policy.value || loading.value || saving.value) return
  selected.value = [...originalCodes.value]
  keyword.value = ''; saveError.value = ''; conflict.value = false
  directory.value = []; directoryComplete.value = false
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

function toggle(code: string, checked: boolean): void {
  if (saving.value || (checked && !directoryComplete.value && !originalCodes.value.includes(code))) return
  selected.value = checked ? [...new Set([...selected.value, code])] : selected.value.filter(value => value !== code)
}

async function save(): Promise<void> {
  if (!canSave.value || !policy.value) return
  saving.value = true
  saveError.value = ''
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
    if (!updated) saveError.value = apiErrorMessage(error, '审批查询范围保存失败，请重试')
  } finally {
    if (active) saving.value = false
  }
  if (updated && active) {
    policy.value = updated
    selected.value = updated.excludedTemplates.map(item => item.processCode)
    dialogOpen.value = false
    directoryRequest?.abort()
    ElMessage.success('审批查询范围已保存')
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
      员工可在普通费用报销中查询钉钉对本人可见、且未被排除的审批类别。
    </p>
    <ActionableAlert
      v-if="loadError"
      :message="loadError"
      omit-retry-hint
      class="settings-card-feedback"
    >
      <template #actions>
        <el-button
          link
          type="primary"
          class="settings-card-action"
          @click="loadPolicy"
        >
          重新加载
        </el-button>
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
        :loading="loading"
        :disabled="!policy || !!loadError"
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
      :width="props.mobile ? 'calc(100% - 24px)' : 'min(680px, calc(100% - 32px))'"
      :top="props.mobile ? '4vh' : '12vh'"
      :show-close="!saving"
      :close-on-click-modal="false"
      :close-on-press-escape="!saving"
      append-to-body
      class="approval-exclusions-dialog"
      :class="{ 'settings-dialog--mobile': props.mobile }"
      @update:model-value="onDialogChange"
    >
      <p class="field-help exclusions-dialog-intro">
        勾选的模板从普通费用的审批类别中移除。取消勾选后，能在钉钉看到该模板的员工可再次查询。
      </p>
      <el-alert
        v-if="policy?.valid === false"
        title="当前配置无效。清空排除项并保存后，将按员工在钉钉可见的类别查询。"
        type="error"
        :closable="false"
      />
      <el-input
        v-model="keyword"
        placeholder="搜索模板名称或代码"
        aria-label="搜索审批模板"
        clearable
        :disabled="saving"
      />
      <div class="exclusions-dialog-toolbar">
        <span
          class="exclusions-status"
          role="status"
        >
          已选 {{ selected.length }} 项
        </span>
        <div class="exclusions-dialog-buttons">
          <el-button
            link
            :disabled="saving || (!selected.length && policy?.valid !== false)"
            data-testid="restore-all-templates"
            @click="selected = []"
          >
            清空选择
          </el-button>
          <el-button
            link
            type="primary"
            :loading="directoryLoading"
            :disabled="saving"
            @click="loadDirectory"
          >
            刷新模板
          </el-button>
        </div>
      </div>
      <ActionableAlert
        v-if="directoryError"
        :message="directoryError"
        type="warning"
      />
      <el-alert
        v-else-if="directoryNotice"
        :title="directoryNotice"
        type="info"
        :closable="false"
      />
      <div
        v-loading="directoryLoading"
        class="template-options"
        :aria-busy="directoryLoading"
        role="group"
        aria-label="企业审批模板"
      >
        <el-checkbox
          v-for="item in rows"
          :key="item.processCode"
          class="template-option"
          :data-template-code="item.processCode"
          :model-value="selected.includes(item.processCode)"
          :disabled="saving || (!directoryComplete && !selected.includes(item.processCode) && !originalCodes.includes(item.processCode))"
          :aria-label="`排除 ${item.name || '未命名审批单'}（${item.processCode}）`"
          @change="toggle(item.processCode, Boolean($event))"
        >
          <span class="template-option-text">
            <strong>{{ item.name || '未命名审批单' }}</strong>
            <small>{{ item.processCode }}</small>
            <small v-if="item.unavailable">当前目录未找到，原排除设置仍保留</small>
          </span>
        </el-checkbox>
        <p
          v-if="!rows.length && !directoryLoading"
          class="field-help template-empty"
        >
          {{ keyword ? '没有匹配的模板' : '暂无可显示的模板' }}
        </p>
      </div>
      <ActionableAlert
        v-if="saveError"
        :message="saveError"
        omit-retry-hint
      >
        <template
          v-if="conflict"
          #actions
        >
          <el-button
            link
            type="primary"
            :loading="loading"
            @click="loadPolicy"
          >
            重新加载设置并重选
          </el-button>
        </template>
      </ActionableAlert>
      <template #footer>
        <div class="exclusions-dialog-buttons">
          <el-button
            :disabled="saving"
            @click="close"
          >
            取消
          </el-button>
          <el-button
            type="primary"
            :loading="saving"
            :disabled="!canSave"
            data-testid="save-template-exclusions"
            @click="save"
          >
            保存排除设置
          </el-button>
        </div>
      </template>
    </el-dialog>
  </el-card>
</template>

<style scoped>
.exclusions-dialog-intro { margin: 0; }
.exclusions-summary {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
}
.settings-card-feedback + .exclusions-summary { margin-top: 12px; }
.exclusions-status { margin: 0; color: var(--el-text-color-regular); font-size: 13px; line-height: 1.5; }
.excluded-tags, .exclusions-dialog-toolbar, .exclusions-dialog-buttons {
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
.exclusions-dialog-toolbar { justify-content: space-between; }
.exclusions-dialog-buttons { justify-content: flex-end; margin-inline-start: auto; }
.exclusions-dialog-buttons :deep(.el-button) { margin: 0; }
.template-options {
  max-height: 46dvh;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
}
.template-options[aria-busy="true"] { min-height: 56px; }
.template-option {
  width: 100%;
  height: auto;
  min-height: 48px;
  padding: 9px 10px;
  margin: 0;
  align-items: flex-start;
  white-space: normal;
}
.template-option + .template-option { border-top: 1px solid var(--el-border-color-lighter); }
.template-option:not(.is-disabled):hover { background: var(--el-fill-color-light); }
.template-option.is-checked { background: var(--el-color-primary-light-9); }
.template-option :deep(.el-checkbox__input) { margin-top: 4px; }
.template-option :deep(.el-checkbox__label) { min-width: 0; }
.template-option-text { min-width: 0; display: flex; flex-direction: column; gap: 2px; line-height: 1.35; overflow-wrap: anywhere; }
.template-option-text small { color: var(--el-text-color-secondary); }
.template-empty { margin: 0; padding: 10px; }
</style>

<style>
.approval-exclusions-dialog {
  display: flex;
  flex-direction: column;
  max-height: calc(100dvh - var(--el-dialog-margin-top, 12vh) - 16px);
}
.approval-exclusions-dialog > .el-dialog__header,
.approval-exclusions-dialog > .el-dialog__footer { flex-shrink: 0; }
.approval-exclusions-dialog > .el-dialog__body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  overflow-y: auto;
}
.approval-exclusions-dialog > .el-dialog__body > :not(.template-options) { flex-shrink: 0; }
.approval-exclusions-dialog.settings-dialog--mobile .exclusions-dialog-toolbar .el-button { min-height: 44px; }
</style>
