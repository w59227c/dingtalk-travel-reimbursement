<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'

defineProps<{ message: string; loading: boolean; checking: boolean }>()
const emit = defineEmits<{ refresh: [] }>()
</script>

<template>
  <ActionableAlert
    :message="message"
    :type="checking ? 'primary' : 'warning'"
    class="submission-status submission-service-status"
    data-testid="oa-service-notice"
  >
    <template #actions>
      <el-button
        link
        type="primary"
        :loading="loading"
        @click="emit('refresh')"
      >
        刷新服务状态
      </el-button>
    </template>
  </ActionableAlert>
</template>
