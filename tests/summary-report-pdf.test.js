import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSummaryReportPdf, fitText, layoutSummaryReport, pdfText, savePdfFile, textWidth } from '../src/admin-page/utils/summaryReportPdf.js'
import { reportFilename } from '../src/admin-page/utils/summaryReport.js'

const row = (n, category = 'Grocery') => ({ product: `Product ${n}`, category, quantity: n, revenue: n * 10 })
const report = (rows, extra = {}) => ({
  kind: 'products', rows, rangeLabel: 'Dec 1, 2026 to Dec 15, 2026', salesCount: 412, salesTotal: 37429,
  storeName: 'ARJOV CONSUMER GOODS TRADING', storeAddress: ['Aparente Street Ext.', 'General Santos City'], generatedAt: new Date(2026, 11, 15, 13, 0), ...extra,
})

// A PDF stays openable only if every xref offset points at its object and the
// stream lengths are right, so check those.
function assertValidPdf(pdf) {
  assert.match(pdf, /^%PDF-1\.4\n/)
  assert.match(pdf, /%%EOF\n$/)
  assert.ok(/^[\x0a\x20-\x7e]*$/.test(pdf), 'plain printable ASCII only')
  const xrefOffset = Number(pdf.match(/startxref\n(\d+)/)?.[1])
  assert.equal(pdf.slice(xrefOffset, xrefOffset + 4), 'xref')
  const offsets = [...pdf.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]))
  offsets.forEach((offset, index) => assert.equal(pdf.slice(offset, offset + `${index + 1} 0 obj`.length), `${index + 1} 0 obj`))
  assert.equal(Number(pdf.match(/trailer\n<< \/Size (\d+)/)[1]), offsets.length + 1)
  for (const match of pdf.matchAll(/\/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g)) assert.equal(match[2].length, Number(match[1]), 'stream length')
  return offsets.length
}

test('a one-page report is a valid PDF with the key figures and totals on it', () => {
  const rows = [row(1), row(2, 'Drinks'), row(3)]
  const pdf = buildSummaryReportPdf(report(rows))
  assertValidPdf(pdf)
  assert.match(pdf, /\/Count 1/)
  assert.match(pdf, /\(Product Sales Summary\) Tj/)
  assert.match(pdf, /\(Period: Dec 1, 2026 to Dec 15, 2026\) Tj/)
  assert.match(pdf, /\(PHP 37,429\.00\) Tj/)
  assert.match(pdf, /\(TOTAL\) Tj/)
  assert.match(pdf, /\(PHP 60\.00\) Tj/, 'grand total of the listed rows (10+20+30)')
  assert.match(pdf, /\(Subtotal, Grocery\) Tj/)
  assert.match(pdf, /\(Page 1 of 1\) Tj/)
})

test('a long list continues onto more pages, repeats the headings, and numbers the pages', () => {
  const rows = Array.from({ length: 140 }, (_, i) => row(i + 1, i % 2 ? 'Drinks' : 'Grocery'))
  const pdf = buildSummaryReportPdf(report(rows))
  assertValidPdf(pdf)
  const pages = Number(pdf.match(/\/Count (\d+)/)[1])
  assert.ok(pages >= 3, `pages ${pages}`)
  const contents = layoutSummaryReport(report(rows))
  assert.equal(contents.length, pages)
  contents.slice(1).forEach((content) => {
    assert.match(content, /\(Product Sales Summary - Dec 1, 2026 to Dec 15, 2026 \\\(continued\\\)\) Tj/)
    assert.match(content, /\((GROCERY|DRINKS) \\\(continued\\\)\) Tj/, 'a category that carries over shows its heading again')
    assert.match(content, /\(Quantity Sold\) Tj/, 'column headings repeat')
  })
  contents.forEach((content, index) => assert.match(content, new RegExp(`\\(Page ${index + 1} of ${pages}\\) Tj`)))
  // every product appears exactly once across the pages
  const all = contents.join('\n')
  for (let i = 1; i <= 140; i += 1) assert.equal((all.match(new RegExp(`\\(Product ${i}\\) Tj`, 'g')) || []).length, 1, `product ${i}`)
})

