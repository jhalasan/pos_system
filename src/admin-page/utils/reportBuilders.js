// The report models for each admin screen (see reportEngine.js). Every builder
// takes exactly the rows the screen is showing, so the paper can never say
// something different from the screen.
import { groupRowsByDay, reportCount, reportMoney, reportSignedMoney, reportTime } from './reportEngine.js'
import { paymentBreakdown, paymentLabel } from './receiptPayments.js'

const isVoided = (record) => String(record.rawStatus || record.status || 'completed').toLowerCase() === 'voided'

function receiptItemCount(receipt) {
  if (receipt.itemCount !== null && receipt.itemCount !== undefined) return Number(receipt.itemCount) || 0
  return (receipt.items || []).reduce((sum, item) => sum + (Number(item.quantity) || 0), 0)
}

// A receipt whose lines were never recorded shows "-", like "Untracked" on screen,
// instead of a misleading 0.
const receiptItemsCell = (receipt) => (receipt.missingItems ? '-' : reportCount(receiptItemCount(receipt)))

// Transaction Logs > Transactions: every receipt, one heading per day with that
// day's total, voided receipts greyed out and left out of every total.
export function transactionsReport({ receipts = [], rangeLabel = '', filters = [] } = {}) {
  const settled = receipts.filter((receipt) => !isVoided(receipt))
  const voided = receipts.filter(isVoided)
  const sum = (list, pick) => list.reduce((total, receipt) => total + (Number(pick(receipt)) || 0), 0)
  const hasCustomers = receipts.some((receipt) => String(receipt.customerName || '').trim())

  const columns = [
    { label: 'Time', weight: 9 },
    { label: 'Receipt No.', weight: 20 },
    { label: 'Cashier', weight: 15 },
    ...(hasCustomers ? [{ label: 'Customer', weight: 13 }] : []),
    { label: 'Payment', weight: 9 },
    { label: 'Status', weight: 9 },
    { label: 'Items', weight: 6, align: 'right' },
    { label: 'Total', weight: 13, align: 'right' },
  ]
  const line = (receipt) => [
    reportTime(receipt.createdAt),
    receipt.receiptNo || receipt.transactionNo || '',
    receipt.cashierName || '',
    ...(hasCustomers ? [receipt.customerName || ''] : []),
    paymentLabel(receipt),
    isVoided(receipt) ? 'Voided' : (receipt.status || 'Completed'),
    receiptItemsCell(receipt),
    reportMoney(receipt.totalAmount),
  ]
  const blanks = (n) => Array.from({ length: n }, () => '')
  const totalCells = (count, amount) => [...blanks(columns.length - 2), reportCount(count), reportMoney(amount)]

  const sections = groupRowsByDay(receipts, (receipt) => receipt.createdAt).map((day) => {
    const daySettled = day.items.filter((receipt) => !isVoided(receipt))
    return {
      heading: day.heading,
      headingNote: `${reportCount(daySettled.length)} receipt(s) - ${reportMoney(sum(daySettled, (r) => r.totalAmount))}`,
      rows: day.items.map((receipt) => ({ cells: line(receipt), tone: isVoided(receipt) ? 'muted' : '' })),
      subtotal: { label: `Day total (${reportCount(daySettled.length)} receipts, voided not counted)`, cells: totalCells(sum(daySettled, receiptItemCount), sum(daySettled, (r) => r.totalAmount)) },
    }
  })

  return {
    title: 'Transaction Register',
    subtitle: 'Every receipt in the period, listed by day.',
    rangeLabel,
    filters,
    orientation: 'portrait',
    cards: [
      ['Sales total', reportMoney(sum(settled, (r) => r.totalAmount))],
      ['Receipts', reportCount(settled.length)],
      ['Cash', reportMoney(sum(settled, (r) => paymentBreakdown(r).cash))],
      ['GCash', reportMoney(sum(settled, (r) => paymentBreakdown(r).gcash))],
      ['Voided', `${reportCount(voided.length)} (${reportMoney(sum(voided, (r) => r.totalAmount))})`],
    ],
    columns,
    sections,
    total: { label: 'TOTAL (voided not counted)', cells: totalCells(sum(settled, receiptItemCount), sum(settled, (r) => r.totalAmount)) },
    notes: [
      'Voided receipts are listed in gray and are not counted in any total. Cash and GCash include the matching part of split payments.',
    ],
    emptyMessage: 'No transactions match the filters.',
  }
}

