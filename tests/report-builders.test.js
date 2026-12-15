import assert from 'node:assert/strict'
import test from 'node:test'
import { activityLogReport, auditLogReport, cashCountsReport, cashReconciliationReport, salesBreakdownReport, stockHistoryReport, stockSheetReport } from '../src/admin-page/utils/reportBuilders.js'
import { buildReportHtml } from '../src/admin-page/utils/reportEngine.js'
import { buildReportPdf } from '../src/admin-page/utils/reportEnginePdf.js'

const day = (d, h = 10) => new Date(2026, 11, d, h, 0).toISOString()
const cards = (report) => Object.fromEntries(report.cards)
// every report must build both renderings without throwing
const renders = (report) => { assert.match(buildReportPdf(report), /%%EOF\n$/); assert.match(buildReportHtml(report), /<\/html>$/) }

test('cash reconciliation: a shortage is red, an uncounted drawer is grey, totals add up with signs', () => {
  const report = cashReconciliationReport({ rangeLabel: 'Dec 14', rows: [
    { cashier: 'Jerly', beginning: 0, cashSales: 1000, cashIn: 0, cashOut: 100, expected: 900, actual: 700, variance: -200, status: 'Short', method: 'Cash Count', flags: ['Cash shortage'] },
    { cashier: 'Syra', beginning: 500, cashSales: 800, cashIn: 0, cashOut: 0, expected: 1300, actual: 1300, variance: 0, status: 'Balanced', method: 'Manual Count', flags: [] },
    { cashier: 'Arlie', beginning: 0, cashSales: 50, cashIn: 0, cashOut: 0, expected: 50, actual: 50, variance: 0, status: 'Missing Closing Count', method: 'Not counted', flags: ['Missing closing count'] },
  ] })
  const rows = report.sections[0].rows
  assert.deepEqual(rows.map((r) => r.tone), ['bad', '', 'muted'])
  assert.equal(rows[0].cells[7], '-PHP 200.00')
  assert.equal(rows[1].cells[7], 'PHP 0.00')
  assert.equal(report.total.cells[7], '-PHP 200.00')
  assert.equal(report.total.cells[5], 'PHP 2,250.00')
  assert.equal(cards(report)['Net difference'], '-PHP 200.00')
  assert.equal(report.orientation, 'landscape')
  assert.equal(report.signatures.length, 3)
  assert.match(report.notes[0], /1 cashier\(s\) short/)
  renders(report)
})

test('cash counts: grouped by day, a count short by PHP 1 or more is red, the net difference is signed', () => {
  const report = cashCountsReport({ rows: [
    { time: day(14, 22), cashier: 'Jerly', type: 'Shift Close', device: 'POS-72F1F2', expected: 36132.81, actual: 25387, variance: -10745.81, method: 'Cash Count', breakdown: '20x1000, 10x500' },
    { time: day(14, 15), cashier: 'Syra', type: 'Shift Close', device: 'POS-72F1F2', expected: 100, actual: 100.4, variance: 0.4, method: 'Manual Count', breakdown: '' },
    { time: day(13, 6), cashier: 'Arlie', type: 'Cash Audit', device: '', expected: null, actual: null, variance: null, method: 'Manual Count', breakdown: '' },
  ] })
  assert.equal(report.sections.length, 2)
  assert.equal(report.sections[0].rows[0].tone, 'bad')
  assert.equal(report.sections[0].rows[1].tone, '')
  assert.equal(report.sections[0].rows[0].cells[6], '-PHP 10,745.81')
  assert.equal(report.total.cells[6], '-PHP 10,745.41', '-10745.81 + 0.40 + 0')
  assert.equal(cards(report)['Short counts'], '1')
  assert.equal(cards(report)['Total shortage'], 'PHP 10,745.81')
  assert.equal(report.sections[1].rows[0].cells[4], '-', 'a count with no amounts shows a dash')
  renders(report)
})

test('audit log: security alerts are red; the event and cashier counts are right', () => {
  const report = auditLogReport({ rows: [
    { time: day(14), cashier: 'Jerly', action: 'Security Alert', device: 'POS-1', amount: 0, detail: 'Failed cash flow attempt' },
    { time: day(14), cashier: 'Syra', action: 'Cash Out', device: 'POS-1', amount: 684, detail: 'Cash Out PHP 684' },
  ] })
  assert.equal(report.sections[0].rows[0].tone, 'bad')
  assert.equal(report.sections[0].rows[1].cells[4], 'PHP 684.00')
  assert.equal(report.sections[0].rows[0].cells[4], '-')
  assert.equal(cards(report).Events, '2')
  assert.equal(cards(report)['Security alerts'], '1')
  assert.equal(cards(report).Cashiers, '2')
  renders(report)
})

