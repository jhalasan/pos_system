// A small report engine shared by the admin screens that need a printout or a
// PDF for tracking (receipts, GCash payments, cash audits, activity logs,
// stock movements, the product list).
//
// A screen describes its report as a plain model and gets back two renderings
// that cannot disagree: a print page (reportEngine.js, below) and an A4 PDF file
// (reportEnginePdf.js). Cells are text the screen has already formatted, so
// money should be written "PHP 1,234.50" (the PDF fonts cannot draw the peso
// sign; a "₱" is converted to "PHP " there).
//
//   {
//     title, subtitle, rangeLabel, filters: [], storeName, storeAddress, generatedAt,
//     orientation: 'portrait' | 'landscape',
//     cards: [[label, value], ...],               up to 5 key figures at the top
//     columns: [{ label, align: 'left'|'right'|'center', weight, wrap }],
//     sections: [{ heading, headingNote, rows, subtotal: { label, cells } }],
//         a row is an array of cells, or { cells, tone: 'muted'|'bad'|'good'|'bold' }
//     total: { label, cells },                    grand total line
//     signatures: ['Prepared by', 'Checked by'],  sign-off lines at the end
//     notes: [], emptyMessage
//   }

export const REPORT_TONES = ['muted', 'bad', 'good', 'bold']

export function normalizeRow(row) {
  if (Array.isArray(row)) return { cells: row, tone: '' }
  return { cells: row?.cells || [], tone: REPORT_TONES.includes(row?.tone) ? row.tone : '' }
}

