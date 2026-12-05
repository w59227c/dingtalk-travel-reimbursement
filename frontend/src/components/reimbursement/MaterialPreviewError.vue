<script setup lang="ts">
import { nextTick } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'

const props = defineProps<{
  message: string
  loading: boolean
  retry: () => Promise<void>
  focusPreview: () => void
}>()

async function retryPreview(event: MouseEvent): Promise<void> {
  const button = event.currentTarget
  const hadFocus = button instanceof HTMLElement && document.activeElement === button
  await props.retry()
  await nextTick()
  if (hadFocus && !button.isConnected && document.activeElement === document.body) props.focusPreview()
}
</script>

<template>
  <ActionableAlert
    :message="message"
    class="receipt-preview-error"
    omit-retry-hint
  >
    <template #actions>
      <PendingActionButton
        type="primary"
        link
        :busy="loading"
        @click="retryPreview"
      >
        重试预览
      </PendingActionButton>
    </template>
  </ActionableAlert>
</template>

<style scoped>
.receipt-preview-error { flex: none; }
.receipt-preview-error:not(:last-child) { margin-bottom: 8px; }
</style>
