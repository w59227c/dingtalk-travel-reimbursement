import { ElMessage } from 'element-plus'
import { h } from 'vue'
import { splitRequestError } from '@/api/errors'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'

export function showRequestError(message: string): void {
  if (!splitRequestError(message).requestId) {
    ElMessage.error(message)
    return
  }
  ElMessage.error({ message: h(RequestErrorMessage, { message, inline: true }) })
}
