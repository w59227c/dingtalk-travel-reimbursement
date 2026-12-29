<script setup lang="ts">
import AccessibleFormItem from '@/components/AccessibleFormItem.vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import { ElMessageBox } from 'element-plus'
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'

import { apiErrorCode, apiErrorMessage } from '@/api/errors'
import { recoverReimbursementSubmission } from '@/api/submissionRecovery'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { useAuthStore } from '@/stores/auth'
import { REIMBURSEMENT_SUBMISSION_PROGRESS_LABELS } from '@/stores/reimbursementSubmission'
import type { ReimbursementSubmission } from '@/types/reimbursements'

const props = withDefaults(defineProps<{ mobile?: boolean }>(), { mobile: false })
const auth = useAuthStore()
let generation = 0
let recoveryOperation = 0
const submissionId = ref('')
const recoveryPath = ref<'attach' | 'cleanup'>()
const processInstanceId = ref('')
const notes = reactive({ attach: '', cleanup: '' })
const verificationNote = computed({
  get: () => recoveryPath.value ? notes[recoveryPath.value] : '',
  set: (value: string) => {
    if (recoveryPath.value) notes[recoveryPath.value] = value
  },
})
const recovering = ref(false)
const checkedFields = ref(false)
const submissionIdError = computed(() => checkedFields.value && !submissionId.value.trim() ? '请填写提交编号' : '')
const noteError = computed(() => {
  if (!checkedFields.value) return ''
  const note = verificationNote.value.trim()
  if (!note) return '请填写核对说明'
  if (/[\r\n]/.test(note)) return '核对说明只能填写一行，请删除换行符'
  return note.includes('\0') ? '核对说明含有空字符，请删除或重新输入' : ''
})
const instanceIdError = computed(() => {
  if (!checkedFields.value || recoveryPath.value !== 'attach') return ''
  const instance = processInstanceId.value.trim()
  if (!instance) return '请填写钉钉审批实例 ID'
  return Array.from(instance).length > 128 ? '钉钉审批实例 ID 最多 128 字符，请核对后重新填写' : ''
})
const result = ref<ReimbursementSubmission | null>(null)
const actionError = ref('')
const resultStatusLabel = computed(() => {
  switch (result.value?.status) {
    case 'VERIFYING': return '正在重新核对审批'
    case 'ORPHAN_CLEANUP': return '正在清理未关联附件'
    case 'SUBMITTED': return '已完成回读确认'
    case 'MANUAL_REVIEW': return '仍需人工核对'
    case 'FAILED_FINAL': return '处理失败，请核对错误提示'
    case 'FAILED_RETRYABLE': return '等待系统重试'
    default: return '处理状态已更新，请继续核对'
  }
})
const resultType = computed(() => {
  switch (result.value?.status) {
    case 'SUBMITTED': return 'success'
    case 'FAILED_FINAL': return 'error'
    case 'VERIFYING':
    case 'ORPHAN_CLEANUP': return 'primary'
    case 'MANUAL_REVIEW':
    case 'FAILED_RETRYABLE': return 'warning'
    default: return 'info'
  }
})
const resultDetail = computed(() => {
  const current = result.value
  if (current?.processInstanceId) return `审批实例：${current.processInstanceId}`
  return '请稍后刷新报销单查看最新状态'
})

function invalidate(): void {
  generation += 1
  recoveryOperation += 1
  result.value = null
  actionError.value = ''
  recovering.value = false
}
watch([submissionId, recoveryPath, processInstanceId, verificationNote], () => {
  generation += 1
  result.value = null
  actionError.value = ''
}, { flush: 'sync' })
function clearEvidence(): void {
  recoveryPath.value = undefined
  processInstanceId.value = ''
  notes.attach = ''
  notes.cleanup = ''
}
watch(() => submissionId.value.trim(), clearEvidence, { flush: 'sync' })
watch(recoveryPath, () => { checkedFields.value = false }, { flush: 'sync' })
watch([() => auth.session?.user.userId, () => auth.isAdmin], () => {
  invalidate()
  submissionId.value = ''
  clearEvidence()
}, { flush: 'sync' })
onBeforeUnmount(invalidate)