test('the category report has a share column and no product column', () => {
  const pdf = buildSummaryReportPdf({ ...report([{ category: 'Drinks', quantity: 3, revenue: 10 }]), kind: 'categories' })
  assertValidPdf(pdf)
  assert.match(pdf, /\(Category Sales Summary\) Tj/)
  assert.match(pdf, /\(Share\) Tj/)
  assert.match(pdf, /\(100\.0%\) Tj/)
  assert.doesNotMatch(pdf, /\(Product\) Tj/)
})

test('text that would break the file is made safe', () => {
  const pdf = buildSummaryReportPdf(report([{ product: 'Ba\u00f1o (large) \\ \u20b1 \u4e2d', category: 'Caf\u00e9', quantity: 1, revenue: 5 }]))
  assertValidPdf(pdf)
  assert.match(pdf, /\(Bano \\\(large\\\) \\\\ PHP  \?\) Tj/)
  assert.match(pdf, /\(Subtotal, Cafe\) Tj/)
  assert.equal(pdfText('\u00d1and\u00fa'), 'Nandu')
})

test('an empty report still produces a valid one-page file', () => {
  const pdf = buildSummaryReportPdf(report([], { salesCount: 0, salesTotal: 0 }))
  assertValidPdf(pdf)
  assert.match(pdf, /\(No sales in this period\.\) Tj/)
  assert.doesNotMatch(pdf, /NaN|Infinity/)
})

test('a long product name is shortened to its column instead of running into the numbers', () => {
  const name = 'A very long product name '.repeat(8)
  const short = fitText(name, 9, 250)
  assert.ok(short.endsWith('...'))
  assert.ok(textWidth(short, 9) <= 250)
  assert.equal(fitText('Rice', 9, 250), 'Rice')
})

test('text widths use the real Helvetica metrics (these are the published widths)', () => {
  assert.equal(Math.round(textWidth('Hello', 10) * 100) / 100, 22.78) // 722+556+222+222+556
  assert.equal(Math.round(textWidth('Hello', 10, true) * 100) / 100, 24.45) // bold: 722+556+278+278+611
})

test('a long code with no spaces is broken across lines instead of overflowing its column', async () => {
  const { wrapText } = await import('../src/admin-page/utils/summaryReportPdf.js')
  const code = 'sale:2026121405073100100:line-1234567890abcdef'
  const lines = wrapText(code, 8.5, 60)
  assert.ok(lines.length >= 3, `lines ${lines.length}`)
  for (const line of lines) assert.ok(textWidth(line, 8.5) <= 60, `"${line}" too wide`)
  assert.equal(lines.join(''), code, 'nothing lost')
  assert.deepEqual(wrapText('two short words', 8.5, 200), ['two short words'])
})

test('filters are listed, and a product filter explains itself', () => {
  const pdf = buildSummaryReportPdf(report([row(1)], { filters: ['Product: Rice', 'Cashier: Jerly'] }))
  assert.match(pdf, /Filters: Product: Rice; Cashier: Jerly/)
  assert.match(pdf, /selects whole receipts/)
})

test('file names say what and when', () => {
  assert.equal(reportFilename({ kind: 'products', fromDate: '2026-12-01', toDate: '2026-12-15' }), 'Product-Sales-Summary_2026-12-01_to_2026-12-15.pdf')
  assert.equal(reportFilename({ kind: 'categories', fromDate: '2026-11-30', toDate: '2026-11-30' }), 'Category-Sales-Summary_2026-11-30.pdf')
  assert.equal(reportFilename({ kind: 'products' }), 'Product-Sales-Summary_all-dates.pdf')
})

test('the desktop app saves through its own Save window and reports a cancel', async () => {
  const calls = []
  const saved = await savePdfFile('a.pdf', 'PDF', { invoke: async (name, args) => { calls.push([name, args]); return 'C:\\Reports\\a.pdf' } })
  assert.deepEqual(saved, { saved: true, path: 'C:\\Reports\\a.pdf', method: 'file' })
  assert.deepEqual(calls[0], ['save_print_file', { defaultFilename: 'a.pdf', contents: 'PDF', fileType: 'PDF', extension: 'pdf' }])
  const cancelled = await savePdfFile('a.pdf', 'PDF', { invoke: async () => null })
  assert.deepEqual(cancelled, { saved: false, path: '', method: 'file' })
})
