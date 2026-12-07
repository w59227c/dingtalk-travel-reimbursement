import { ElMessage } from 'element-plus'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { closeShortNotice, shortNotice } from './shortNotice'

afterEach(() => {
  closeShortNotice()
  vi.restoreAllMocks()
})

describe('shortNotice', () => {
  it('closes and reopens identical feedback without grouping it', async () => {
    const close = vi.fn()
    const info = vi.spyOn(ElMessage, 'info').mockReturnValue({ close })
    shortNotice.info('未匹配到行程单')
    shortNotice.info('未匹配到行程单')
    expect(close).toHaveBeenCalledOnce()
    expect(info).toHaveBeenCalledOnce()
    await nextTick()
    expect(info).toHaveBeenCalledTimes(2)
    expect(info.mock.lastCall?.[0]).toMatchObject({ message: '未匹配到行程单', customClass: 'short-notice' })
  })

  it('replaces a visible message with the newest result and ignores an old close event', async () => {
    const close = vi.fn()
    const info = vi.spyOn(ElMessage, 'info').mockReturnValue({ close })
    const warning = vi.spyOn(ElMessage, 'warning').mockReturnValue({ close: vi.fn() })
    const errorClose = vi.fn()
    const error = vi.spyOn(ElMessage, 'error').mockReturnValue({ close: errorClose })
    shortNotice.info('未匹配到行程单')
    shortNotice.warning('请等待材料处理完成')
    shortNotice.error('日志导出失败，请重试')
    await nextTick()
    expect(close).toHaveBeenCalledOnce()
    expect(warning).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledOnce()
    const previous = info.mock.lastCall?.[0] as { onClose: () => void }
    previous.onClose()
    closeShortNotice()
    expect(errorClose).toHaveBeenCalledOnce()
  })

  it('uses a fade without vertical motion for notices placed below a dialog header', () => {
    const info = vi.spyOn(ElMessage, 'info').mockReturnValue({ close: vi.fn() })
    shortNotice.info('未匹配到行程单', { offset: 64 })
    expect(info).toHaveBeenCalledWith(expect.objectContaining({
      offset: 64,
      customClass: 'short-notice short-notice--offset',
    }))
  })
})
