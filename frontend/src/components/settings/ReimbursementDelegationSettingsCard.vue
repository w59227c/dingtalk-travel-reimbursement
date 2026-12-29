<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'
import { ElMessageBox } from 'element-plus'
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import { apiErrorCode, apiErrorMessage } from '@/api/errors'
import { getReimbursementDelegationSettings, updateReimbursementDelegationSettings } from '@/api/settings'
import type { ReimbursementDelegationSettings } from '@/api/settings'
import DirectoryGrantField from '@/components/settings/DirectoryGrantField.vue'
import { useAuthStore } from '@/stores/auth'

defineProps<{ mobile?: boolean }>()

const auth = useAuthStore()
const snapshot = ref<ReimbursementDelegationSettings | null>(null)
const employeeUserIds = ref<string[]>([])
const departmentIds = ref<string[]>([])
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const readFailed = ref(false)
const conflict = ref(false)
const notice = ref('')
let activeRequest: AbortController | undefined

const formValue = computed(() => ({
  employeeUserIds: [...employeeUserIds.value].sort(),
  departmentIds: [...departmentIds.value].sort(),
}))
const dirty = computed(() => snapshot.value !== null
  && (JSON.stringify(formValue.value.employeeUserIds) !== JSON.stringify([...snapshot.value.employeeUserIds].sort())
    || JSON.stringify(formValue.value.departmentIds) !== JSON.stringify([...snapshot.value.departmentIds].sort())))
const canSave = computed(() => !loading.value && !saving.value && !conflict.value
  && (dirty.value || snapshot.value?.valid === false))
defineExpose({ hasUnsavedChanges: dirty, isSaving: saving })
watch(formValue, () => { notice.value = '' }, { flush: 'sync' })

function adopt(value: ReimbursementDelegationSettings): void {
  conflict.value = false
  snapshot.value = value
  employeeUserIds.value = [...value.employeeUserIds]
  departmentIds.value = [...value.departmentIds]
}

async function load(): Promise<void> {
  if (loading.value || saving.value || !auth.isAdmin) return
  const request = new AbortController()
  activeRequest = request
  loading.value = true
  error.value = ''
  readFailed.value = false
  notice.value = ''
  try {
    const next = await getReimbursementDelegationSettings(request.signal)
    if (!request.signal.aborted) adopt(next)
  } catch (cause) {
    if (!request.signal.aborted) {
      readFailed.value = true
      error.value = apiErrorMessage(cause, '代报权限加载失败，请重试')
    }
  } finally {
    if (activeRequest === request) {
      activeRequest = undefined
      loading.value = false
    }
  }
}

async function reload(): Promise<void> {
  if (loading.value || saving.value) return
  const original = snapshot.value
  if (dirty.value) {
    try {
      await ElMessageBox.confirm('重新加载会舍弃当前未保存的授权名单。', '重新加载代报权限', {
        type: 'warning', confirmButtonText: '重新加载', cancelButtonText: '保留当前输入',
      })
    } catch { return }
  }
  if (snapshot.value === original) await load()
}

async function save(): Promise<void> {
  if (!snapshot.value || !canSave.value || !auth.isAdmin) return
  const request = new AbortController()
  activeRequest = request
  saving.value = true
  error.value = ''
  readFailed.value = false
  notice.value = ''
  const value = { ...formValue.value, revision: snapshot.value.revision }
  const inputs = JSON.stringify(formValue.value)
  try {
    const saved = await updateReimbursementDelegationSettings(value, request.signal)
    if (request.signal.aborted) return
    if (JSON.stringify(formValue.value) === inputs) {
      adopt(saved)
      notice.value = '代报权限已保存'
    } else {
      snapshot.value = saved
      notice.value = '已保存，当前名单还有修改未保存'
    }
    void auth.refreshMe().catch(() => { /* The next authenticated request checks the saved grant. */ })
  } catch (cause) {
    if (request.signal.aborted) return
    conflict.value = apiErrorCode(cause) === 'SETTINGS_REVISION_CONFLICT'
    error.value = apiErrorMessage(cause, '代报权限保存失败，请重试')
  } finally {
    if (activeRequest === request) {
      activeRequest = undefined
      saving.value = false
    }
  }
}

watch(
  () => [auth.session?.operator?.userId ?? auth.session?.user.userId, auth.isAdmin] as const,
  ([userId, admin], previous) => {
    if (previous?.[0] === userId && previous?.[1] === admin) return
    activeRequest?.abort()
    activeRequest = undefined
    snapshot.value = null
    conflict.value = false
    employeeUserIds.value = []
    departmentIds.value = []
    loading.value = false
    saving.value = false
    error.value = ''
    readFailed.value = false
    notice.value = ''
    if (admin) void load()
  },
  { immediate: true, flush: 'sync' },
)
onBeforeUnmount(() => activeRequest?.abort())
</script>

<template>
  <el-card
    id="reimbursement-delegation"
    shadow="never"
    class="settings-config-card"
    role="region"
    aria-labelledby="reimbursement-delegation-heading"
    tabindex="-1"
  >
    <template #header>
      <div class="settings-card-heading">
        <h2 id="reimbursement-delegation-heading">
          代报权限
        </h2>
      </div>
    </template>
    <p class="field-help settings-card-intro">
      所选员工及所选部门的直接成员可以为同事办理差旅报销。经办人只能关联抄送给自己的已通过出差审批。
    </p>
    <div>
      <div class="settings-card-row">
        <p class="settings-card-label">
          按员工授权
        </p>
        <DirectoryGrantField
          v-model="employeeUserIds"
          kind="employee"
          :mobile="mobile"
          label="按员工授权"
          :disabled="loading || saving || !snapshot"
          inline
        />
      </div>
      <div class="settings-card-row">
        <p class="settings-card-label">
          按部门授权
        </p>
        <DirectoryGrantField
          v-model="departmentIds"
          kind="department"
          :mobile="mobile"
          label="按部门授权"
          :disabled="loading || saving || !snapshot"
          inline
        />
      </div>
    </div>
    <ActionableAlert
      v-if="readFailed"
      :message="error"
      omit-retry-hint
      class="settings-card-feedback"
    >
      <template #actions>
        <el-button
          link
          type="primary"
          aria-label="重新加载代报权限"
          :disabled="saving"
          :loading="loading"
          @click="reload"
        >
          重新加载
        </el-button>
      </template>
    </ActionableAlert>
    <ActionableAlert
      v-else-if="error"
      :message="error"
      omit-retry-hint
      class="settings-card-feedback"
    />
    <ActionableAlert
      v-else-if="snapshot?.valid === false"
      message="代报权限配置损坏，已暂停代报。请重新授权并保存，保存空名单将关闭全部代报权限。"
      omit-retry-hint
      class="settings-card-feedback"
    />
    <div class="settings-card-actions">
      <p
        v-if="notice"
        class="field-help"
        role="status"
      >
        {{ notice }}
      </p>
      <div class="settings-card-buttons">
        <el-button
          v-if="!readFailed"
          link
          type="primary"
          aria-label="重新加载代报权限"
          :disabled="saving"
          :loading="loading"
          @click="reload"
        >
          重新加载
        </el-button>
        <el-button
          type="primary"
          :disabled="!canSave"
          :loading="saving"
          @click="save"
        >
          保存代报权限
        </el-button>
      </div>
    </div>
  </el-card>
</template>