async function attachInstance(): Promise<void> {
  if (recovering.value) return
  const version = generation
  const submission = submissionId.value.trim()
  const instance = processInstanceId.value.trim()
  const note = verificationNote.value.trim()
  checkedFields.value = true
  if (submissionIdError.value || instanceIdError.value || noteError.value) return
  const operation = ++recoveryOperation
  result.value = null
  actionError.value = ''
  recovering.value = true
  try {
    const recovered = await recoverReimbursementSubmission(submission, {
      action: 'ATTACH_INSTANCE',
      processInstanceId: instance,
      verificationNote: note,
    })
    if (version !== generation) return
    result.value = recovered
  } catch (error) {
    if (version !== generation) return
    actionError.value = apiErrorMessage(error, '恢复审批核对失败')
  } finally {
    if (operation === recoveryOperation) recovering.value = false
  }
}

async function confirmNotCreated(): Promise<void> {
  if (recovering.value) return
  const version = generation
  const submission = submissionId.value.trim()
  const note = verificationNote.value.trim()
  checkedFields.value = true
  if (submissionIdError.value || noteError.value) return
  const operation = ++recoveryOperation
  recovering.value = true
  try {
    try {
      await ElMessageBox.confirm(
        '仅在钉钉中确认这次 OA 确实没有创建时继续。系统会清理已上传但未关联的附件。',
        '确认 OA 未创建',
        {
          type: 'warning',
          confirmButtonText: '确认未创建',
          cancelButtonText: '取消',
          showClose: false,
          closeOnClickModal: false,
        },
      )
    } catch {
      return
    }
    if (version === generation) {
      result.value = null
      actionError.value = ''
      await recoverNotCreated(submission, note, false, version)
    }
  } finally {
    if (operation === recoveryOperation) recovering.value = false
  }
}

async function recoverNotCreated(
  submission: string,
  note: string,
  confirmUncertainUploadsAbsent: boolean,
  version: number,
): Promise<void> {
  try {
    const recovered = await recoverReimbursementSubmission(submission, {
      action: 'CONFIRM_NOT_CREATED',
      verificationNote: note,
      confirmUncertainUploadsAbsent,
    })
    if (version !== generation) return
    result.value = recovered
  } catch (error) {
    if (version !== generation) return
    if (
      !confirmUncertainUploadsAbsent
      && apiErrorCode(error) === 'OA_REMOTE_FILE_CONFIRMATION_REQUIRED'
    ) {
      try {
        await ElMessageBox.confirm(
          '有附件的提交结果未知。请先在钉钉文件中确认这些附件也不存在；确认后系统才会放弃未知记录并继续清理。',
          '再次确认附件不存在',
          {
            type: 'error',
            confirmButtonText: '已核实，不存在',
            cancelButtonText: '取消',
            showClose: false,
            closeOnClickModal: false,
          },
        )
      } catch {
        return
      }
      if (version === generation) await recoverNotCreated(submission, note, true, version)
      return
    }
    actionError.value = apiErrorMessage(error, '异常提交恢复失败')
  }
}
</script>

