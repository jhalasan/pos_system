// Date ranges for the admin report screens. A range is a pair of YYYY-MM-DD
// day keys in the computer's local (Philippine) time, either of which may be
// empty for "no limit on that side".
import { localDateKey } from './localDate.js'

export const DATE_RANGE_OPTIONS = [
  ['all', 'All dates'],
  ['today', 'Today'],
  ['7days', 'Last 7 days'],
  ['month', 'This month'],
  ['lastMonth', 'Last month'],
  ['custom', 'Custom range'],
]

export function resolveDateRange(range, customFrom = '', customTo = '', now = new Date()) {
  const today = localDateKey(now)
  if (range === 'today') return { fromDate: today, toDate: today }
  if (range === '7days') {
    const start = new Date(now)
    start.setDate(start.getDate() - 6)
    return { fromDate: localDateKey(start), toDate: today }
  }
  if (range === 'month') return { fromDate: localDateKey(new Date(now.getFullYear(), now.getMonth(), 1)), toDate: today }
  // Day 0 of a month is the last day of the month before it, so this also
  // rolls January back to December of the previous year.
  if (range === 'lastMonth') {
    return {
      fromDate: localDateKey(new Date(now.getFullYear(), now.getMonth() - 1, 1)),
      toDate: localDateKey(new Date(now.getFullYear(), now.getMonth(), 0)),
    }
  }
  if (range === 'custom') return { fromDate: customFrom, toDate: customTo }
  return { fromDate: '', toDate: '' }
}
