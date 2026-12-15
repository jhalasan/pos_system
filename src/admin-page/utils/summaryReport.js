// Printable Product / Category Sales Summary for Transaction Logs.
//
// The report is its own HTML document printed from a hidden iframe, so none of
// the app's sidebar, filters or scrolling table ends up on paper. It carries no
// inline script: the desktop app's content security policy (script-src 'self')
// would block one, so print() is called from here instead.

const FRAME_ID = 'nexa-summary-print-frame'

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]))
}

export function money(value) {
  return `₱${(Number(value) || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function count(value) {
  return (Number(value) || 0).toLocaleString('en-PH', { maximumFractionDigits: 3 })
}

function dayLabel(dateKey) {
  const date = new Date(`${dateKey}T00:00:00`)
  return Number.isNaN(date.getTime())
    ? String(dateKey)
    : date.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' })
}

export function reportRangeLabel({ fromDate = '', toDate = '' } = {}) {
  if (fromDate && toDate) return fromDate === toDate ? dayLabel(fromDate) : `${dayLabel(fromDate)} to ${dayLabel(toDate)}`
  if (fromDate) return `From ${dayLabel(fromDate)}`
  if (toDate) return `Up to ${dayLabel(toDate)}`
  return 'All dates'
}

export function sumOf(rows, field) {
  return rows.reduce((sum, row) => sum + (Number(row[field]) || 0), 0)
}

export function share(part, whole) {
  return whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : '-'
}

// Product rows under their category, biggest category first. The rows keep the
// order they arrive in (biggest seller first) inside each category.
export function groupByCategory(rows) {
  const groups = new Map()
  for (const row of rows) {
    if (!groups.has(row.category)) groups.set(row.category, [])
    groups.get(row.category).push(row)
  }
  return [...groups.entries()]
    .map(([category, items]) => ({ category, items, quantity: sumOf(items, 'quantity'), revenue: sumOf(items, 'revenue') }))
    .sort((a, b) => b.revenue - a.revenue)
}

function productTable(rows, totalRevenue) {
  // One <tbody> per category so its heading is not left alone at a page foot.
  return groupByCategory(rows).map((group) => `<tbody>
<tr class="group"><td colspan="4">${escapeHtml(group.category)} <span>${share(group.revenue, totalRevenue)} of revenue</span></td></tr>
${group.items.map((row, index) => `<tr><td class="rank">${index + 1}</td><td>${escapeHtml(row.product)}</td><td class="num">${count(row.quantity)}</td><td class="num">${money(row.revenue)}</td></tr>`).join('')}
<tr class="subtotal"><td></td><td>Subtotal, ${escapeHtml(group.category)}</td><td class="num">${count(group.quantity)}</td><td class="num">${money(group.revenue)}</td></tr>
</tbody>`).join('')
}

function categoryTable(rows, totalRevenue) {
  return `<tbody>${rows.map((row, index) => `<tr><td class="rank">${index + 1}</td><td>${escapeHtml(row.category)}</td><td class="num">${count(row.quantity)}</td><td class="num">${money(row.revenue)}</td><td class="num">${share(row.revenue, totalRevenue)}</td></tr>`).join('')}</tbody>`
}

// What the report says about its figures, shared by the printed page and the PDF.
export function reportNotes(filters = []) {
  const notes = [
    'Voided sales are not included. Revenue is quantity times price, before discounts and refunds, so the TOTAL line can differ from the Sales total at the top. Quantity counts units as sold: one case or ream counts as 1, the same as one piece.',
  ]
  if (filters.some((filter) => /^(Product|Category):/.test(filter))) {
    notes.push('A product or category filter selects whole receipts, so other items bought on those receipts are listed too.')
  }
  return notes
}

// File name for a saved report, e.g. Product-Sales-Summary_2026-12-01_to_2026-12-15.pdf
export function reportFilename({ kind = 'products', fromDate = '', toDate = '' } = {}) {
  const title = kind === 'products' ? 'Product-Sales-Summary' : 'Category-Sales-Summary'
  const period = fromDate && toDate
    ? (fromDate === toDate ? fromDate : `${fromDate}_to_${toDate}`)
    : (fromDate ? `from_${fromDate}` : (toDate ? `up_to_${toDate}` : 'all-dates'))
  return `${title}_${period.replace(/[^A-Za-z0-9_-]/g, '-')}.pdf`
}

export function buildSummaryReportHtml({
  kind = 'products',
  rows = [],
  rangeLabel = 'All dates',
  filters = [],
  salesCount = 0,
  salesTotal = 0,
  storeName = '',
  storeAddress = [],
  generatedAt = new Date(),
} = {}) {
  const byProduct = kind === 'products'
  const title = `${byProduct ? 'Product' : 'Category'} Sales Summary`
  const totalQuantity = sumOf(rows, 'quantity')
  const totalRevenue = sumOf(rows, 'revenue')
  const cards = [
    ['Sales total', money(salesTotal)],
    ['Number of sales', count(salesCount)],
    ['Average per sale', money(salesCount > 0 ? salesTotal / salesCount : 0)],
    [byProduct ? 'Products sold' : 'Categories sold', count(rows.length)],
  ].map(([label, value]) => `<div class="card"><span>${label}</span><strong>${value}</strong></div>`).join('')
  const head = byProduct
    ? '<th class="rank">#</th><th>Product</th><th class="num">Quantity Sold</th><th class="num">Revenue</th>'
    : '<th class="rank">#</th><th>Category</th><th class="num">Quantity Sold</th><th class="num">Revenue</th><th class="num">Share</th>'

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${title} - ${escapeHtml(rangeLabel)}</title>
<style>
  @page { margin: 12mm; }
  * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { margin: 0; font-family: Arial, sans-serif; font-size: 12px; color: #111827; }
  header { text-align: center; border-bottom: 2px solid #111827; padding-bottom: 8px; }
  header strong { display: block; font-size: 15px; }
  header span { display: block; font-size: 11px; color: #4b5563; }
  h1 { margin: 10px 0 2px; font-size: 18px; }
  p { margin: 2px 0; }
  .cards { display: flex; gap: 8px; margin: 10px 0 4px; }
  .card { flex: 1; border: 1px solid #9ca3af; border-radius: 4px; padding: 6px 8px; }
  .card span { display: block; font-size: 10px; color: #4b5563; text-transform: uppercase; }
  .card strong { font-size: 15px; }
  table { width: 100%; margin-top: 10px; border-collapse: collapse; }
  th, td { padding: 4px 6px; border-bottom: 1px solid #d1d5db; text-align: left; vertical-align: top; }
  th { border-bottom: 2px solid #111827; }
  .rank { width: 28px; color: #6b7280; }
  .num { text-align: right; white-space: nowrap; }
  tr { break-inside: avoid; }
  .group { break-after: avoid; }
  .group td { padding-top: 12px; font-size: 13px; font-weight: bold; text-transform: uppercase; background: #f3f4f6; }
  .group span { float: right; font-size: 11px; font-weight: normal; text-transform: none; color: #4b5563; }
  .subtotal td { font-weight: bold; }
  .total td { border-top: 2px solid #111827; border-bottom: 2px solid #111827; font-size: 14px; font-weight: bold; }
  .note { margin-top: 10px; color: #4b5563; font-size: 11px; }
</style>
</head>
<body>
${storeName ? `<header><strong>${escapeHtml(storeName)}</strong>${storeAddress.map((line) => `<span>${escapeHtml(line)}</span>`).join('')}</header>` : ''}
<h1>${title}</h1>
<p><strong>Period:</strong> ${escapeHtml(rangeLabel)}</p>
${filters.length ? `<p><strong>Filters:</strong> ${filters.map(escapeHtml).join('; ')}</p>` : ''}
<p><strong>Printed:</strong> ${escapeHtml(generatedAt.toLocaleString('en-PH'))}</p>
<div class="cards">${cards}</div>
<table>
<thead><tr>${head}</tr></thead>
${byProduct ? productTable(rows, totalRevenue) : categoryTable(rows, totalRevenue)}
<tbody><tr class="total"><td></td><td>TOTAL</td><td class="num">${count(totalQuantity)}</td><td class="num">${money(totalRevenue)}</td>${byProduct ? '' : `<td class="num">${share(totalRevenue, totalRevenue)}</td>`}</tr></tbody>
</table>
${reportNotes(filters).map((note) => `<p class="note">${escapeHtml(note)}</p>`).join('\n')}
</body>
</html>`
}

export function printHtmlDocument(html, doc = globalThis.document) {
  // The previous frame is removed here rather than right after print(): the
  // print preview can still be reading it when print() returns.
  doc.getElementById(FRAME_ID)?.remove()
  const frame = doc.createElement('iframe')
  frame.id = FRAME_ID
  frame.setAttribute('aria-hidden', 'true')
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;'
  doc.body.appendChild(frame)
  const target = frame.contentWindow
  target.document.open()
  target.document.write(html)
  target.document.close()
  target.focus()
  target.print()
}
