// 后端时间戳统一为 UTC ISO 字符串，界面一律按本地时区显示。
const DATE_TIME = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})
const CLOCK = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

function parse(value: string | number | Date) {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** 2026/12/19 20:41:31 */
export function formatDateTime(value: string | number | Date) {
  const date = parse(value)
  return date ? DATE_TIME.format(date) : String(value)
}

/** 20:41:31 */
export function formatClock(value: string | number | Date) {
  const date = parse(value)
  return date ? CLOCK.format(date) : String(value)
}
