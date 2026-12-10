<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { downloadBlob } from '@/api/excel'
import { apiErrorMessage } from '@/api/errors'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import ClientPdfPreview from './ClientPdfPreview.vue'
import DocumentPreviewPane from './DocumentPreviewPane.vue'

const props = defineProps<{
  attachment: { name: string; kind: 'bundle' | 'excel' }
  mobile: boolean
}>()
const drafts = useReimbursementDraftStore()
const visible = defineModel<boolean>({ required: true })
const emit = defineEmits<{ closed: [] }>()
const source = shallowRef<Blob>()
const reader = ref<InstanceType<typeof ClientPdfPreview>>()
const loading = ref(false)
const downloading = ref(false)
const error = ref('')
const downloadError = ref('')
let controller: AbortController | undefined

async function loadPreview(): Promise<void> {
  if (downloading.value) return
  controller?.abort()
  const request = new AbortController()
  controller = request
  source.value = undefined
  loading.value = true
  try {
    const content = await drafts.readAttachmentPreview(props.attachment.kind, request.signal)
    if (!request.signal.aborted && content) {
      error.value = ''
      source.value = content
    }
  } catch (cause) {
    if (!request.signal.aborted) {
      error.value = drafts.mutationError || apiErrorMessage(cause, '附件暂时无法预览，请重试。')
      if (!drafts.revisionConflict && drafts.mutationError === error.value) drafts.mutationError = ''
    }
  } finally {
    if (controller === request) loading.value = false
  }
}

async function downloadOriginal(): Promise<void> {
  if (loading.value || downloading.value) return
  if (props.attachment.kind === 'bundle') {
    if (source.value) downloadBlob(source.value, props.attachment.name)
    return
  }
  downloading.value = true
  downloadError.value = ''
  try {
    await drafts.downloadExcelPreview()
  } catch (cause) {
    downloadError.value = drafts.mutationError || apiErrorMessage(cause, '附件下载失败，请重试。')
    if (!drafts.revisionConflict && drafts.mutationError === downloadError.value) drafts.mutationError = ''
  } finally {
    downloading.value = false
  }
}

watch(visible, open => {
  if (open) void loadPreview()
  else controller?.abort()
}, { immediate: true })
onBeforeUnmount(() => controller?.abort())
</script>

<template>
  <el-dialog
    v-model="visible"
    class="attachment-preview-dialog"
    :title="attachment.name"
    :fullscreen="mobile"
    width="min(900px, calc(100% - 24px))"
    align-center
    append-to-body
    @closed="emit('closed')"
  >
    <DocumentPreviewPane
      class="attachment-preview-area"
      :class="{ 'attachment-preview-area--mobile': mobile }"
      :zoom="reader?.zoom"
      :page="reader?.pageNumber"
      :page-count="reader?.pageCount"
      :zoom-busy="reader?.toolbarBusy"
      :zoom-disabled="!reader || Boolean(error)"
      :loading="loading"
      :error="error"
      :retry="loadPreview"
      :retry-disabled="downloading"
      @zoom="reader?.changeZoom($event)"
      @focus-preview="reader?.focusPreview()"
    >
      <template #actions>
        <PendingActionButton
          class="attachment-download"
          type="primary"
          plain
          size="small"
          :busy="downloading"
          :disabled="loading || (attachment.kind === 'bundle' && !source)"
          @click="downloadOriginal"
        >
          下载
        </PendingActionButton>
      </template>
      <ClientPdfPreview
        v-if="source && !error"
        ref="reader"
        :source="source"
        @failed="error = $event"
      />
      <template #notice>
        <ActionableAlert
          v-if="downloadError"
          class="attachment-download-error"
          :message="downloadError"
          omit-retry-hint
        />
      </template>
    </DocumentPreviewPane>
  </el-dialog>
</template>

<style scoped>
.attachment-preview-area { height: min(64dvh, 680px); }
.attachment-preview-area--mobile { height: 100%; }
:global(.attachment-preview-dialog.is-fullscreen) {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
:global(.attachment-preview-dialog.is-fullscreen > .el-dialog__body) {
  flex: 1;
  min-height: 0;
}
.attachment-download { min-inline-size: 64px; }
.attachment-download-error { flex: none; margin-top: 8px; }
</style>