// GCash Payments: a reconciliation sheet to check against the GCash app. A
// payment with no reference number cannot be matched, so it is flagged in red.
export function gcashReport({ payments = [], rangeLabel = '', filters = [] } = {}) {
  const status = (payment) => String(payment.status || 'completed').toLowerCase()
  const settled = payments.filter((payment) => status(payment) !== 'voided')
  const missingRef = (payment) => status(payment) !== 'voided' && !String(payment.referenceNumber || '').trim()
  const sum = (list, pick) => list.reduce((total, payment) => total + (Number(pick(payment)) || 0), 0)
  const direct = settled.filter((payment) => payment.paymentType === 'GCash')
  const split = settled.filter((payment) => payment.paymentType === 'Split')
  const flagged = payments.filter(missingRef)

  const columns = [
    { label: 'Time', weight: 9 },
    { label: 'Transaction No.', weight: 20 },
    { label: 'Type', weight: 6 },
    { label: 'Cashier', weight: 17 },
    { label: 'Reference No.', weight: 15 },
    { label: 'Status', weight: 10 },
    { label: 'GCash Amount', weight: 12, align: 'right' },
    { label: 'Sale Total', weight: 12, align: 'right' },
  ]
  const line = (payment) => [
    reportTime(payment.createdAt),
    payment.transactionNo || '',
    payment.paymentType || 'GCash',
    payment.cashierName || '',
    String(payment.referenceNumber || '').trim() || (status(payment) === 'voided' ? '-' : 'NO REFERENCE'),
    status(payment) === 'voided' ? 'Voided' : 'Completed',
    reportMoney(payment.amount),
    reportMoney(payment.totalAmount),
  ]
  const totalCells = (amount) => ['', '', '', '', '', '', reportMoney(amount), '']

  const sections = groupRowsByDay(payments, (payment) => payment.createdAt).map((day) => {
    const daySettled = day.items.filter((payment) => status(payment) !== 'voided')
    return {
      heading: day.heading,
      headingNote: `${reportCount(daySettled.length)} payment(s) - ${reportMoney(sum(daySettled, (p) => p.amount))}`,
      rows: day.items.map((payment) => ({ cells: line(payment), tone: status(payment) === 'voided' ? 'muted' : (missingRef(payment) ? 'bad' : '') })),
      subtotal: { label: `Day GCash total (${reportCount(daySettled.length)} payments, voided not counted)`, cells: totalCells(sum(daySettled, (p) => p.amount)) },
    }
  })

  return {
    title: 'GCash Payments Reconciliation',
    subtitle: 'Direct GCash sales and the GCash part of split payments, listed by day, to check against the GCash app.',
    rangeLabel,
    filters,
    orientation: 'portrait',
    cards: [
      ['GCash total', reportMoney(sum(settled, (p) => p.amount))],
      ['Direct GCash', reportMoney(sum(direct, (p) => p.amount))],
      ['Split GCash', reportMoney(sum(split, (p) => p.amount))],
      ['Payments', reportCount(settled.length)],
      ['No reference', `${reportCount(flagged.length)} (${reportMoney(sum(flagged, (p) => p.amount))})`],
    ],
    columns,
    sections,
    total: { label: 'TOTAL GCASH (voided not counted)', cells: totalCells(sum(settled, (p) => p.amount)) },
    signatures: ['Prepared by', 'Checked by (against GCash app)', 'Date checked'],
    notes: [
      'GCash Amount is the GCash part of the sale; for a split payment the rest was paid in cash. Voided payments are shown in gray and are not counted. Lines in red have no reference number, so they cannot be matched in the GCash app.',
    ],
    emptyMessage: 'No GCash payments match the filters.',
  }
}

