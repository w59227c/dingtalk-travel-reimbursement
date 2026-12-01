import ElementPlus from 'element-plus'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick, ref } from 'vue'
import type { ApprovalQueryRange } from '@/utils/approvalQueryDates'
import { describe, expect, it, vi } from 'vitest'
import ApprovalQueryRangePicker from './ApprovalQueryRangePicker.vue'

describe.each([false, true])('approval range picker, mobile=%s', (mobile) => {
  it('rolls the default range at Shanghai midnight and preserves a custom range', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-27T15:59:59Z'))
    const range = ref<ApprovalQueryRange>(null)
    const host = defineComponent(() => () => h(ApprovalQueryRangePicker, {
      modelValue: range.value, mobile, label: '测试日期范围',
    }))
    const wrapper = mount(host, {
      global: { plugins: [ElementPlus] },
    })
    const displayedDates = () => wrapper.findAll<HTMLInputElement>('input.el-range-input').map(input => input.element.value)
    try {
      expect(displayedDates()).toEqual(['2026-10-29', '2026-11-27'])
      await vi.advanceTimersByTimeAsync(1000)
      await nextTick()
      expect(displayedDates()).toEqual(['2026-10-30', '2026-11-28'])
      range.value = ['2026-10-01', '2026-10-30']
      vi.setSystemTime(new Date('2026-12-01T03:00:00Z'))
      document.dispatchEvent(new Event('visibilitychange'))
      await nextTick()
      expect(displayedDates()).toEqual(['2026-10-01', '2026-10-30'])
      range.value = null
      await nextTick()
      expect(displayedDates()).toEqual(['2026-11-02', '2026-12-01'])
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })
})
