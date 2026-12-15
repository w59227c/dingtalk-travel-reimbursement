<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'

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
      <el-button
        link
        type="primary"
        :loading="loading"
        @click="emit('retry')"
      >
        重新加载
      </el-button>
    </template>
  </ActionableAlert>
</template>
