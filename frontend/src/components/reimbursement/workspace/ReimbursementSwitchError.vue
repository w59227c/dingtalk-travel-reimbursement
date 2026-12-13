<script setup lang="ts">
import { Close } from '@element-plus/icons-vue'
import ActionableAlert from '@/components/ActionableAlert.vue'

defineProps<{ mobile: boolean; message: string }>()
const emit = defineEmits<{ dismiss: [] }>()
</script>

<template>
  <ActionableAlert
    class="workspace-notice-inline-action"
    :class="mobile ? 'reimbursement-switch-error--mobile' : 'reimbursement-switch-error'"
    :message="message"
    omit-retry-hint
  >
    <template
      v-if="mobile"
      #context
    >
      <strong class="mobile-switch-error-title">切换报销人失败</strong>
    </template>
    <template #actions>
      <el-button
        link
        class="reimbursement-switch-dismiss"
        :icon="Close"
        aria-label="收起提示"
        title="收起提示"
        :data-workspace-notice-action="mobile ? '' : undefined"
        @click="emit('dismiss')"
      />
    </template>
  </ActionableAlert>
</template>

<style scoped>
.reimbursement-switch-error {
  position: absolute;
  z-index: 11;
  inset-inline-start: 0;
  top: calc(100% + 8px);
  width: min(360px, 100%);
  max-block-size: var(--switch-error-space, none);
  overflow: auto;
  box-shadow: var(--el-box-shadow-light);
}
.mobile-switch-error-title { display: block; }
.reimbursement-switch-error--mobile { max-block-size: min(180px, 40dvh); overflow: auto; }
@media (min-width: 360px) {
  .reimbursement-page .workspace-notice-inline-action :deep(.el-alert__title) { grid-column: 2; }
  .reimbursement-page .workspace-notice-inline-action :deep(.el-alert__description) {
    grid-area: 1 / 3;
    margin: 0;
    margin-inline-start: 4px;
  }
}
.reimbursement-switch-dismiss { width: 36px; min-height: 36px; }
</style>
