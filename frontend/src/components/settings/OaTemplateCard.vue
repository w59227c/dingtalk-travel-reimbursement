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
    <template #header>
      <div class="oa-template-heading">
        <div>
          <h2>{{ title }}</h2>
          <p>{{ description }}</p>
        </div>
        <div class="oa-template-status">
          <el-tag :type="loading ? 'info' : status.tagType ?? (status.alertType === 'error' ? 'danger' : status.alertType)">
            {{ loading ? '读取中' : status.label }}
          </el-tag>
          <span v-if="version !== null">{{ versionLabel }} {{ version }}</span>
        </div>
      </div>
    </template>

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
        <el-alert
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

.oa-template-heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.oa-template-heading h2 {
  margin: 0;
}

.oa-template-heading p {
  margin: 6px 0 0;
  color: var(--el-text-color-secondary);
  line-height: 1.6;
}

.oa-template-status {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 8px;
  color: var(--el-text-color-secondary);
  font-size: var(--expense-font-size-supporting);
}

.oa-template-read-result {
  position: relative;
  isolation: isolate;
  margin-bottom: 16px;
}

.oa-template-read-result > :slotted(.oa-template-schema-summary) { margin: 8px 0 0; }

@media (max-width: 720px) {
  .oa-template-heading { flex-direction: column; }
}
</style>
