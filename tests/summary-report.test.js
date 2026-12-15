import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSummaryReportHtml, printHtmlDocument, reportRangeLabel } from '../src/admin-page/utils/summaryReport.js'

const rows = [
  { product: 'Coke <Case> & Co', category: 'Drinks', quantity: 3, revenue: 1234.5 },
  { product: 'Rice', category: 'Grocery', quantity: 1.75, revenue: 80.25 },
]

test('product report lists every row and totals exactly what it lists', () => {
  const html = buildSummaryReportHtml({ kind: 'products', rows, rangeLabel: 'Dec 1, 2026 to Dec 15, 2026', salesCount: 2, salesTotal: 1300 })
  assert.match(html, /Product Sales Summary/)
  assert.match(html, /Coke &lt;Case&gt; &amp; Co/, 'product names are escaped')
  assert.doesNotMatch(html, /<Case>/)
  assert.match(html, /TOTAL<\/td><td class="num">4\.75<\/td><td class="num">₱1,314\.75<\/td>/)
  assert.match(html, /Sales total<\/span><strong>₱1,300\.00/, 'the after-discount sales total is shown above the table')
  assert.match(html, /Average per sale<\/span><strong>₱650\.00/)
  assert.match(html, /Dec 1, 2026 to Dec 15, 2026/)
})

test('category report has no product column', () => {
  const html = buildSummaryReportHtml({ kind: 'categories', rows: [{ category: 'Drinks', quantity: 3, revenue: 10 }] })
  assert.match(html, /Category Sales Summary/)
  assert.doesNotMatch(html, /<th>Product<\/th>/)
  assert.match(html, /TOTAL<\/td><td class="num">3<\/td><td class="num">₱10\.00<\/td><td class="num">100\.0%/)
})

test('products are grouped under their category, biggest category first, with subtotals that add up', () => {
  const html = buildSummaryReportHtml({ kind: 'products', rows: [
    { product: 'Rice', category: 'Grocery', quantity: 1, revenue: 300 },
    { product: 'Coke', category: 'Drinks', quantity: 4, revenue: 500 },
    { product: 'Soap', category: 'Grocery', quantity: 2, revenue: 400 },
  ], storeName: 'ARJOV', storeAddress: ['General Santos City'] })
  assert.ok(html.indexOf('Subtotal, Grocery') < html.indexOf('Subtotal, Drinks'), 'Grocery (700) comes before Drinks (500)')
  assert.match(html, /Subtotal, Grocery<\/td><td class="num">3<\/td><td class="num">₱700\.00/)
  assert.match(html, /Subtotal, Drinks<\/td><td class="num">4<\/td><td class="num">₱500\.00/)
  assert.match(html, /58\.3% of revenue/)
  assert.ok(html.indexOf('>Rice<') < html.indexOf('>Soap<'), 'order inside a category is kept as given')
  assert.match(html, /<header><strong>ARJOV<\/strong><span>General Santos City<\/span><\/header>/)
})

test('an empty sales count does not print a broken average', () => {
  assert.doesNotMatch(buildSummaryReportHtml({ rows: [] }), /NaN|Infinity/)
})

test('it carries no script, which the desktop content security policy would block', () => {
  assert.doesNotMatch(buildSummaryReportHtml({ rows }), /<script|onload=/i)
})

test('active filters are printed, and a product filter is explained', () => {
  const html = buildSummaryReportHtml({ rows, filters: ['Product: Rice', 'Cashier: Jerly'] })
  assert.match(html, /Filters:<\/strong> Product: Rice; Cashier: Jerly/)
  assert.match(html, /selects whole receipts/)
  assert.doesNotMatch(buildSummaryReportHtml({ rows, filters: ['Cashier: Jerly'] }), /selects whole receipts/)
})

test('the period reads as dates, not as a filter keyword', () => {
  assert.equal(reportRangeLabel({ fromDate: '2026-12-01', toDate: '2026-12-15' }), 'Dec 1, 2026 to Dec 15, 2026')
  assert.equal(reportRangeLabel({ fromDate: '2026-12-15', toDate: '2026-12-15' }), 'Dec 15, 2026')
  assert.equal(reportRangeLabel({ fromDate: '', toDate: '' }), 'All dates')
  assert.equal(reportRangeLabel({ fromDate: '2026-12-01' }), 'From Dec 1, 2026')
  assert.equal(reportRangeLabel({ toDate: '2026-12-01' }), 'Up to Dec 1, 2026')
})

test('printing writes the report into one hidden frame and replaces the previous one', () => {
  const calls = []
  let attached = null
  const doc = {
    getElementById: () => attached,
    createElement: () => ({
      style: {},
      setAttribute() {},
      remove() { calls.push('remove'); attached = null },
      contentWindow: {
        document: { open: () => calls.push('open'), write: (html) => calls.push(`write:${html}`), close: () => calls.push('close') },
        focus: () => calls.push('focus'),
        print: () => calls.push('print'),
      },
    }),
    body: { appendChild: (frame) => { attached = frame } },
  }
  printHtmlDocument('A', doc)
  printHtmlDocument('B', doc)
  assert.deepEqual(calls, ['open', 'write:A', 'close', 'focus', 'print', 'remove', 'open', 'write:B', 'close', 'focus', 'print'])
})
