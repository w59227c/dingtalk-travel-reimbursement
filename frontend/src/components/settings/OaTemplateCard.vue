<script setup lang="ts">
import SettingsLoadError from './SettingsLoadError.vue'

defineProps<{
  title: string
  description: string
  version: number | null
  versionLabel: string
  loading: boolean
  inspecting: boolean
  loadError: string
  status: {
    label: string
    detail: string
    alertType: 'success' | 'warning' | 'info' | 'error'
    tagType?: 'success' | 'warning' | 'info' | 'danger'
  }
}>()
const emit = defineEmits<{ retry: [] }>()
</script>

<template>
  <el-card
    shadow="never"
    class="oa-template-card"
  >
    <h2 class="visually-hidden">
      {{ title }}
    </h2>
    <SettingsLoadError
      v-if="loadError"
      :message="loadError"
      :loading="loading"
      @retry="emit('retry')"
    />
    <template v-else>
      <div
        v-loading="loading || inspecting"
        class="oa-template-read-result"
        role="group"
        aria-label="模板读取结果"
        :aria-busy="loading || inspecting"
      >
        <div class="oa-template-heading">
          <div class="oa-template-status">
            <el-tag :type="loading ? 'info' : status.tagType ?? (status.alertType === 'error' ? 'danger' : status.alertType)">
              {{ loading ? '读取中' : status.label }}
            </el-tag>
            <span v-if="version !== null">{{ versionLabel }} {{ version }}</span>
          </div>
          <span>{{ description }}</span>
        </div>
        <el-alert
          v-if="status.detail"
          :title="status.detail"
          :type="status.alertType"
          show-icon
          :closable="false"
        />
        <slot name="summary" />
      </div>
      <slot />
    </template>
  </el-card>
</template>

<style scoped>
.oa-template-card {
  margin: 0;
  border-radius: 8px;
}

.oa-template-heading, .oa-template-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  color: var(--expense-supporting-text-color);
  font-size: var(--expense-font-size-supporting);
}

.oa-template-heading { justify-content: space-between; }
.oa-template-heading + .el-alert { margin-top: 8px; }

.oa-template-read-result {
  position: relative;
  isolation: isolate;
  margin-bottom: 16px;
}

.oa-template-read-result > :slotted(.oa-template-schema-summary) { margin: 8px 0 0; }
</style>
