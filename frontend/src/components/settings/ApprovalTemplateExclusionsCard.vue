<script setup lang="ts">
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
      directoryError.value = withRequestId(
        result.limitReached
          ? '企业模板目录达到读取上限，暂不能新增排除项。仍可取消已有排除项。'
          : '企业模板目录尚未读取完整，暂不能新增排除项；当前选择仍可取消。',
        result.requestId,
      )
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
    class="approval-exclusions-card"
    :class="{ 'approval-exclusions-card--mobile': props.mobile }"
    data-testid="approval-exclusions-card"
    shadow="never"
  >
    <template #header>
      <strong>普通费用关联审批查询范围</strong>
    </template>
    <p class="field-help">
      从企业全部模板中选择要排除的类别。普通费用只可查询员工在钉钉可见且未排除的类别。
    </p>
    <el-alert
      v-if="loadError"
      :title="loadError"
      type="error"
      :closable="false"
    >
      <el-button
        text
        type="primary"
        @click="loadPolicy"
      >
        重新加载
      </el-button>
    </el-alert>
    <el-alert
      v-else-if="policy?.valid === false"
      title="查询范围配置无效，请打开选择窗口，清空选择后保存以恢复员工可见类别。"
      type="error"
      :closable="false"
    />
    <div class="exclusions-summary">
      <span v-if="policy?.valid">{{ policy.excludedTemplates.length ? `已排除 ${policy.excludedTemplates.length} 个模板` : '当前未排除任何模板' }}</span>
      <el-button
        :loading="loading"
        :disabled="!policy || !!loadError"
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
      :width="props.mobile ? 'calc(100% - 24px)' : '680px'"
      :top="props.mobile ? '4vh' : '12vh'"
      :show-close="!saving"
      :close-on-click-modal="false"
      :close-on-press-escape="!saving"
      append-to-body
      class="approval-exclusions-dialog"
      @update:model-value="onDialogChange"
    >
      <p class="field-help exclusions-dialog-intro">
        勾选的模板从普通费用的审批类别中移除。取消勾选后，能在钉钉看到该模板的员工可再次查询。
      </p>
      <el-alert
        v-if="policy?.valid === false"
        class="invalid-policy-alert"
        title="当前配置无效，可直接恢复全部参与查询并保存。"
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
        <span>已选择排除 {{ selected.length }} 项</span>
        <el-button
          text
          :disabled="saving || (!selected.length && policy?.valid !== false)"
          data-testid="restore-all-templates"
          @click="selected = []"
        >
          清空选择
        </el-button>
        <el-button
          text
          type="primary"
          :loading="directoryLoading"
          :disabled="saving"
          @click="loadDirectory"
        >
          更新模板
        </el-button>
      </div>
      <el-alert
        v-if="directoryError"
        :title="directoryError"
        type="warning"
        :closable="false"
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
        <div
          v-for="item in rows"
          :key="item.processCode"
          class="template-option"
          :data-template-code="item.processCode"
        >
          <el-checkbox
            :model-value="selected.includes(item.processCode)"
            :disabled="saving || (!directoryComplete && !selected.includes(item.processCode) && !originalCodes.includes(item.processCode))"
            :aria-label="`排除 ${item.name || '未命名审批单'}（${item.processCode}）`"
            @change="toggle(item.processCode, Boolean($event))"
          >
            <span class="template-option-text"><strong>{{ item.name || '未命名审批单' }}</strong><small>{{ item.processCode }}</small><small v-if="item.unavailable">当前目录未找到，原排除设置仍保留</small></span>
          </el-checkbox>
        </div>
        <p
          v-if="!rows.length && !directoryLoading"
          class="field-help"
        >
          {{ keyword ? '没有匹配的模板' : '暂无可显示的模板' }}
        </p>
      </div>
      <el-alert
        v-if="saveError"
        :title="saveError"
        type="error"
        :closable="false"
      >
        <el-button
          v-if="conflict"
          text
          type="primary"
          @click="loadPolicy"
        >
          重新加载设置并重选
        </el-button>
      </el-alert>
      <template #footer>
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
      </template>
    </el-dialog>
  </el-card>
</template>

<style scoped>
.approval-exclusions-card :deep(.el-card__body) { display: flex; flex-direction: column; gap: 12px; }
.field-help { margin: 0; }
.exclusions-dialog-intro { margin-bottom: 12px; }
.invalid-policy-alert { margin-bottom: 12px; }
.exclusions-summary, .excluded-tags, .exclusions-dialog-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.exclusions-summary { justify-content: space-between; }
.excluded-tags :deep(.el-tag) { max-width: 100%; height: auto; min-height: 24px; white-space: normal; overflow-wrap: anywhere; }
.exclusions-dialog-toolbar { margin: 12px 0; justify-content: space-between; }
.template-options { min-height: 100px; max-height: 45vh; overflow-y: auto; margin: 12px 0; }
.template-option { padding: 12px 8px; border-bottom: 1px solid var(--el-border-color-lighter); }
.template-option :deep(.el-checkbox) { width: 100%; height: auto; align-items: flex-start; white-space: normal; }
.template-option :deep(.el-checkbox__input) { margin-top: 4px; }
.template-option :deep(.el-checkbox__label) { min-width: 0; }
.template-option-text { min-width: 0; display: flex; flex-direction: column; gap: 4px; overflow-wrap: anywhere; }
.template-option-text small { color: var(--el-text-color-secondary); }
.approval-exclusions-card--mobile .exclusions-summary { align-items: flex-start; }
</style>
