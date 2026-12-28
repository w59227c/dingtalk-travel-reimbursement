<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'

defineProps<{ message: string; loading?: boolean }>()
const emit = defineEmits<{ retry: [] }>()
</script>

<template>
  <ActionableAlert
    :message="message"
    omit-retry-hint
    class="admin-load-error"
  >
    <template #actions>
      <PendingActionButton
        link
        type="primary"
        :busy="Boolean(loading)"
        @click="emit('retry')"
      >
        重新加载
      </PendingActionButton>
    </template>
  </ActionableAlert>
</template>