<template>
  <el-card
    id="submission-recovery"
    shadow="never"
    class="settings-config-card"
    role="region"
    aria-labelledby="submission-recovery-heading"
    tabindex="-1"
  >
    <template #header>
      <div class="settings-card-heading">
        <h2 id="submission-recovery-heading">
          异常提交恢复
        </h2>
      </div>
    </template>
    <details class="recovery-details">
      <summary>
        <span class="recovery-expand">展开人工核对与恢复</span>
        <span class="recovery-collapse">收起人工核对与恢复</span>
      </summary>
      <p class="field-help recovery-intro">
        先在钉钉核对报销审批，再继续回读已有审批，或在确认未创建审批后清理未关联附件。
      </p>
      <el-alert
        :title="`仅处理报销单显示「${REIMBURSEMENT_SUBMISSION_PROGRESS_LABELS.MANUAL_REVIEW}」的记录。可重试的失败由系统自动重试。`"
        type="info"
        :closable="false"
        show-icon
        class="recovery-scope"
      />
      <el-form
        class="field-errors-in-flow"
        label-position="top"
        :disabled="recovering"
        @submit.prevent
      >
        <AccessibleFormItem
          v-slot="{ inputAttrs }"
          label="提交编号"
          :error="submissionIdError"
        >
          <el-input
            v-bind="inputAttrs"
            v-model="submissionId"
            maxlength="36"
            placeholder="填写报销单异常提示中的提交编号"
          />
          <p class="field-help recovery-note-help">
            更换提交编号后，请重新核对并填写。
          </p>
        </AccessibleFormItem>
        <el-form-item label="核对结果">
          <el-radio-group
            v-model="recoveryPath"
            aria-label="核对结果"
            class="recovery-paths"
            :class="{ 'recovery-paths--mobile': props.mobile }"
            :disabled="recovering || !submissionId.trim()"
          >
            <el-radio
              value="attach"
              border
            >
              已找到审批
            </el-radio>
            <el-radio
              value="cleanup"
              border
            >
              确认未创建
            </el-radio>
          </el-radio-group>
        </el-form-item>
        <AccessibleFormItem
          v-if="recoveryPath === 'attach'"
          v-slot="{ inputAttrs }"
          label="钉钉审批实例 ID"
          :error="instanceIdError"
        >
          <el-input
            v-bind="inputAttrs"
            v-model="processInstanceId"
            placeholder="填写已找到的钉钉审批实例 ID"
          />
        </AccessibleFormItem>
        <AccessibleFormItem
          v-if="recoveryPath"
          v-slot="{ inputAttrs }"
          label="核对说明"
          :error="noteError"
        >
          <el-input
            v-bind="inputAttrs"
            v-model="verificationNote"
            type="textarea"
            :rows="2"
            data-testid="verification-note"
            maxlength="500"
            show-word-limit
            :placeholder="recoveryPath === 'attach'
              ? '例如：按发起人和提交日期查到审批，并核对报销表单内容一致'
              : '例如：已按发起人、提交时段和报销内容核对钉钉审批，确认未创建'"
          />
          <p class="field-help recovery-note-help">
            记录核对位置、查询时间范围和结果，随本次恢复操作保存，便于追溯。
          </p>
        </AccessibleFormItem>
        <div
          v-if="recoveryPath"
          class="settings-card-actions"
        >
          <el-button
            v-if="recoveryPath === 'attach'"
            type="primary"
            :loading="recovering"
            @click="attachInstance"
          >
            绑定审批并继续核对
          </el-button>
          <el-button
            v-else
            type="danger"
            plain
            :disabled="recovering"
            @click="confirmNotCreated"
          >
            确认未创建并清理
          </el-button>
        </div>
      </el-form>
    </details>
    <ActionableAlert
      v-if="actionError"
      :message="actionError"
      class="submission-recovery-result"
    />
    <el-alert
      v-else-if="result"
      class="submission-recovery-result"
      :type="resultType"
      :closable="false"
      :title="resultStatusLabel"
      :description="result.error ? undefined : resultDetail"
      show-icon
    >
      <template
        v-if="result.error"
        #default
      >
        <RequestErrorMessage
          :message="result.error.message"
          :request-id="result.error.requestId"
        />
      </template>
    </el-alert>
  </el-card>
</template>

<style scoped>
.recovery-details summary { cursor: pointer; color: var(--el-color-primary); }
.recovery-collapse, .recovery-details[open] .recovery-expand { display: none; }
.recovery-details[open] .recovery-collapse { display: inline; }
.recovery-intro { margin: 12px 0; }
.recovery-scope { margin-bottom: 16px; }
.recovery-paths { display: grid; width: 100%; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.recovery-paths :deep(.el-radio) { justify-content: flex-start; margin: 0; width: 100%; }
.recovery-paths--mobile :deep(.el-radio) { min-height: 44px; padding-inline: 8px; }
.recovery-note-help { width: 100%; margin: 6px 0 0; font-size: var(--expense-font-size-meta); line-height: 1.6; }
.submission-recovery-result { margin-top: 18px; overflow-wrap: anywhere; }
</style>
