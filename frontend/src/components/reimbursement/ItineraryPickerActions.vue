<script setup lang="ts">
import { ref, watch } from 'vue'
import PendingActionButton from '@/components/PendingActionButton.vue'

const props = defineProps<{
  matchDisabled?: boolean
  uploadDisabled: boolean
  uploading: boolean
  uploadHintId?: string
  uploadFailureTooltip?: string
  editor?: boolean
  mobile?: boolean
}>()
const emit = defineEmits<{ match: [event: MouseEvent]; upload: [] }>()
const uploadTrigger = ref<HTMLElement>()

watch(() => props.uploadDisabled && !props.uploading, (blocked) => {
  const trigger = uploadTrigger.value
  if (blocked && trigger?.contains(document.activeElement)) trigger.focus({ preventScroll: true })
})
</script>

<template>
  <div
    class="itinerary-picker-actions"
    :class="{ 'itinerary-picker-actions--mobile-editor': editor && mobile }"
  >
    <el-button
      type="primary"
      plain
      :disabled="matchDisabled"
      aria-label="自动匹配行程单"
      @click="emit('match', $event)"
    >
      自动匹配
    </el-button>
    <el-tooltip
      :disabled="mobile || !uploadFailureTooltip"
      :content="uploadFailureTooltip"
      :trigger="['hover', 'focus']"
      :show-after="250"
      placement="top"
    >
      <span
        ref="uploadTrigger"
        class="itinerary-upload-trigger"
        :tabindex="!mobile && uploadFailureTooltip ? 0 : -1"
        :role="uploadDisabled && !uploading ? 'group' : undefined"
        :aria-label="uploadDisabled && !uploading ? '上传行程单' : undefined"
        :aria-describedby="uploadDisabled && !uploading ? uploadHintId : undefined"
      >
        <PendingActionButton
          :busy="uploading"
          :type="uploadFailureTooltip ? 'default' : 'primary'"
          plain
          :disabled="uploadDisabled"
          :aria-describedby="uploadHintId"
          data-testid="editor-itinerary-upload"
          @click="emit('upload')"
        >
          上传行程单
        </PendingActionButton>
      </span>
    </el-tooltip>
  </div>
</template>

<style scoped>
.itinerary-picker-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  max-width: 100%;
}
.itinerary-upload-trigger { display: inline-flex; }
.itinerary-upload-trigger[tabindex='0'] :deep(.el-button:disabled) { pointer-events: none; }
.itinerary-upload-trigger:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
  border-radius: var(--el-border-radius-base);
}
.itinerary-picker-actions--mobile-editor :deep(.el-button) { min-height: 44px; }
</style>
