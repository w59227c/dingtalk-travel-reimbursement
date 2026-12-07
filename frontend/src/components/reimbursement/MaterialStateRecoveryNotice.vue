<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'

defineProps<{ message: string; busy: boolean; loading: boolean }>()
const emit = defineEmits<{ reload: [event: MouseEvent] }>()
</script>

<template>
  <ActionableAlert
    :message="message"
    class="material-state-recovery"
  >
    <template #actions>
      <PendingActionButton
        link
        type="primary"
        :busy="loading"
        :disabled="busy"
        data-testid="reconcile-material-state"
        @click="emit('reload', $event)"
      >
        核对最新报销内容
      </PendingActionButton>
    </template>
  </ActionableAlert>
</template>