// ---------------------------------------------------------------------------
// Audit > Summary: the cash reconciliation sheet. One line per cashier, with
// the money in, the money out, what the drawer should hold and what was counted.
// A shortage is red; a drawer nobody counted is grey. Signed by a manager.
// rows: [{ cashier, beginning, cashSales, cashIn, cashOut, expected, actual, variance, status, method, flags: [] }]
export function cashReconciliationReport({ rows = [], rangeLabel = '', filters = [] } = {}) {
  const sum = (pick) => rows.reduce((total, row) => total + (Number(pick(row)) || 0), 0)
  const isShort = (row) => /short/i.test(row.status || '')
  const notCounted = (row) => /missing|not counted/i.test(row.status || '')
  const shortages = rows.filter(isShort)
  return {
    title: 'Cash Reconciliation',
    subtitle: 'Cash sales and drawer count by cashier: what the drawer should hold, what was counted, and the difference.',
    rangeLabel,
    filters,
    orientation: 'landscape',
    cards: [
      ['Cashiers', reportCount(rows.length)],
      ['Cash sales', reportMoney(sum((r) => r.cashSales))],
      ['Expected cash', reportMoney(sum((r) => r.expected))],
      ['Counted cash', reportMoney(sum((r) => r.actual))],
      ['Net difference', reportSignedMoney(sum((r) => r.variance))],
    ],
    columns: [
      { label: 'Cashier', weight: 13 },
      { label: 'Opening', weight: 9, align: 'right' },
      { label: 'Cash Sales', weight: 11, align: 'right' },
      { label: 'Cash In', weight: 8, align: 'right' },
      { label: 'Cash Out', weight: 8, align: 'right' },
      { label: 'Expected', weight: 11, align: 'right' },
      { label: 'Counted', weight: 11, align: 'right' },
      { label: 'Difference', weight: 11, align: 'right' },
      { label: 'Status', weight: 9, wrap: true },
      { label: 'Method', weight: 8, wrap: true },
      { label: 'Flags', weight: 15, wrap: true },
    ],
    sections: [{
      rows: rows.map((row) => ({
        cells: [
          row.cashier, reportMoney(row.beginning), reportMoney(row.cashSales), reportMoney(row.cashIn), reportMoney(row.cashOut),
          reportMoney(row.expected), reportMoney(row.actual), reportSignedMoney(row.variance), row.status || '', row.method || '',
          (row.flags || []).join(', ') || '-',
        ],
        tone: isShort(row) ? 'bad' : (notCounted(row) ? 'muted' : ''),
      })),
    }],
    total: {
      label: 'TOTAL',
      cells: ['', reportMoney(sum((r) => r.beginning)), reportMoney(sum((r) => r.cashSales)), reportMoney(sum((r) => r.cashIn)), reportMoney(sum((r) => r.cashOut)),
        reportMoney(sum((r) => r.expected)), reportMoney(sum((r) => r.actual)), reportSignedMoney(sum((r) => r.variance)), '', '', ''],
    },
    signatures: ['Prepared by', 'Reviewed by (manager)', 'Date reviewed'],
    notes: [
      `Expected = opening cash + cash sales + cash in - cash out. Difference = counted - expected; a minus sign is a shortage${shortages.length ? ` (${shortages.length} cashier(s) short in this period)` : ''}. Lines in red are short; gray lines were never counted.`,
    ],
    emptyMessage: 'No cash reconciliation matches the filters.',
  }
}

