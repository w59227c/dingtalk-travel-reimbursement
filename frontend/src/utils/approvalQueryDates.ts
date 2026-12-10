const DAY_MS = 86400000
export type ApprovalQueryRange = [string, string] | null
export const APPROVAL_QUERY_DAYS = 30
const APPROVAL_HISTORY_DAYS = 365
const queryRangeHint = `默认最近 ${APPROVAL_QUERY_DAYS} 天，单次最多 ${APPROVAL_QUERY_DAYS} 天，可在最近 ${APPROVAL_HISTORY_DAYS} 个自然日内调整日期。`
export const APPROVAL_QUERY_DATE_HINT = `按审批发起日期查询。${queryRangeHint}`
export const APPROVAL_QUERY_HINT = `${APPROVAL_QUERY_DATE_HINT}关键词即时筛选已加载结果。`
export const TRAVEL_APPROVAL_PREVIOUS_QUERY_HINT = `显示上次查询结果。${queryRangeHint}关键词即时筛选已加载结果。`
export const GENERAL_APPROVAL_QUERY_HINT = `选择一个类别查询本人发起的各状态审批。${queryRangeHint}关键词即时筛选已加载结果。`
export const APPROVAL_QUERY_UPSTREAM_DATE_ERROR = `钉钉拒绝当前查询日期。请在最近 ${APPROVAL_HISTORY_DAYS} 个自然日内选择不超过 ${APPROVAL_QUERY_DAYS} 天的范围。日期无误仍失败时请联系管理员。`

export function shanghaiToday(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
  const part = (name: string) => parts.find((value) => value.type === name)!.value
  return `${part('year')}-${part('month')}-${part('day')}`
}

export function defaultApprovalQueryWindow(today = shanghaiToday()): { from: string; to: string } {
  const from = new Date(Date.parse(today) - (APPROVAL_QUERY_DAYS - 1) * DAY_MS).toISOString().slice(0, 10)
  return { from, to: today }
}

function dateKey(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function validDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
}

function earliestDate(today: string): string {
  return new Date(Date.parse(today) - (APPROVAL_HISTORY_DAYS - 1) * DAY_MS).toISOString().slice(0, 10)
}

export function approvalQueryDateError(from: string, to: string, today = shanghaiToday()): string {
  if (!from && !to) return ''
  if (!from || !to) return '自定义日期范围需要同时填写开始和结束日期'
  if (!validDate(from) || !validDate(to)) return '请填写有效的查询日期'
  if (from > to) return '开始日期不能晚于结束日期'
  if (from < earliestDate(today)) return `仅支持查询最近 ${APPROVAL_HISTORY_DAYS} 个自然日发起的审批，请选择 ${earliestDate(today)} 至 ${today} 内的日期`
  if (to > today) return `审批查询结束日期不能晚于今天（${today}，上海时间）`
  if (windowTooLong(from, to)) return `单次查询最多 ${APPROVAL_QUERY_DAYS} 天，请缩小日期范围`
  return ''
}

function windowTooLong(from: string, to: string): boolean {
  return Date.parse(to) - Date.parse(from) >= APPROVAL_QUERY_DAYS * DAY_MS
}

export function approvalQueryDateDisabled(date: Date, anchor: Date | null, today = shanghaiToday()): boolean {
  const value = dateKey(date)
  if (value < earliestDate(today) || value > today) return true
  if (!anchor) return false
  const anchorDate = dateKey(anchor)
  return value < anchorDate ? windowTooLong(value, anchorDate) : windowTooLong(anchorDate, value)
}