test('activity log: grouped by day with counts; details are a wrapping column', () => {
  const report = activityLogReport({ logs: [
    { time: day(14, 9), user: 'Jerly', userType: 'Cashier', action: 'Sale', detail: 'x'.repeat(300) },
    { time: day(14, 8), user: 'Admin', userType: 'Admin', action: 'Login', detail: 'Signed in' },
    { time: day(13, 8), user: 'Admin', userType: 'Admin', action: 'Login', detail: 'Signed in' },
  ] })
  assert.equal(report.sections.length, 2)
  assert.equal(report.sections[0].headingNote, '2 entries')
  assert.equal(report.sections[1].headingNote, '1 entry')
  assert.equal(report.columns.at(-1).wrap, true)
  assert.equal(cards(report).Users, '2')
  renders(report)
})

test('sales by product: products under their category (biggest first) with subtotals; by category has shares', () => {
  const rows = [
    { product: 'Rice', category: 'Grocery', quantity: 1, revenue: 300 },
    { product: 'Coke', category: 'Drinks', quantity: 4, revenue: 500 },
    { product: 'Soap', category: 'Grocery', quantity: 2, revenue: 400 },
  ]
  const byProduct = salesBreakdownReport({ kind: 'product', rows, cashierLabel: 'Jerly', rangeLabel: 'Dec' })
  assert.deepEqual(byProduct.sections.map((s) => s.heading), ['GROCERY', 'DRINKS'])
  assert.equal(byProduct.sections[0].subtotal.cells[3], 'PHP 700.00')
  assert.equal(byProduct.total.cells[3], 'PHP 1,200.00')
  assert.equal(byProduct.subtitle, 'Cashier: Jerly')
  const byCategory = salesBreakdownReport({ kind: 'category', rows: [{ category: 'Grocery', quantity: 3, revenue: 700 }, { category: 'Drinks', quantity: 4, revenue: 500 }] })
  assert.equal(byCategory.sections[0].rows[0][4], '58.3%')
  assert.equal(byCategory.total.cells[4], '100.0%')
  renders(byProduct); renders(byCategory)
})

test('stock history: adds are green, removals are plain, and the added / removed totals are right', () => {
  const report = stockHistoryReport({ product: { name: 'SWAKTO CASE', barcode: '4800', unit: 'Piece', qty: 25 }, movements: [
    { time: day(14), type: 'Stock In', change: 24, previous: 1, next: 25, reference: 'stock_in', by: 'Admin', notes: '' },
    { time: day(13), type: 'Sale', change: -2, previous: 27, next: 25, reference: 'sale abc', by: 'Jerly', notes: 'Sale 2026' },
  ] })
  assert.deepEqual(report.sections[0].rows.map((r) => r.tone), ['good', ''])
  assert.equal(report.sections[0].rows[0].cells[2], '+24')
  assert.equal(report.sections[0].rows[1].cells[2], '-2')
  assert.equal(cards(report).Added, '24 Piece')
  assert.equal(cards(report).Removed, '2 Piece')
  assert.match(report.subtitle, /SWAKTO CASE - Barcode 4800/)
  renders(report)
})

test('stock sheet: by category (A-Z), a blank Counted column, out-of-stock in red, counts in the cards', () => {
  const report = stockSheetReport({ products: [
    { name: 'Rice', barcode: '1', category: 'Grocery', qty: 10, unit: 'kg', price: 50, status: 'ok' },
    { name: 'Coke', barcode: '2', category: 'Drinks', qty: 0, unit: 'pc', price: 20, status: 'critical' },
    { name: 'Soap', barcode: '3', category: 'Grocery', qty: 2, unit: 'pc', price: 30, status: 'low' },
  ] })
  assert.deepEqual(report.sections.map((s) => s.heading), ['DRINKS', 'GROCERY'])
  assert.equal(report.sections[0].rows[0].tone, 'bad')
  assert.equal(report.sections[0].rows[0].cells[5], 'Out of stock')
  assert.equal(report.sections[1].rows[1].cells[5], 'Low')
  assert.equal(report.sections[1].rows[0].cells.at(-1), '_______')
  assert.equal(cards(report)['Out of stock'], '1')
  assert.equal(cards(report)['Low stock'], '1')
  assert.deepEqual(report.signatures, ['Counted by', 'Checked by', 'Date counted'])
  const plain = stockSheetReport({ products: [], withCountColumn: false })
  assert.equal(plain.columns.some((c) => c.label === 'Counted'), false)
  assert.equal(plain.signatures.length, 0)
  renders(report); renders(plain)
})

test('a receipt with no recorded items shows a dash, not a misleading 0', async () => {
  const { transactionsReport } = await import('../src/admin-page/utils/reportBuilders.js')
  const report = transactionsReport({ receipts: [{ id: 'a', receiptNo: 'T1', createdAt: day(14), cashierName: 'X', rawStatus: 'completed', paymentMethod: 'cash', totalAmount: 10, itemCount: null, missingItems: true, items: [] }] })
  const itemsIndex = report.columns.findIndex((column) => column.label === 'Items')
  assert.equal(report.sections[0].rows[0].cells[itemsIndex], '-')
})

test('every report is happy with no rows at all', () => {
  for (const report of [cashReconciliationReport(), cashCountsReport(), auditLogReport(), activityLogReport(), salesBreakdownReport(), stockHistoryReport(), stockSheetReport()]) {
    renders(report)
    assert.doesNotMatch(buildReportPdf(report), /NaN|Infinity|undefined/)
  }
})