// Audit > Cash Counts: every drawer count and shift closing (Z-read), by day.
// rows: [{ time, cashier, type, device, expected, actual, variance, method, breakdown }]
export function cashCountsReport({ rows = [], rangeLabel = '', filters = [] } = {}) {
  const num = (value) => (value === null || value === undefined ? null : Number(value))
  const diff = (row) => (num(row.variance) ?? ((num(row.actual) ?? 0) - (num(row.expected) ?? 0)))
  const sections = groupRowsByDay(rows, (row) => row.time).map((day) => ({
    heading: day.heading,
    headingNote: `${reportCount(day.items.length)} count(s) - net ${reportSignedMoney(day.items.reduce((total, row) => total + diff(row), 0))}`,
    rows: day.items.map((row) => ({
      cells: [
        reportTime(row.time), row.cashier || '', row.type || '', row.device || '-',
        num(row.expected) === null ? '-' : reportMoney(row.expected), num(row.actual) === null ? '-' : reportMoney(row.actual),
        reportSignedMoney(diff(row)), row.method || '', row.breakdown || '',
      ],
      tone: diff(row) < -0.99 ? 'bad' : '',
    })),
  }))
  const total = rows.reduce((sum, row) => sum + diff(row), 0)
  const short = rows.filter((row) => diff(row) < -0.99)
  return {
    title: 'Cash Count Register',
    subtitle: 'Every drawer count and shift closing in the period, with what was expected, what was counted and the difference.',
    rangeLabel,
    filters,
    orientation: 'landscape',
    cards: [
      ['Counts', reportCount(rows.length)],
      ['Short counts', reportCount(short.length)],
      ['Total shortage', reportMoney(Math.abs(short.reduce((sum, row) => sum + diff(row), 0)))],
      ['Net difference', reportSignedMoney(total)],
    ],
    columns: [
      { label: 'Time', weight: 8 },
      { label: 'Cashier', weight: 13 },
      { label: 'Type', weight: 9 },
      { label: 'Device', weight: 9 },
      { label: 'Expected', weight: 11, align: 'right' },
      { label: 'Counted', weight: 11, align: 'right' },
      { label: 'Difference', weight: 12, align: 'right' },
      { label: 'Method', weight: 9, wrap: true },
      { label: 'Breakdown', weight: 18, wrap: true },
    ],
    sections,
    total: { label: 'NET DIFFERENCE', cells: ['', '', '', '', '', '', reportSignedMoney(total), '', ''] },
    signatures: ['Prepared by', 'Reviewed by (manager)', 'Date reviewed'],
    notes: ['Difference = counted - expected. A minus sign is a shortage; lines in red are short by PHP 1 or more.'],
    emptyMessage: 'No cash counts in this period.',
  }
}

// Audit > Audit Logs: drawer, cash-flow, shift, count and security events.
// rows: [{ time, cashier, action, device, amount, detail }]
export function auditLogReport({ rows = [], rangeLabel = '', filters = [] } = {}) {
  const sections = groupRowsByDay(rows, (row) => row.time).map((day) => ({
    heading: day.heading,
    headingNote: `${reportCount(day.items.length)} event(s)`,
    rows: day.items.map((row) => ({
      cells: [reportTime(row.time), row.cashier || '', row.action || '', row.device || '-', row.amount ? reportMoney(row.amount) : '-', row.detail || ''],
      tone: /security alert/i.test(row.action || '') ? 'bad' : '',
    })),
  }))
  return {
    title: 'Audit Log',
    subtitle: 'Cash drawer, cash flow, shift, count and security events.',
    rangeLabel,
    filters,
    orientation: 'landscape',
    cards: [
      ['Events', reportCount(rows.length)],
      ['Security alerts', reportCount(rows.filter((row) => /security alert/i.test(row.action || '')).length)],
      ['Cashiers', reportCount(new Set(rows.map((row) => row.cashier)).size)],
    ],
    columns: [
      { label: 'Time', weight: 7 },
      { label: 'Cashier', weight: 13 },
      { label: 'Action', weight: 15 },
      { label: 'Device', weight: 9 },
      { label: 'Amount', weight: 9, align: 'right' },
      { label: 'Details', weight: 47, wrap: true },
    ],
    sections,
    signatures: ['Prepared by', 'Reviewed by'],
    notes: ['Security alerts are shown in red.'],
    emptyMessage: 'No audit events in this period.',
  }
}

// Activity Logs: the audit trail of everything done in the system.
// logs: [{ time, user, userType, action, detail }]
export function activityLogReport({ logs = [], rangeLabel = '', filters = [] } = {}) {
  const sections = groupRowsByDay(logs, (log) => log.time).map((day) => ({
    heading: day.heading,
    headingNote: `${reportCount(day.items.length)} entr${day.items.length === 1 ? 'y' : 'ies'}`,
    rows: day.items.map((log) => [reportTime(log.time), log.user || '', log.userType || '', log.action || '', log.detail || '']),
  }))
  return {
    title: 'Activity Log',
    subtitle: 'The audit trail of what was done in the system, by day.',
    rangeLabel,
    filters,
    orientation: 'landscape',
    cards: [
      ['Entries', reportCount(logs.length)],
      ['Users', reportCount(new Set(logs.map((log) => log.user)).size)],
      ['Kinds of action', reportCount(new Set(logs.map((log) => log.action)).size)],
    ],
    columns: [
      { label: 'Time', weight: 7 },
      { label: 'User', weight: 13 },
      { label: 'Type', weight: 8 },
      { label: 'Action', weight: 15 },
      { label: 'Details', weight: 57, wrap: true },
    ],
    sections,
    notes: ['Long details are shortened on paper; the full text is in the system.'],
    emptyMessage: 'No activity in this period.',
  }
}

