const reimbursementTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
})

export function formatRecordTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : reimbursementTime.format(date)
}
