<script setup lang="ts">
import type { ButtonInstance } from 'element-plus'
import { ref, useId } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import type { ExpenseItem } from '@/types/expenses'
import type { ReimbursementDraftFile } from '@/types/reimbursements'
import type { ItineraryFileOption } from '@/utils/itineraryPresentation'
import ItineraryPickerActions from './ItineraryPickerActions.vue'
import ProofMaterialList from './ProofMaterialList.vue'

defineProps<{
  label: string
  item?: ExpenseItem
  appendTo?: HTMLElement
  files: ReimbursementDraftFile[]
  mobile: boolean
  disabled: boolean
  confirmDisabled: boolean
  previewLoading: boolean
  uploadReason: string
  uploading: boolean
  uploadTestId: string
  itineraryOptions?: readonly ItineraryFileOption[]
  itineraryMatchDisabled?: boolean
  error?: string
}>()
const emit = defineEmits<{
  upload: []
  matchItinerary: [event: MouseEvent]
  confirm: []
  preview: [file: ReimbursementDraftFile]
  closeAutoFocus: []
  closed: []
}>()
const visible = defineModel<boolean>({ required: true })
const selected = defineModel<string[]>('selected', { required: true })
const uploadHintId = useId()
const confirmButton = ref<ButtonInstance>()
const list = ref<InstanceType<typeof ProofMaterialList>>()
defineExpose({
  focusConfirm: () => confirmButton.value?.ref?.focus({ preventScroll: true }),
  revealMatch: (id: string) => list.value?.revealMatch(id),
})
</script>

<template>
  <el-dialog
    v-model="visible"
    class="material-association-dialog"
    :class="{ 'material-association-dialog--mobile': mobile }"
    body-class="material-association-body"
    :title="`关联${label}`"
    width="min(560px, calc(100% - 24px))"
    top="max(12px, (100dvh - 560px) / 2)"
    :append-to="appendTo"
    data-testid="proof-association-dialog"
    @close-auto-focus="emit('closeAutoFocus')"
    @closed="emit('closed')"
  >
    <div class="material-association-content">
      <div
        v-if="item"
        class="material-association-summary"
        :data-testid="itineraryOptions ? 'itinerary-picker-summary' : 'proof-picker-summary'"
      >
        <span>{{ item.displayDate || '日期待补充' }}</span>
        <strong>{{ item.description || '本笔费用' }}</strong>
        <b>{{ item.amount ? `¥${item.amount}` : '金额待补充' }}</b>
      </div>
      <div class="material-association-heading">
        <span>对应{{ label }}</span>
        <div>
          <ItineraryPickerActions
            v-if="itineraryOptions"
            :match-disabled="itineraryMatchDisabled"
            :upload-disabled="disabled || Boolean(uploadReason)"
            :uploading="uploading"
            :upload-hint-id="uploadReason && !uploading ? uploadHintId : undefined"
            @match="emit('matchItinerary', $event)"
            @upload="emit('upload')"
          />
          <PendingActionButton
            v-else
            plain
            type="primary"
            :disabled="disabled || Boolean(uploadReason)"
            :busy="uploading"
            :aria-describedby="uploadReason && !uploading ? uploadHintId : undefined"
            :data-testid="uploadTestId"
            @click="emit('upload')"
          >
            上传{{ label }}
          </PendingActionButton>
        </div>
      </div>
      <el-form
        class="material-association-form"
        :disabled="disabled"
        @submit.prevent
      >
        <ProofMaterialList
          v-if="visible && (files.length || selected.length)"
          ref="list"
          v-model="selected"
          :files="files"
          :label="label"
          :mobile="mobile"
          :preview-loading="previewLoading"
          :itinerary-options="itineraryOptions"
          @preview="emit('preview', $event)"
        />
        <p
          v-if="uploadReason && !uploading"
          :id="uploadHintId"
          class="field-help"
        >
          {{ uploadReason }}
        </p>
        <p
          v-else-if="!files.length && !uploading"
          class="field-help"
        >
          还没有可关联的{{ label }}，请先上传。
        </p>
      </el-form>
    </div>
    <div
      class="material-association-feedback"
      role="group"
      aria-label="材料操作结果"
    >
      <ActionableAlert
        v-if="error"
        :message="error"
      />
      <slot name="status" />
    </div>
    <template #footer>
      <div class="material-association-footer">
        <span
          class="field-help"
          role="status"
        >{{ selected.length ? `已选 ${selected.length} 份` : '' }}</span>
        <div>
          <el-button @click="visible = false">
            取消
          </el-button>
          <el-button
            ref="confirmButton"
            type="primary"
            :disabled="confirmDisabled"
            @click="emit('confirm')"
          >
            确认关联
          </el-button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
:global(.material-association-dialog) {
  display: flex;
  flex-direction: column;
  max-height: min(560px, calc(100dvh - 24px));
  margin-bottom: 0;
}
:global(.material-association-dialog > :is(.el-dialog__header, .el-dialog__footer)) { flex: none; }
:global(.material-association-body) {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}
.material-association-content {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  --proof-list-overscroll-y: auto;
}
.material-association-feedback {
  flex: none;
  max-block-size: min(160px, 28dvh);
  overflow: auto;
  overscroll-behavior: contain;
}
.material-association-feedback:not(:empty) { margin-block-start: 8px; }
.material-association-summary {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 3px 12px;
  margin-bottom: 16px;
  padding: 12px;
  background: var(--el-fill-color-light);
  border-radius: 8px;
  overflow-wrap: anywhere;
}
.material-association-summary span { grid-column: 1; color: var(--el-text-color-regular); font-size: var(--expense-font-size-supporting); }
.material-association-summary strong { grid-column: 1; }
.material-association-summary b { grid-area: 1 / 2 / 3 / 3; font-variant-numeric: tabular-nums; }
.material-association-heading,
.material-association-heading > div,
.material-association-footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.material-association-heading { margin-bottom: 8px; }
.material-association-heading > div,
.material-association-footer > div { margin-inline-start: auto; }
.material-association-heading :deep(.el-button) { margin-inline-start: 0; }
.material-association-footer { justify-content: space-between; }
.material-association-footer .field-help { margin: 0; }
@media (max-width: 640px), (pointer: coarse) {
  :global(.material-association-dialog--mobile :is(.material-association-heading, .material-association-footer) .el-button) {
    min-height: 40px;
    padding-inline: 11px;
  }
}
</style>
