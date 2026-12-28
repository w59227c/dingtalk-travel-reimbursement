<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'

defineProps<{ message: string; reloadBlock: string }>()
defineEmits<{ reload: [] }>()
</script>

<template>
  <ActionableAlert :message="message">
    <span v-if="reloadBlock">{{ reloadBlock }}。</span>
    <template #actions>
      <el-button
        type="primary"
        link
        :disabled="Boolean(reloadBlock)"
        @click="$emit('reload')"
      >
        刷新页面
      </el-button>
    </template>
  </ActionableAlert>
</template>
