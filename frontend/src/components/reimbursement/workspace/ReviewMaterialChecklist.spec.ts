import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia } from 'pinia'
import { reactive, ref } from 'vue'
import { expect, it } from 'vitest'

import { reimbursementFileFixture } from '@/tests/fixtures/reimbursements'
import ReviewMaterialChecklist from './ReviewMaterialChecklist.vue'

it.each([false, true])('links each issue to its target and leaves focus alone across sessions, mobile=%s', async mobile => {
  const scope = ref('first-session')
  const source = { file: reimbursementFileFixture(), reason: '需核对票据', itemId: 'item-1' }
  const other = { file: reimbursementFileFixture({ id: 'file-2', name: '另一张票据.jpg' }), reason: '用途待确认', itemId: undefined }
  const materials = reactive({ issues: [source, other], missing: [] })
  const panel = document.createElement('section')
  panel.className = 'mobile-step-panel'
  document.body.append(panel)
  const wrapper = mount(ReviewMaterialChecklist, {
    attachTo: panel,
    global: { plugins: [ElementPlus, createPinia()] },
    props: {
      mobile, active: true, readonly: false, sessionScope: () => scope.value,
      materials,
      failedUpload: false, notice: 'material-issue', noticeId: 'material-notice',
    },
  })
  try {
    const [first, second] = wrapper.findAll('button')
    await first!.trigger('click')
    await second!.trigger('click')
    expect(wrapper.emitted('locate')).toEqual([[{ itemId: 'item-1' }], [{ fileId: 'file-2' }]])
    first!.element.focus()
    expect(document.activeElement).toBe(first!.element)
    scope.value = 'second-session'
    materials.issues.shift()
    await flushPromises()
    expect(document.activeElement).toBe(document.body)
  } finally {
    wrapper.unmount()
    panel.remove()
  }
})