// By Cashier: product or category sales for one cashier (or all).
// rows: product rows { product, category, quantity, revenue } or category rows { category, quantity, revenue }
export function salesBreakdownReport({ kind = 'product', rows = [], rangeLabel = '', filters = [], cashierLabel = 'All cashiers' } = {}) {
  const byProduct = kind === 'product'
  const totalRevenue = rows.reduce((sum, row) => sum + (Number(row.revenue) || 0), 0)
  const totalQuantity = rows.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0)
  const share = (part) => (totalRevenue > 0 ? `${((part / totalRevenue) * 100).toFixed(1)}%` : '-')
  let sections
  let columns
  if (byProduct) {
    const groups = new Map()
    for (const row of rows) {
      if (!groups.has(row.category)) groups.set(row.category, [])
      groups.get(row.category).push(row)
    }
    columns = [
      { label: '#', weight: 4 }, { label: 'Product', weight: 52 },
      { label: 'Quantity Sold', weight: 20, align: 'right' }, { label: 'Revenue', weight: 24, align: 'right' },
    ]
    sections = [...groups.entries()]
      .map(([category, items]) => ({ category, items, revenue: items.reduce((s, r) => s + (Number(r.revenue) || 0), 0), quantity: items.reduce((s, r) => s + (Number(r.quantity) || 0), 0) }))
      .sort((a, b) => b.revenue - a.revenue)
      .map((group) => ({
        heading: String(group.category || 'Uncategorized').toUpperCase(),
        headingNote: `${share(group.revenue)} of revenue`,
        rows: group.items.map((row, index) => [String(index + 1), row.product || '', reportCount(row.quantity), reportMoney(row.revenue)]),
        subtotal: { label: `Subtotal, ${group.category || 'Uncategorized'}`, cells: ['', '', reportCount(group.quantity), reportMoney(group.revenue)] },
      }))
  } else {
    columns = [
      { label: '#', weight: 4 }, { label: 'Category', weight: 42 },
      { label: 'Quantity Sold', weight: 18, align: 'right' }, { label: 'Revenue', weight: 22, align: 'right' }, { label: 'Share', weight: 14, align: 'right' },
    ]
    sections = [{ rows: rows.map((row, index) => [String(index + 1), row.category || 'Uncategorized', reportCount(row.quantity), reportMoney(row.revenue), share(Number(row.revenue) || 0)]) }]
  }
  return {
    title: byProduct ? 'Sales by Product' : 'Sales by Category',
    subtitle: `Cashier: ${cashierLabel}`,
    rangeLabel,
    filters,
    orientation: 'portrait',
    cards: [
      ['Revenue', reportMoney(totalRevenue)],
      ['Units sold', reportCount(totalQuantity)],
      [byProduct ? 'Products' : 'Categories', reportCount(rows.length)],
    ],
    columns,
    sections,
    total: { label: 'TOTAL', cells: byProduct ? ['', '', reportCount(totalQuantity), reportMoney(totalRevenue)] : ['', '', reportCount(totalQuantity), reportMoney(totalRevenue), '100.0%'] },
    notes: ['Voided sales are not included. Revenue is quantity times price, before discounts and refunds. Quantity counts units as sold: one case or ream counts as 1, the same as one piece.'],
    emptyMessage: 'No sales for these filters.',
  }
}

