<script setup lang="ts">
import { Download } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { apiErrorMessage } from '@/api/errors'
import { downloadBlob } from '@/api/excel'
import { exportDiagnosticLogs, type DiagnosticExportSelection } from '@/api/requestDiagnostics'
import { useAuthStore } from '@/stores/auth'

const props = defineProps<{ selection: DiagnosticExportSelection; compact?: boolean }>()
const auth = useAuthStore()
const loading = ref(false)
let controller: AbortController | undefined
const labels = {
  requests: '请求记录',
  request: '请求时间线',
  system: '系统事件',
}
const action = computed(() => props.compact ? '导出此请求日志' : '导出日志')

function cancel(): void {
  controller?.abort()
  controller = undefined
  loading.value = false
}

watch([() => auth.isAdmin, () => auth.session?.csrfToken], cancel, { flush: 'sync' })
onBeforeUnmount(cancel)

async function download(): Promise<void> {
  if (controller || !auth.isAdmin) return
  const selection = props.selection
  const pending = new AbortController()
  controller = pending
  loading.value = true
  try {
    const report = await exportDiagnosticLogs(selection, pending.signal)
    if (controller !== pending) return
    const count = report.scope === 'system' ? report.systemEvents.length : report.requests.length
    if (!count) {
      ElMessage.info('所选范围内暂无可导出的日志')
      return
    }
    const timestamp = report.generatedAt.slice(0, 19).replaceAll(':', '-') + 'Z'
    const filename = `报销排查-${labels[report.scope]}-${timestamp}.private.json`
    downloadBlob(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }), filename)
    if (report.eventLimitReached || ('requestLimitReached' in report && report.requestLimitReached)) {
      ElMessage.warning({ message: '已导出部分日志，文件内已标明达到导出上限。', showClose: true })
    }
  } catch (failure) {
    if (controller === pending) {
      ElMessage.error({ message: apiErrorMessage(failure, '日志导出失败，请重试'), showClose: true })
    }
  } finally {
    if (controller === pending) cancel()
  }
}
</script>

<template>
  <el-button
    class="diagnostic-export-button"
    :type="compact ? 'primary' : 'default'"
    :link="compact"
    :plain="!compact"
    :icon="Download"
    :aria-label="action"
    :title="compact ? action : undefined"
    :loading="loading"
    @click="download"
  >
    <template v-if="!compact">
      {{ action }}
    </template>
  </el-button>
</template>
