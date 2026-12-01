import { describe, expect, it } from 'vitest'
import { approvalQueryDateDisabled, approvalQueryDateError, defaultApprovalQueryWindow, shanghaiToday } from './approvalQueryDates'

describe('approval query date policy', () => {
  const today = '2026-10-29'
  it('uses Shanghai calendar dates even when UTC has not reached midnight', () => {
    expect(shanghaiToday(new Date('2026-10-28T16:00:00Z'))).toBe(today)
    expect(shanghaiToday(new Date('2026-10-28T15:59:59Z'))).toBe('2026-10-28')
  })
  it('defaults to 30 natural days including today', () => {
    expect(defaultApprovalQueryWindow(today)).toEqual({ from: '2026-09-30', to: today })
  })
  it.each([
    ['', '', ''],
    ['2026-10-01', '', '同时填写'],
    ['2026-10-02', '2026-10-01', '晚于结束'],
    ['2025-01-01', '2025-05-31', '365'],
    ['2025-10-29', '2025-10-30', '2025-10-30'],
    ['2026-10-29', '2026-10-30', '晚于今天'],
    ['2025-10-30', '2025-11-29', '30 天'],
    ['2025-10-30', '2025-11-28', ''],
    ['2026-02-30', '2026-03-01', '有效'],
  ])('validates %s through %s', (from, to, message) => {
    const error = approvalQueryDateError(from, to, today)
    if (message) expect(error).toContain(message)
    else expect(error).toBe('')
  })
  it('constrains the calendar by history and an inclusive 30-day span in either direction', () => {
    expect(approvalQueryDateDisabled(new Date(2025, 9, 29), null, today)).toBe(true)
    expect(approvalQueryDateDisabled(new Date(2025, 9, 30), null, today)).toBe(false)
    expect(approvalQueryDateDisabled(new Date(2026, 9, 30), null, today)).toBe(true)
    expect(approvalQueryDateDisabled(new Date(2025, 10, 28), new Date(2025, 9, 30), today)).toBe(false)
    expect(approvalQueryDateDisabled(new Date(2025, 10, 29), new Date(2025, 9, 30), today)).toBe(true)
    expect(approvalQueryDateDisabled(new Date(2025, 9, 30), new Date(2025, 10, 29), today)).toBe(true)
    expect(approvalQueryDateDisabled(new Date(2025, 9, 31), new Date(2025, 10, 29), today)).toBe(false)
  })
})
