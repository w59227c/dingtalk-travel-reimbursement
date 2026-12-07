<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import PendingActionButton from '@/components/PendingActionButton.vue'
import { workspaceViewport } from '@/utils/visibleAction'

const props = defineProps<{ message: string; loading: boolean; checking: boolean; refreshError?: string }>()
const emit = defineEmits<{ refresh: [event: MouseEvent] }>()
const status = computed(() => props.checking && props.refreshError ? '' : props.message)
const notice = ref<HTMLElement>()
let refreshOrigin: { button: HTMLElement; focus: Element | null; scroll: number } | undefined

function refresh(event: MouseEvent): void {
  if (event.currentTarget instanceof HTMLElement) {
    refreshOrigin = { button: event.currentTarget, focus: document.activeElement, scroll: window.scrollY }
  }
  emit('refresh', event)
}

watch(() => props.loading, loading => {
  if (loading) return
  const origin = refreshOrigin
  refreshOrigin = undefined
  if (!props.refreshError || !origin?.button.isConnected
    || document.activeElement !== origin.focus || window.scrollY !== origin.scroll) return
  const error = notice.value?.querySelector('.submission-service-refresh-error, .el-alert--error')
  const errorBox = error?.getBoundingClientRect()
  if (!errorBox?.height) return
  const bounds = workspaceViewport(origin.button)
  const room = Math.floor(origin.button.getBoundingClientRect().top - bounds.top)
  const offset = Math.min(room, Math.ceil(errorBox.bottom - bounds.bottom))
  if (offset > 0) window.scrollBy(0, offset)
}, { flush: 'post' })
</script>

<template>
  <div
    ref="notice"
    class="submission-service-notice"
  >
    <ActionableAlert
      :message="status || refreshError || ''"
      :type="status ? (checking ? 'primary' : 'warning') : 'error'"
      class="submission-status submission-service-status"
      data-testid="oa-service-notice"
    >
      <template #actions>
        <PendingActionButton
          link
          type="primary"
          :busy="loading"
          @click="refresh"
        >
          刷新服务状态
        </PendingActionButton>
      </template>
    </ActionableAlert>
    <ActionableAlert
      v-if="status && refreshError"
      :message="refreshError"
      class="submission-service-refresh-error"
      data-testid="oa-service-refresh-error"
    >
      <span class="submission-service-refresh-detail">上方保留上次检查结果。</span>
    </ActionableAlert>
  </div>
</template>

<style scoped>
.submission-service-notice { display: grid; gap: 8px; }
.submission-service-refresh-detail { display: block; }
</style>
