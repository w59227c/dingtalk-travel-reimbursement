<script setup lang="ts">
import OaTemplateCard from './OaTemplateCard.vue'
import OaTemplateFingerprint from './OaTemplateFingerprint.vue'
import { confirmTemplateReload, isValidProcessCode, PROCESS_CODE_MAX_LENGTH } from './oaTemplateSettings'
import { GENERAL_TEMPLATE_ID } from '@/router/locations'
import ActionableAlert from '@/components/ActionableAlert.vue'
import { ElMessageBox } from 'element-plus'
import { shortNotice } from '@/utils/shortNotice'
import { computed, onMounted, ref, useId } from 'vue'
import { apiErrorCode, apiErrorMessage } from '@/api/errors'
import { confirmGeneralOaTemplate, getGeneralOaTemplate, inspectGeneralOaTemplate } from '@/api/oaTemplates'
import type { GeneralOaTemplate, GeneralOaTemplateInspection } from '@/types/oa'

const processCode = ref('')
const confirmed = ref<GeneralOaTemplate | null>(null)
const inspected = ref<GeneralOaTemplateInspection | null>(null)
const loading = ref(false)
const inspecting = ref(false)
const saving = ref(false)
const confirming = ref(false)
const loadError = ref('')
const actionError = ref('')
const processCodeError = ref('')
const processCodeErrorId = useId()
const templateNotFound = '模板未找到，请核对编号及发布状态'
const needsReload = ref(false)
const busy = computed(() => loading.value || inspecting.value || saving.value || confirming.value)
const hasUnsavedChanges = computed(() => processCode.value.trim() !== (confirmed.value?.processCode ?? '')
  || !!inspected.value && (confirmed.value?.status !== 'COMPATIBLE'
    || inspected.value.schemaFingerprint !== confirmed.value.schemaFingerprint))
defineExpose({ hasUnsavedChanges, isSaving: saving })
const status = computed(() => confirmed.value?.status ?? 'UNCONFIGURED')
const statuses = {
  UNCONFIGURED: { label: '未配置', alertType: 'info', detail: '填写模板并完成检查后，即可确认保存。' },
  COMPATIBLE: { label: '兼容', alertType: 'success', detail: '' },
  DRIFTED: { label: '结构已变化', alertType: 'error', detail: '请重新读取和检查普通费用模板，再确认保存。' },
} as const
const pendingConfirmation = computed(() => needsReload.value || (!!inspected.value && hasUnsavedChanges.value))
const statusView = computed(() => pendingConfirmation.value
  ? { label: needsReload.value ? '待重新加载' : '待确认保存', alertType: 'warning' as const, detail: '' }
  : statuses[status.value])
const saveDisabledReason = computed(() => {
  if (needsReload.value) return '请先重新加载已保存的配置'
  if (inspected.value?.processCode !== processCode.value.trim()) return '请先读取并检查当前钉钉模板'
  return ''
})

onMounted(() => { void load() })

async function load(preserveOnError = false): Promise<void> {
  if (busy.value) return
  loading.value = true
  actionError.value = ''
  try {
    confirmed.value = await getGeneralOaTemplate()
    loadError.value = ''
    processCode.value = confirmed.value?.processCode ?? ''
    inspected.value = null
    needsReload.value = false
  } catch (error) {
    const message = apiErrorMessage(error, '普通费用 OA 模板加载失败，请重试')
    if (preserveOnError) actionError.value = message
    else loadError.value = message
  } finally {
    loading.value = false
  }
}

async function reload(): Promise<void> {
  if (busy.value) return
  if (hasUnsavedChanges.value) {
    confirming.value = true
    try {
      if (!await confirmTemplateReload()) return
    } finally {
      confirming.value = false
    }
  }
  await load(true)
}

async function inspect(): Promise<void> {
  if (busy.value || needsReload.value) return
  const code = processCode.value.trim()
  if (!isValidProcessCode(code)) {
    processCodeError.value = code ? '编号仅限英文字母、数字、- 和 _' : '请输入模板编号'
    actionError.value = ''
    return
  }
  processCodeError.value = ''
  inspecting.value = true
  actionError.value = ''
  try {
    inspected.value = await inspectGeneralOaTemplate(code)
  } catch (error) {
    inspected.value = null
    if (apiErrorCode(error) === 'OA_TEMPLATE_PROCESS_CODE_INVALID') {
      processCodeError.value = templateNotFound
    } else {
      actionError.value = apiErrorMessage(error, '钉钉模板读取失败，请检查 processCode 和应用权限')
    }
  } finally {
    inspecting.value = false
  }
}

