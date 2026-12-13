import ElementPlus from 'element-plus'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'

import ReviewAttachmentPreview from './ReviewAttachmentPreview.vue'

const drafts = vi.hoisted(() => ({
  readAttachmentPreview: vi.fn(async () => undefined),
  downloadExcelPreview: vi.fn(async () => undefined),
  openExcelPreviewInDingTalk: vi.fn(async () => undefined),
}))

vi.mock('@/stores/reimbursementDraft', () => ({ useReimbursementDraftStore: () => drafts }))

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

it.each([false, true])('downloads the original workbook from the in-page viewer, mobile=%s', async mobile => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('DingTalk/8.0')
  const wrapper = mount(ReviewAttachmentPreview, {
    props: { modelValue: true, attachment: { name: '报销单.xlsx', kind: 'excel' }, mobile },
    global: { plugins: [ElementPlus], stubs: { ElDialog: { template: '<div><slot /></div>' } } },
  })
  await flushPromises()
  expect(drafts.readAttachmentPreview).toHaveBeenCalledWith('excel', expect.any(AbortSignal))
  const action = wrapper.get('.attachment-download')
  expect(action.text()).toBe('下载')
  await action.trigger('click')
  expect(drafts.openExcelPreviewInDingTalk).not.toHaveBeenCalled()
  expect(drafts.downloadExcelPreview).toHaveBeenCalledOnce()
  wrapper.unmount()
})

it.each([false, true])('keeps the download in progress after a preview failure, mobile=%s', async mobile => {
  drafts.readAttachmentPreview.mockRejectedValueOnce(new Error('合成报销单预览暂不可用'))
  let finishDownload!: (value: undefined) => void
  drafts.downloadExcelPreview.mockReturnValueOnce(new Promise(resolve => { finishDownload = resolve }))
  const wrapper = mount(ReviewAttachmentPreview, {
    props: { modelValue: true, attachment: { name: '报销单.xlsx', kind: 'excel' }, mobile },
    global: { plugins: [ElementPlus], stubs: { ElDialog: { template: '<div><slot /></div>' } } },
  })
  await flushPromises()
  const retry = wrapper.get('.receipt-preview-error button')
  await wrapper.get('.attachment-download').trigger('click')
  expect(retry.attributes('disabled')).toBeDefined()
  await retry.trigger('click')
  expect(drafts.readAttachmentPreview).toHaveBeenCalledOnce()

  finishDownload(undefined)
  await flushPromises()
  expect(retry.attributes('disabled')).toBeUndefined()
  await retry.trigger('click')
  expect(drafts.readAttachmentPreview).toHaveBeenCalledTimes(2)
  expect(wrapper.find('.attachment-download-error').exists()).toBe(false)
  wrapper.unmount()
})
