import assert from 'node:assert/strict'
import test from 'node:test'
import { buildReportHtml, groupRowsByDay, reportFilenameFor, reportMoney, reportSignedMoney } from '../src/admin-page/utils/reportEngine.js'
import { buildReportPdf, layoutReport } from '../src/admin-page/utils/reportEnginePdf.js'
import { gcashReport, transactionsReport } from '../src/admin-page/utils/reportBuilders.js'

function assertValidPdf(pdf) {
  assert.match(pdf, /^%PDF-1\.4\n/)
  assert.match(pdf, /%%EOF\n$/)
  assert.ok(/^[\x0a\x20-\x7e]*$/.test(pdf), 'plain printable ASCII only')
  const xrefOffset = Number(pdf.match(/startxref\n(\d+)/)?.[1])
  assert.equal(pdf.slice(xrefOffset, xrefOffset + 4), 'xref')
  const offsets = [...pdf.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]))
  offsets.forEach((offset, index) => assert.equal(pdf.slice(offset, offset + `${index + 1} 0 obj`.length), `${index + 1} 0 obj`))
  for (const match of pdf.matchAll(/\/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g)) assert.equal(match[2].length, Number(match[1]))
}

const day = (d, h = 10, m = 0) => new Date(2026, 11, d, h, m).toISOString()
const receipt = (n, d, total, extra = {}) => ({ id: `r${n}`, receiptNo: `2026121${d}0507310${String(n).padStart(4, '0')}`, createdAt: day(d, 8 + (n % 10), n % 60), cashierName: 'Jerly Campaner', status: 'Completed', rawStatus: 'completed', paymentMethod: 'cash', totalAmount: total, itemCount: 2, ...extra })

test('money and signed money read clearly', () => {
  assert.equal(reportMoney(1234.5), 'PHP 1,234.50')
  assert.equal(reportSignedMoney(-12), '-PHP 12.00')
  assert.equal(reportSignedMoney(5), '+PHP 5.00')
  assert.equal(reportSignedMoney(0.001), 'PHP 0.00')
})

test('the register is grouped by day with each day total and a grand total that adds up', () => {
  const receipts = [
    receipt(1, 14, 100), receipt(2, 14, 250.5, { paymentMethod: 'gcash' }), receipt(3, 14, 999, { rawStatus: 'voided', status: 'Voided' }),
    receipt(4, 13, 40), receipt(5, 13, 60, { paymentMethod: 'split', splitPayments: { cash: 20, gcash: 40 } }),
  ]
  const report = transactionsReport({ receipts, rangeLabel: 'Dec 13 to Dec 14', filters: ['Cashier: Jerly'] })
  assert.equal(report.sections.length, 2)
  assert.equal(report.sections[0].rows.length, 3)
  assert.equal(report.sections[0].rows[2].tone, 'muted', 'voided is greyed out')
  const totalCell = (line) => line.cells.at(-1)
  assert.equal(totalCell(report.sections[0].subtotal), 'PHP 350.50', 'voided 999 not counted')
  assert.equal(totalCell(report.sections[1].subtotal), 'PHP 100.00')
  assert.equal(totalCell(report.total), 'PHP 450.50')
  const cards = Object.fromEntries(report.cards)
  assert.equal(cards['Sales total'], 'PHP 450.50')
  assert.equal(cards.Receipts, '4')
  assert.equal(cards.Cash, 'PHP 160.00', '100 + 40 + the 20 cash part of the split')
  assert.equal(cards.GCash, 'PHP 290.50', '250.50 + the 40 GCash part of the split')
  assert.equal(cards.Voided, '1 (PHP 999.00)')
  assert.deepEqual(report.filters, ['Cashier: Jerly'])
})

test('a customer column appears only when some receipt has a customer name', () => {
  assert.ok(!transactionsReport({ receipts: [receipt(1, 14, 10)] }).columns.some((c) => c.label === 'Customer'))
  const report = transactionsReport({ receipts: [receipt(1, 14, 10, { customerName: 'Ana' })] })
  assert.ok(report.columns.some((c) => c.label === 'Customer'))
  assert.ok(report.sections[0].rows[0].cells.includes('Ana'))
  assert.equal(report.sections[0].rows[0].cells.length, report.columns.length)
})

test('GCash reconciliation flags payments without a reference and greys out voided ones', () => {
  const payments = [
    { id: 'a', transactionNo: 'T1', createdAt: day(14), cashierName: 'Syra', paymentType: 'GCash', status: 'completed', referenceNumber: 'REF1', amount: 340, totalAmount: 340 },
    { id: 'b', transactionNo: 'T2', createdAt: day(14), cashierName: 'Syra', paymentType: 'GCash', status: 'completed', referenceNumber: '', amount: 100, totalAmount: 100 },
    { id: 'c', transactionNo: 'T3', createdAt: day(14), cashierName: 'Syra', paymentType: 'Split', status: 'completed', referenceNumber: 'R9', amount: 300, totalAmount: 500 },
    { id: 'd', transactionNo: 'T4', createdAt: day(13), cashierName: 'Syra', paymentType: 'GCash', status: 'voided', referenceNumber: '', amount: 77, totalAmount: 77 },
  ]
  const report = gcashReport({ payments, rangeLabel: 'Dec 13 to Dec 14' })
  const rows = report.sections.flatMap((s) => s.rows)
  assert.equal(rows.find((r) => r.cells[1] === 'T2').tone, 'bad')
  assert.equal(rows.find((r) => r.cells[1] === 'T2').cells[4], 'NO REFERENCE')
  assert.equal(rows.find((r) => r.cells[1] === 'T4').tone, 'muted')
  assert.equal(rows.find((r) => r.cells[1] === 'T1').tone, '')
  const cards = Object.fromEntries(report.cards)
  assert.equal(cards['GCash total'], 'PHP 740.00')
  assert.equal(cards['Direct GCash'], 'PHP 440.00')
  assert.equal(cards['Split GCash'], 'PHP 300.00')
  assert.equal(cards.Payments, '3')
  assert.equal(cards['No reference'], '1 (PHP 100.00)')
  assert.equal(report.total.cells[6], 'PHP 740.00')
  assert.equal(report.signatures.length, 3)
})

