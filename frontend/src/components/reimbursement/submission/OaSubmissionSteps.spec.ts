import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { describe, expect, it } from 'vitest'
import type { DefineComponent } from 'vue'
import type { ReimbursementSubmissionStatus } from '@/types/reimbursements'
import OaSubmissionSteps from './OaSubmissionSteps.vue'

const component = OaSubmissionSteps as DefineComponent<{
  mobile: boolean
  status: ReimbursementSubmissionStatus
}>

describe('OaSubmissionSteps', () => {
  it.each([false, true])('only shows known steps and never completes uncertain submissions, mobile=%s', async (mobile) => {
    const wrapper = mount(component, { props: { mobile, status: 'UPLOADING' }, global: { plugins: [ElementPlus] } })
    try {
      expect(wrapper.get('[aria-current="step"]').attributes('aria-label')).toBe('上传附件')
      expect(wrapper.get('[aria-current="step"]').text()).toContain(mobile ? '附件' : '上传附件')
      await wrapper.setProps({ status: 'FAILED_RETRYABLE' })
      expect(wrapper.find('[aria-label="OA 提交步骤"]').exists()).toBe(false)
      await wrapper.setProps({ status: 'MANUAL_REVIEW' })
      expect(wrapper.find('[aria-label="OA 提交步骤"]').exists()).toBe(false)
      await wrapper.setProps({ status: 'VERIFYING' })
      expect(wrapper.get('[aria-current="step"]').attributes('aria-label')).toBe('核对结果')
      expect(wrapper.findAll('.el-step__head.is-success')).toHaveLength(4)
      await wrapper.setProps({ status: 'SUBMITTED' })
      expect(wrapper.findAll('.el-step__head.is-success')).toHaveLength(5)
    } finally { wrapper.unmount() }
  })
})
