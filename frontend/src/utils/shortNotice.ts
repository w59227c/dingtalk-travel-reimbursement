import { ElMessage, type MessageHandler } from 'element-plus'
import { h, nextTick } from 'vue'
import { splitRequestError } from '@/api/errors'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'

type NoticeType = 'info' | 'success' | 'warning' | 'error'
type NoticeOptions = { duration?: number; offset?: number; showClose?: boolean }
let current: { handler?: MessageHandler } | undefined

function show(type: NoticeType, message: string, options?: NoticeOptions): void {
  const previous = current
  const notice: { handler?: MessageHandler } = {}
  current = notice
  const open = () => {
    if (current !== notice) return
    notice.handler = ElMessage[type]({
      ...options,
      message: splitRequestError(message).requestId ? h(RequestErrorMessage, { message, inline: true }) : message,
      customClass: options?.offset === undefined ? 'short-notice' : 'short-notice short-notice--offset',
      onClose: () => { if (current === notice) current = undefined },
    })
  }
  if (!previous) open()
  else {
    previous.handler?.close()
    // Let Element Plus remove the old instance before it calculates the next message's offset.
    void nextTick(open)
  }
}

export const shortNotice = {
  info: (message: string, options?: NoticeOptions) => show('info', message, options),
  success: (message: string, options?: NoticeOptions) => show('success', message, options),
  warning: (message: string, options?: NoticeOptions) => show('warning', message, options),
  error: (message: string, options?: NoticeOptions) => show('error', message, options),
}

export function closeShortNotice(): void {
  current?.handler?.close()
  current = undefined
}