export function reportMoney(value) {
  const amount = Number(value) || 0
  return `PHP ${amount.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

// Money with an explicit sign, for variances: "-PHP 12.00" / "+PHP 5.00" / "PHP 0.00".
export function reportSignedMoney(value) {
  const amount = Number(value) || 0
  if (Math.abs(amount) < 0.005) return reportMoney(0)
  return `${amount < 0 ? '-' : '+'}${reportMoney(Math.abs(amount))}`
}

export function reportCount(value) {
  return (Number(value) || 0).toLocaleString('en-PH', { maximumFractionDigits: 3 })
}

export function reportDayKey(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function reportDayHeading(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return 'Unknown date'
  return date.toLocaleDateString('en-PH', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
}

export function reportTime(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return '-'
  return date.toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit' })
}

// Rows grouped under a heading per calendar day, in the order they arrive:
// [{ key, heading, items: [...] }]
export function groupRowsByDay(items, getDate) {
  const groups = []
  const byKey = new Map()
  for (const item of items) {
    const key = reportDayKey(getDate(item)) || 'unknown'
    if (!byKey.has(key)) {
      const group = { key, heading: reportDayHeading(getDate(item)), items: [] }
      byKey.set(key, group)
      groups.push(group)
    }
    byKey.get(key).items.push(item)
  }
  return groups
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]))
}

function columnWidths(columns) {
  const total = columns.reduce((sum, column) => sum + (Number(column.weight) || 1), 0)
  return columns.map((column) => ((Number(column.weight) || 1) / total) * 100)
}

export function reportFilenameFor(base, { fromDate = '', toDate = '' } = {}) {
  const period = fromDate && toDate
    ? (fromDate === toDate ? fromDate : `${fromDate}_to_${toDate}`)
    : (fromDate ? `from_${fromDate}` : (toDate ? `up_to_${toDate}` : 'all-dates'))
  return `${String(base).replace(/[^A-Za-z0-9_-]/g, '-')}_${period.replace(/[^A-Za-z0-9_-]/g, '-')}.pdf`
}

export function buildReportHtml(model) {
  const {
    title = 'Report', subtitle = '', rangeLabel = '', filters = [], storeName = '', storeAddress = [],
    generatedAt = new Date(), orientation = 'portrait', cards = [], columns = [], sections = [],
    total = null, signatures = [], notes = [], emptyMessage = 'Nothing to show for this period.',
  } = model
  const widths = columnWidths(columns)
  const cell = (text, index, tag = 'td') => `<${tag} class="${columns[index]?.align === 'right' ? 'num' : (columns[index]?.align === 'center' ? 'ctr' : '')}${columns[index]?.wrap ? ' wrap' : ''}">${escapeHtml(text)}</${tag}>`
  const rowHtml = (row) => {
    const { cells, tone } = normalizeRow(row)
    return `<tr class="${tone}">${columns.map((_, index) => cell(cells[index] ?? '', index)).join('')}</tr>`
  }
  const labelRow = (line, className) => {
    const cells = line.cells || []
    // The label sits across the leading empty columns.
    const first = cells.findIndex((text, index) => index > 0 && String(text ?? '') !== '')
    const span = first > 0 ? first : 1
    return `<tr class="${className}"><td colspan="${span}">${escapeHtml(line.label ?? cells[0] ?? '')}</td>${columns.slice(span).map((_, offset) => cell(cells[span + offset] ?? '', span + offset)).join('')}</tr>`
  }
  const body = sections.length
    ? sections.map((section) => `<tbody>
${section.heading ? `<tr class="group"><td colspan="${columns.length}">${escapeHtml(section.heading)}${section.headingNote ? ` <span>${escapeHtml(section.headingNote)}</span>` : ''}</td></tr>` : ''}
${(section.rows || []).map(rowHtml).join('\n')}
${section.subtotal ? labelRow(section.subtotal, 'subtotal') : ''}
</tbody>`).join('\n')
    : `<tbody><tr><td colspan="${columns.length}" class="empty">${escapeHtml(emptyMessage)}</td></tr></tbody>`

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}${rangeLabel ? ` - ${escapeHtml(rangeLabel)}` : ''}</title>
<style>
  @page { size: A4 ${orientation === 'landscape' ? 'landscape' : 'portrait'}; margin: 12mm; }
  * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { margin: 0; font-family: Arial, sans-serif; font-size: 11px; color: #111827; }
  header { text-align: center; border-bottom: 2px solid #111827; padding-bottom: 8px; }
  header strong { display: block; font-size: 15px; }
  header span { display: block; font-size: 10px; color: #4b5563; }
  h1 { margin: 10px 0 2px; font-size: 18px; }
  p { margin: 2px 0; }
  .sub { color: #4b5563; }
  .cards { display: flex; gap: 8px; margin: 10px 0 4px; }
  .card { flex: 1; border: 1px solid #9ca3af; border-radius: 4px; padding: 6px 8px; }
  .card span { display: block; font-size: 9px; color: #4b5563; text-transform: uppercase; }
  .card strong { font-size: 14px; }
  table { width: 100%; margin-top: 10px; border-collapse: collapse; table-layout: fixed; }
  th, td { padding: 3px 5px; border-bottom: 1px solid #e5e7eb; text-align: left; vertical-align: top; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  td.wrap { white-space: normal; overflow-wrap: anywhere; }
  th { border-bottom: 2px solid #111827; font-size: 10px; }
  .num { text-align: right; overflow: visible; text-overflow: clip; } .ctr { text-align: center; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
  .group { break-after: avoid; }
  .group td { padding-top: 9px; font-size: 12px; font-weight: bold; background: #f3f4f6; }
  .group span { float: right; font-size: 10px; font-weight: normal; color: #4b5563; }
  .subtotal td { border-top: 1px solid #111827; font-weight: bold; }
  .total td { border-top: 2px solid #111827; border-bottom: 2px solid #111827; font-size: 13px; font-weight: bold; }
  tr.muted td { color: #6b7280; } tr.bad td { color: #b91c1c; } tr.good td { color: #15803d; } tr.bold td { font-weight: bold; }
  td.empty { padding: 14px 5px; color: #6b7280; text-align: center; }
  .signatures { display: flex; gap: 28px; margin-top: 46px; break-inside: avoid; }
  .signatures div { flex: 1; border-top: 1px solid #111827; padding-top: 3px; font-size: 10px; color: #4b5563; }
  .note { margin-top: 8px; color: #4b5563; font-size: 10px; }
</style>
</head>
<body>
${storeName ? `<header><strong>${escapeHtml(storeName)}</strong>${storeAddress.map((line) => `<span>${escapeHtml(line)}</span>`).join('')}</header>` : ''}
<h1>${escapeHtml(title)}</h1>
${subtitle ? `<p class="sub">${escapeHtml(subtitle)}</p>` : ''}
${rangeLabel ? `<p><strong>Period:</strong> ${escapeHtml(rangeLabel)}</p>` : ''}
${filters.length ? `<p><strong>Filters:</strong> ${filters.map(escapeHtml).join('; ')}</p>` : ''}
<p class="sub"><strong>Printed:</strong> ${escapeHtml(generatedAt.toLocaleString('en-PH'))}</p>
${cards.length ? `<div class="cards">${cards.map(([label, value]) => `<div class="card"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join('')}</div>` : ''}
<table>
<colgroup>${widths.map((width) => `<col style="width:${width.toFixed(2)}%">`).join('')}</colgroup>
<thead><tr>${columns.map((column) => `<th class="${column.align === 'right' ? 'num' : (column.align === 'center' ? 'ctr' : '')}">${escapeHtml(column.label)}</th>`).join('')}</tr></thead>
${body}
${total ? `<tbody>${labelRow(total, 'total')}</tbody>` : ''}
</table>
${signatures.length ? `<div class="signatures">${signatures.map((label) => `<div>${escapeHtml(label)}</div>`).join('')}</div>` : ''}
${notes.map((note) => `<p class="note">${escapeHtml(note)}</p>`).join('\n')}
</body>
</html>`
}
