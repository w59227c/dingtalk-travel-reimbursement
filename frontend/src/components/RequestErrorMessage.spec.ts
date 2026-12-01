import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { describe, expect, it } from 'vitest'
import RequestErrorMessage from './RequestErrorMessage.vue'

describe('RequestErrorMessage', () => {
  const message = '保存超时，请重试（请求编号 synthetic-timeout）'

  it.each([false, true])('uses the shared number style and preserves the message, inline=%s', inline => {
    const wrapper = mount(RequestErrorMessage, {
      props: { message, inline }, global: { plugins: [ElementPlus] },
    })
    try {
      expect(wrapper.get('.reference-number').text()).toBe('请求编号 synthetic-timeout')
      expect(wrapper.find('button[aria-label="复制请求编号"]').exists()).toBe(!inline)
      if (inline) expect(wrapper.text()).toBe(message)
    } finally { wrapper.unmount() }
  })
})
