<script setup lang="ts">
import { computed } from 'vue'
import MaterialPreviewContent from '../preview/MaterialPreviewContent.vue'
import { useMaterialPreview } from '../preview/useMaterialPreview'
import { useReimbursementDraftStore } from '@/stores/reimbursementDraft'
import type { ReimbursementDraftFile } from '@/types/reimbursements'

const props = defineProps<{ submitted: boolean }>()
const emit = defineEmits<{ closed: [] }>()
const drafts = useReimbursementDraftStore()
const previewOptions = {
  draftId: () => drafts.currentDraft?.id,
  files: () => drafts.files,
  submitted: () => props.submitted,
}
const materialPreview = useMaterialPreview(previewOptions)
let materialPreviewOpener: HTMLElement | null = null
async function openMaterialPreview(file: ReimbursementDraftFile | undefined): Promise<void> {
  const opener = document.activeElement
  const opening = materialPreview.open(file)
  if (materialPreview.state.visible && opener instanceof HTMLButtonElement) materialPreviewOpener = opener
  await opening
}

function restoreMaterialPreviewFocus(): void {
  emit('closed')
  if (materialPreview.state.visible) return
  const opener = materialPreviewOpener
  materialPreviewOpener = null
  if (opener?.isConnected && !opener.matches(':disabled')) opener.focus({ preventScroll: true })
}
const preview = materialPreview.state

defineExpose({
  open: openMaterialPreview,
  loading: computed(() => preview.loading),
  visible: computed(() => preview.visible),
})
</script>

<template>
  <el-dialog
    :model-value="preview.visible"
    :title="`票据预览：${preview.name}`"
    width="min(960px, calc(100% - 24px))"
    top="4vh"
    class="material-review-dialog receipt-preview-dialog"
    body-class="material-review-dialog__body"
    destroy-on-close
    @close="materialPreview.close"
    @closed="restoreMaterialPreviewFocus"
  >
    <MaterialPreviewContent
      class="receipt-preview--standalone"
      :controller="materialPreview"
    />
  </el-dialog>
</template>