// Inventory > Item History: every stock movement of one product, as a running balance.
// movements: [{ time, type, change, previous, next, reference, by, notes }]
export function stockHistoryReport({ product = {}, movements = [], filters = [] } = {}) {
  const ins = movements.filter((m) => Number(m.change) > 0).reduce((sum, m) => sum + Number(m.change), 0)
  const outs = movements.filter((m) => Number(m.change) < 0).reduce((sum, m) => sum + Math.abs(Number(m.change)), 0)
  const unit = product.unit || 'units'
  const signed = (value) => `${Number(value) > 0 ? '+' : ''}${reportCount(value)}`
  return {
    title: 'Item Stock History',
    subtitle: [product.name, product.barcode ? `Barcode ${product.barcode}` : ''].filter(Boolean).join(' - '),
    rangeLabel: '',
    filters,
    orientation: 'landscape',
    cards: [
      ['Current stock', `${reportCount(product.qty)} ${unit}`],
      ['Movements listed', reportCount(movements.length)],
      ['Added', `${reportCount(ins)} ${unit}`],
      ['Removed', `${reportCount(outs)} ${unit}`],
    ],
    columns: [
      { label: 'Date / Time', weight: 14 },
      { label: 'Type', weight: 11 },
      { label: 'Change', weight: 8, align: 'right' },
      { label: 'Before', weight: 8, align: 'right' },
      { label: 'After', weight: 8, align: 'right' },
      { label: 'Reference', weight: 16, wrap: true },
      { label: 'By', weight: 11 },
      { label: 'Notes', weight: 24, wrap: true },
    ],
    sections: [{
      rows: movements.map((m) => ({
        cells: [m.time ? new Date(m.time).toLocaleString('en-PH') : '', m.type || '', signed(m.change), reportCount(m.previous), reportCount(m.next), m.reference || '', m.by || '', m.notes || ''],
        tone: Number(m.change) < 0 ? '' : 'good',
      })),
    }],
    notes: ['Green lines added stock (stock in, returns, count increases); the others removed it. Before and After are the running stock balance.'],
    emptyMessage: 'No stock movements recorded for this product.',
  }
}

// Product Management: a stock sheet by category, with a blank Counted column for a physical count.
// products: [{ name, barcode, category, qty, unit, price, status }]
export function stockSheetReport({ products = [], filters = [], withCountColumn = true } = {}) {
  const statusLabel = (product) => (Number(product.qty) <= 0 ? 'Out of stock' : (product.status === 'critical' ? 'Critical' : (product.status === 'low' ? 'Low' : 'OK')))
  const groups = new Map()
  for (const product of products) {
    const key = product.category || 'Uncategorized'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(product)
  }
  const columns = [
    { label: 'Product', weight: 34 },
    { label: 'Barcode', weight: 15 },
    { label: 'Unit', weight: 8 },
    { label: 'Price', weight: 10, align: 'right' },
    { label: 'In Stock', weight: 9, align: 'right' },
    { label: 'Status', weight: 10 },
    ...(withCountColumn ? [{ label: 'Counted', weight: 12, align: 'right' }] : []),
  ]
  const sections = [...groups.entries()].sort(([a], [b]) => String(a).localeCompare(String(b))).map(([category, items]) => ({
    heading: String(category).toUpperCase(),
    headingNote: `${reportCount(items.length)} product(s)`,
    rows: items.map((product) => ({
      cells: [product.name || '', product.barcode || '', product.unit || '', reportMoney(product.price), reportCount(product.qty), statusLabel(product), ...(withCountColumn ? ['_______'] : [])],
      tone: Number(product.qty) <= 0 ? 'bad' : '',
    })),
  }))
  const out = products.filter((product) => Number(product.qty) <= 0).length
  const low = products.filter((product) => Number(product.qty) > 0 && (product.status === 'low' || product.status === 'critical')).length
  return {
    title: withCountColumn ? 'Stock Sheet' : 'Product List',
    subtitle: withCountColumn ? 'Products by category with their system stock, and a blank column to write the counted quantity.' : 'Products by category with price and stock.',
    rangeLabel: '',
    filters,
    orientation: 'portrait',
    cards: [
      ['Products', reportCount(products.length)],
      ['Out of stock', reportCount(out)],
      ['Low stock', reportCount(low)],
      ['Categories', reportCount(groups.size)],
    ],
    columns,
    sections,
    total: { label: `TOTAL: ${reportCount(products.length)} product(s)`, cells: columns.map(() => '') },
    signatures: withCountColumn ? ['Counted by', 'Checked by', 'Date counted'] : [],
    notes: ['In Stock is in the product\'s own base unit. Red lines are out of stock.'],
    emptyMessage: 'No products match the filters.',
  }
}