async function save(): Promise<void> {
  if (busy.value || saveDisabledReason.value || !inspected.value) return
  const inspectedTemplate = inspected.value
  confirming.value = true
  try {
    await ElMessageBox.confirm(
      '保存后，此模板将用于员工发起普通费用报销 OA 审批。',
      '确认保存普通费用 OA 模板',
      { type: 'warning', confirmButtonText: '确认保存', cancelButtonText: '取消', showClose: false, closeOnClickModal: false },
    )
  } catch { return }
  finally { confirming.value = false }
  if (saveDisabledReason.value || inspected.value !== inspectedTemplate) return
  saving.value = true
  actionError.value = ''
  try {
    confirmed.value = await confirmGeneralOaTemplate({
      processCode: inspectedTemplate.processCode,
      schemaFingerprint: inspectedTemplate.schemaFingerprint,
      expectedConfigVersion: confirmed.value?.configVersion ?? 0,
    })
    shortNotice.success('普通费用 OA 模板已保存')
  } catch (error) {
    actionError.value = apiErrorMessage(error, '普通费用 OA 模板保存失败，请重试')
    if (apiErrorCode(error) === 'OA_GENERAL_TEMPLATE_CHANGED') needsReload.value = true
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <OaTemplateCard
    :id="GENERAL_TEMPLATE_ID"
    title="普通费用报销模板"
    description="预算选项在报销时自动同步。"
    :version="confirmed?.configVersion ?? null"
    :version-label="pendingConfirmation ? '已保存版本' : '配置版本'"
    :status="statusView"
    :loading="loading"
    :inspecting="inspecting"
    :load-error="loadError"
    @retry="load()"
  >
    <template #summary>
      <div
        v-if="inspected || confirmed"
        class="oa-template-schema-summary"
      >
        <strong>{{ inspected?.templateName ?? confirmed?.templateName }}</strong>
        <span v-if="inspected && confirmed && inspected.processCode !== confirmed.processCode">
          已保存模板：{{ confirmed.templateName }}（{{ confirmed.processCode }}）
        </span>
        <span v-if="inspected">已核对字段：{{ inspected.fields.map(field => field.label).join('、') }}</span>
        <OaTemplateFingerprint
          v-if="inspected"
          :current="inspected.schemaFingerprint"
          :confirmed="confirmed?.confirmedSchemaFingerprint ?? null"
          :ready="!pendingConfirmation"
        />
      </div>
    </template>
    <ActionableAlert
      v-if="actionError"
      :message="actionError"
      omit-retry-hint
      class="oa-template-alert"
    >
      <template
        v-if="needsReload"
        #actions
      >
        <el-button
          link
          type="primary"
          :disabled="busy"
          @click="reload"
        >
          重新加载目录
        </el-button>
      </template>
    </ActionableAlert>
    <el-form
      label-position="top"
      :disabled="busy"
      @submit.prevent="inspect"
    >
      <section class="oa-template-section">
        <el-form-item
          label="普通费用 processCode"
          class="oa-template-process-code"
          :error="processCodeError"
          :show-message="false"
        >
          <el-input
            v-model="processCode"
            :maxlength="PROCESS_CODE_MAX_LENGTH"
            placeholder="例如 PROC-EXPENSE"
            aria-label="普通费用 processCode"
            :aria-invalid="Boolean(processCodeError)"
            :aria-describedby="processCodeError ? processCodeErrorId : undefined"
            @input="inspected = null; processCodeError = ''"
          />
          <div
            :id="processCodeErrorId"
            class="oa-template-process-code__feedback"
            aria-live="polite"
          >
            <span
              class="oa-template-process-code__reserve"
              aria-hidden="true"
            >{{ templateNotFound }}</span>
            <span>{{ processCodeError }}</span>
          </div>
        </el-form-item>
      </section>
      <div class="settings-card-actions">
        <div class="settings-card-buttons">
          <el-button
            :loading="inspecting"
            :disabled="busy || needsReload"
            @click="inspect"
          >
            读取并检查模板
          </el-button>
          <el-button
            type="primary"
            :loading="saving"
            :disabled="Boolean(saveDisabledReason) || busy"
            :title="processCodeError || saveDisabledReason"
            @click="save"
          >
            保存模板
          </el-button>
        </div>
      </div>
    </el-form>
  </OaTemplateCard>
</template>

<style scoped src="./oaTemplateSettings.css"></style>

<style scoped>
.oa-template-process-code { margin-block-end: 4px; }
.oa-template-process-code__feedback {
  display: grid;
  width: 100%;
  padding-block-start: 4px;
  font-size: var(--expense-font-size-meta);
  line-height: 1.4;
  color: var(--el-color-danger);
}
.oa-template-process-code__feedback > span { grid-area: 1 / 1; }
.oa-template-process-code__reserve { visibility: hidden; }
</style>
