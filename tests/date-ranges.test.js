import assert from 'node:assert/strict'
import test from 'node:test'
import { DATE_RANGE_OPTIONS, resolveDateRange } from '../src/admin-page/utils/dateRanges.js'

// Client report (Dec 2026): after Dec 1 the Transaction Logs screen could not
// show Nov 30 -- the page only loaded "This month", and the GCash tab's own
// "All dates" filter only saw what that load had fetched.

const at = (y, m, d) => new Date(y, m - 1, d, 13, 30)

test('"This month" starts on the 1st, so on Dec 1 it no longer includes Nov 30', () => {
  assert.deepEqual(resolveDateRange('month', '', '', at(2026, 12, 1)), { fromDate: '2026-12-01', toDate: '2026-12-01' })
  assert.deepEqual(resolveDateRange('month', '', '', at(2026, 12, 15)), { fromDate: '2026-12-01', toDate: '2026-12-15' })
})

test('"Last month" is the whole previous month, so Nov 30 is in it', () => {
  assert.deepEqual(resolveDateRange('lastMonth', '', '', at(2026, 12, 15)), { fromDate: '2026-11-01', toDate: '2026-11-30' })
  assert.deepEqual(resolveDateRange('lastMonth', '', '', at(2026, 12, 1)), { fromDate: '2026-11-01', toDate: '2026-11-30' })
})

test('"Last month" handles month lengths and the year boundary', () => {
  assert.deepEqual(resolveDateRange('lastMonth', '', '', at(2027, 1, 10)), { fromDate: '2026-12-01', toDate: '2026-12-31' })
  assert.deepEqual(resolveDateRange('lastMonth', '', '', at(2027, 3, 5)), { fromDate: '2027-02-01', toDate: '2027-02-28' })
  assert.deepEqual(resolveDateRange('lastMonth', '', '', at(2028, 3, 5)), { fromDate: '2028-02-01', toDate: '2028-02-29' })
  assert.deepEqual(resolveDateRange('lastMonth', '', '', at(2026, 5, 31)), { fromDate: '2026-04-01', toDate: '2026-04-30' })
})

test('today, last 7 days, custom and all dates are unchanged', () => {
  assert.deepEqual(resolveDateRange('today', '', '', at(2026, 12, 15)), { fromDate: '2026-12-15', toDate: '2026-12-15' })
  assert.deepEqual(resolveDateRange('7days', '', '', at(2026, 12, 15)), { fromDate: '2026-12-09', toDate: '2026-12-15' })
  assert.deepEqual(resolveDateRange('7days', '', '', at(2026, 12, 3)), { fromDate: '2026-11-27', toDate: '2026-12-03' })
  assert.deepEqual(resolveDateRange('custom', '2026-11-30', '2026-11-30'), { fromDate: '2026-11-30', toDate: '2026-11-30' })
  assert.deepEqual(resolveDateRange('all'), { fromDate: '', toDate: '' })
  assert.deepEqual(resolveDateRange('anything-else'), { fromDate: '', toDate: '' })
})

test('every choice offered in the selector resolves', () => {
  assert.deepEqual(DATE_RANGE_OPTIONS.map(([value]) => value), ['all', 'today', '7days', 'month', 'lastMonth', 'custom'])
  for (const [value] of DATE_RANGE_OPTIONS) assert.doesNotThrow(() => resolveDateRange(value, '2026-11-01', '2026-11-30'))
})