test('the print page escapes text, carries no script, and follows the orientation', () => {
  const html = buildReportHtml({ title: 'T <b>', columns: [{ label: 'A' }, { label: 'B', align: 'right' }], sections: [{ heading: 'Day', rows: [['<x>', '1'], { cells: ['y', '2'], tone: 'bad' }], subtotal: { label: 'Sub', cells: ['', '3'] } }], total: { label: 'Total', cells: ['', '3'] }, signatures: ['Prepared by'], orientation: 'landscape' })
  assert.match(html, /T &lt;b&gt;/)
  assert.match(html, /&lt;x&gt;/)
  assert.doesNotMatch(html, /<script|onload=/i)
  assert.match(html, /size: A4 landscape/)
  assert.match(html, /<tr class="bad">/)
  assert.match(html, /Prepared by/)
})

test('the PDF is valid, has the report sections, the total and the sign-off lines', () => {
  const receipts = [receipt(1, 14, 100), receipt(2, 14, 250.5, { paymentMethod: 'gcash' }), receipt(3, 13, 999, { rawStatus: 'voided' })]
  const pdf = buildReportPdf({ ...transactionsReport({ receipts, rangeLabel: 'Dec 13 to Dec 14' }), signatures: ['Prepared by', 'Checked by'] })
  assertValidPdf(pdf)
  assert.match(pdf, /\(Transaction Register\) Tj/)
  assert.match(pdf, /\(TOTAL \\\(voided not counted\\\)\) Tj/)
  assert.match(pdf, /\(PHP 350\.50\) Tj/)
  assert.match(pdf, /\(Prepared by\) Tj/)
  assert.match(pdf, /\(Page 1 of 1\) Tj/)
})

test('a long register runs over pages, repeating the day heading and the column headings', () => {
  const receipts = Array.from({ length: 200 }, (_, i) => receipt(i + 1, 14, 10 + i))
  const { contents } = layoutReport(transactionsReport({ receipts, rangeLabel: 'Dec 14' }))
  assert.ok(contents.length >= 4, `pages ${contents.length}`)
  assertValidPdf(buildReportPdf(transactionsReport({ receipts, rangeLabel: 'Dec 14' })))
  contents.slice(1).forEach((content) => {
    assert.match(content, /\(Transaction Register - Dec 14 \\\(continued\\\)\) Tj/)
    assert.match(content, /\(Receipt No\.\) Tj/)
  })
  assert.match(contents[1], /\(Mon, Dec 14, 2026 \\\(continued\\\)\) Tj/)
  assert.equal(contents.join('\n').match(/\(Day total \\\(200 receipts, voided not counted\\\)\) Tj/g).length, 1)
})

test('landscape pages are wider than tall, and red/green tones become colours', () => {
  const pdf = buildReportPdf({ title: 'Wide', orientation: 'landscape', columns: [{ label: 'A' }, { label: 'B' }], sections: [{ rows: [{ cells: ['x', 'y'], tone: 'bad' }, { cells: ['p', 'q'], tone: 'good' }] }] })
  assertValidPdf(pdf)
  assert.match(pdf, /\/MediaBox \[0 0 841\.89 595\.28\]/)
  assert.match(pdf, /0\.72 0\.11 0\.11 rg/)
  assert.match(pdf, /0\.08 0\.5 0\.24 rg/)
})

test('a wrapping column wraps onto more lines instead of being cut off', () => {
  const text = 'Item removed by Cashier; TRIM NAIL CLIPPER NO.0818; removed qty 1; value PHP 10.86; quantity at removal 4 and a lot more detail'
  const { contents } = layoutReport({ title: 'Wrap', columns: [{ label: 'Time', weight: 1 }, { label: 'Details', weight: 2, wrap: true }], sections: [{ rows: [['10:00', text]] }] })
  assert.ok((contents[0].match(/TRIM NAIL|removed qty|quantity at removal/g) || []).length >= 2)
})

test('a long key figure shrinks to fit its box instead of being cut off', () => {
  const { contents } = layoutReport({ title: 'Cards', columns: [{ label: 'A' }], cards: [['Voided', '1 (PHP 999,999.00)'], ['B', 'x'], ['C', 'y'], ['D', 'z'], ['E', 'w']], sections: [{ rows: [['a']] }] })
  assert.match(contents[0], /\(1 \\\(PHP 999,999\.00\\\)\) Tj/, 'full text, not truncated')
})

test('an empty report says so and is still a valid file', () => {
  const pdf = buildReportPdf(transactionsReport({ receipts: [], rangeLabel: 'Dec 14' }))
  assertValidPdf(pdf)
  assert.match(pdf, /\(No transactions match the filters\.\) Tj/)
  assert.doesNotMatch(pdf, /NaN|Infinity/)
})

test('days are grouped in the order they first appear, and file names say what and when', () => {
  assert.deepEqual(groupRowsByDay([{ d: day(14) }, { d: day(13) }, { d: day(14, 15) }], (x) => x.d).map((g) => g.items.length), [2, 1])
  assert.equal(reportFilenameFor('Transaction-Register', { fromDate: '2026-11-30', toDate: '2026-11-30' }), 'Transaction-Register_2026-11-30.pdf')
  assert.equal(reportFilenameFor('GCash-Payments', {}), 'GCash-Payments_all-dates.pdf')
})
