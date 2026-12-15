// The Product / Category Sales Summary as a real A4 PDF file.
//
// Written by hand (like the receipt PDF in receiptPrinter.js) so no library is
// needed: the 14 standard PDF fonts are built into every viewer, and the file is
// plain ASCII, which both the desktop save command and a browser download pass
// through unchanged. Anything outside printable ASCII is shown as "?" (accents
// are stripped first), and the peso sign is written as "PHP".
import { count, groupByCategory, reportNotes, share, sumOf } from './summaryReport.js'

const PAGE_WIDTH = 595.28
const PAGE_HEIGHT = 841.89
const MARGIN = 40
const LEFT = MARGIN
const RIGHT = PAGE_WIDTH - MARGIN
const FOOTER_Y = PAGE_HEIGHT - 26
const BODY_BOTTOM = PAGE_HEIGHT - 52

// Advance widths (1/1000 em) of Helvetica and Helvetica-Bold for the printable
// ASCII characters 32..126, from the Adobe font metrics.
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
]
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
]

// Printable ASCII only; accents dropped, everything else becomes "?".
export function pdfText(value) {
  return String(value ?? '')
    .replace(/\u20b1/g, 'PHP ')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7E]/g, '?')
}

function pdfEscape(value) {
  return pdfText(value).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

export function textWidth(value, size, bold = false) {
  const table = bold ? HELVETICA_BOLD : HELVETICA
  let units = 0
  for (const char of pdfText(value)) units += table[char.charCodeAt(0) - 32] ?? 556
  return (units * size) / 1000
}

// Shortens text with "..." so it fits in maxWidth.
export function fitText(value, size, maxWidth, bold = false) {
  const text = pdfText(value)
  if (textWidth(text, size, bold) <= maxWidth) return text
  let end = text.length
  while (end > 0 && textWidth(`${text.slice(0, end)}...`, size, bold) > maxWidth) end -= 1
  return `${text.slice(0, end).trimEnd()}...`
}

// A single word wider than the column (a long code with no spaces) is broken
// across lines instead of running into the next column.
function breakLongWord(word, size, maxWidth, bold) {
  const pieces = []
  let piece = ''
  for (const char of word) {
    if (piece && textWidth(piece + char, size, bold) > maxWidth) {
      pieces.push(piece)
      piece = char
    } else {
      piece += char
    }
  }
  if (piece) pieces.push(piece)
  return pieces
}

export function wrapText(value, size, maxWidth, bold = false) {
  const lines = []
  let line = ''
  for (const word of pdfText(value).split(/\s+/).filter(Boolean)) {
    const pieces = textWidth(word, size, bold) > maxWidth ? breakLongWord(word, size, maxWidth, bold) : [word]
    for (const piece of pieces) {
      const next = line ? `${line} ${piece}` : piece
      if (line && textWidth(next, size, bold) > maxWidth) {
        lines.push(line)
        line = piece
      } else {
        line = next
      }
    }
  }
  if (line) lines.push(line)
  return lines
}

export function pdfMoney(value) {
  return `PHP ${(Number(value) || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

const num = (value) => Number(value.toFixed(2)).toString()

// One page's drawing commands. y is measured from the TOP of the page.
// A colour is a gray level (0 black .. 1 white) or an [r, g, b] triple (0..1).
const fillColor = (c) => (Array.isArray(c) ? `${c.join(' ')} rg` : `${c} g`)
const strokeColor = (c) => (Array.isArray(c) ? `${c.join(' ')} RG` : `${c} G`)

export class PageCanvas {
  constructor(pageHeight = PAGE_HEIGHT) {
    this.ops = []
    this.pageHeight = pageHeight
  }

  text(x, y, value, { size = 9, bold = false, align = 'left', gray = 0, color = null } = {}) {
    const width = textWidth(value, size, bold)
    const left = align === 'right' ? x - width : (align === 'center' ? x - width / 2 : x)
    this.ops.push(`BT ${fillColor(color ?? gray)} /${bold ? 'F2' : 'F1'} ${size} Tf ${num(left)} ${num(this.pageHeight - y)} Td (${pdfEscape(value)}) Tj ET`)
  }

  line(x1, y, x2, width = 0.5, gray = 0) {
    this.ops.push(`${strokeColor(gray)} ${width} w ${num(x1)} ${num(this.pageHeight - y)} m ${num(x2)} ${num(this.pageHeight - y)} l S`)
  }

  rect(x, y, width, height, { fill = null, stroke = null } = {}) {
    const box = `${num(x)} ${num(this.pageHeight - y - height)} ${num(width)} ${num(height)} re`
    if (fill !== null) this.ops.push(`${fillColor(fill)} ${box} f`)
    if (stroke !== null) this.ops.push(`${strokeColor(stroke)} 0.6 w ${box} S`)
  }
}

// Lays the report out as pages of drawing commands, one string per page.
export function layoutSummaryReport({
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
  const printed = generatedAt.toLocaleString('en-PH')

  // Column positions: right edges for the numbers.
  const col = byProduct
    ? { rank: LEFT, name: LEFT + 24, quantity: RIGHT - 120, revenue: RIGHT }
    : { rank: LEFT, name: LEFT + 24, quantity: RIGHT - 170, revenue: RIGHT - 70, share: RIGHT }
  const nameWidth = col.quantity - col.name - 70

  const pages = []
  let canvas
  let y

  function columnHeader() {
    canvas.text(col.rank, y, '#', { bold: true, size: 8.5 })
    canvas.text(col.name, y, byProduct ? 'Product' : 'Category', { bold: true, size: 8.5 })
    canvas.text(col.quantity, y, 'Quantity Sold', { bold: true, size: 8.5, align: 'right' })
    canvas.text(col.revenue, y, 'Revenue', { bold: true, size: 8.5, align: 'right' })
    if (!byProduct) canvas.text(col.share, y, 'Share', { bold: true, size: 8.5, align: 'right' })
    y += 5
    canvas.line(LEFT, y, RIGHT, 1.2)
    y += 13
  }

  function newPage() {
    canvas = new PageCanvas()
    pages.push(canvas)
    y = MARGIN
    if (pages.length > 1) {
      canvas.text(LEFT, y + 8, `${title} - ${rangeLabel} (continued)`, { size: 9, bold: true })
      y += 22
      columnHeader()
    }
  }

  // Starts a new page when the next block does not fit; true when it did.
  function ensureRoom(height) {
    if (y + height <= BODY_BOTTOM) return false
    newPage()
    return true
  }

  function groupHeading(group, continued) {
    canvas.rect(LEFT, y - 11, RIGHT - LEFT, 17, { fill: 0.94 })
    const label = continued ? `${group.category.toUpperCase()} (continued)` : group.category.toUpperCase()
    canvas.text(LEFT + 4, y + 1, fitText(label, 9.5, nameWidth, true), { size: 9.5, bold: true })
    if (!continued) canvas.text(RIGHT - 4, y + 1, `${share(group.revenue, totalRevenue)} of revenue`, { size: 8, align: 'right', gray: 0.35 })
    y += 17
  }

  // ---- first page: store, title, period, key figures
  newPage()
  if (storeName) {
    canvas.text(PAGE_WIDTH / 2, y + 12, storeName, { size: 13, bold: true, align: 'center' })
    y += 18
    for (const line of storeAddress) {
      canvas.text(PAGE_WIDTH / 2, y + 8, line, { size: 8, align: 'center', gray: 0.35 })
      y += 11
    }
    y += 4
    canvas.line(LEFT, y, RIGHT, 1.2)
    y += 8
  }
  canvas.text(LEFT, y + 14, title, { size: 16, bold: true })
  y += 24
  canvas.text(LEFT, y + 9, `Period: ${rangeLabel}`, { size: 10 })
  y += 14
  if (filters.length) {
    for (const line of wrapText(`Filters: ${filters.join('; ')}`, 9, RIGHT - LEFT)) {
      canvas.text(LEFT, y + 9, line, { size: 9 })
      y += 12
    }
  }
  canvas.text(LEFT, y + 9, `Printed: ${printed}`, { size: 9, gray: 0.35 })
  y += 20

  const cards = [
    ['SALES TOTAL', pdfMoney(salesTotal)],
    ['NUMBER OF SALES', count(salesCount)],
    ['AVERAGE PER SALE', pdfMoney(salesCount > 0 ? salesTotal / salesCount : 0)],
    [byProduct ? 'PRODUCTS SOLD' : 'CATEGORIES SOLD', count(rows.length)],
  ]
  const gap = 8
  const cardWidth = (RIGHT - LEFT - gap * (cards.length - 1)) / cards.length
  cards.forEach(([label, value], index) => {
    const x = LEFT + index * (cardWidth + gap)
    canvas.rect(x, y, cardWidth, 38, { stroke: 0.6 })
    canvas.text(x + 8, y + 14, label, { size: 7, gray: 0.35 })
    canvas.text(x + 8, y + 29, fitText(value, 12, cardWidth - 16, true), { size: 12, bold: true })
  })
  y += 38 + 16
  columnHeader()

  // ---- table
  if (!rows.length) {
    canvas.text(LEFT, y + 9, 'No sales in this period.', { size: 9, gray: 0.35 })
    y += 18
  } else if (byProduct) {
    for (const group of groupByCategory(rows)) {
      ensureRoom(22 + 2 * 15)
      groupHeading(group, false)
      group.items.forEach((row, index) => {
        // A category that runs onto the next page gets its heading again there.
        if (ensureRoom(15)) groupHeading(group, true)
        canvas.text(col.rank + 2, y, String(index + 1), { size: 8, gray: 0.45 })
        canvas.text(col.name, y, fitText(row.product, 9, nameWidth), { size: 9 })
        canvas.text(col.quantity, y, count(row.quantity), { size: 9, align: 'right' })
        canvas.text(col.revenue, y, pdfMoney(row.revenue), { size: 9, align: 'right' })
        canvas.line(LEFT, y + 4, RIGHT, 0.3, 0.8)
        y += 15
      })
      if (ensureRoom(18)) groupHeading(group, true)
      canvas.text(col.name, y, fitText(`Subtotal, ${group.category}`, 9, nameWidth, true), { size: 9, bold: true })
      canvas.text(col.quantity, y, count(group.quantity), { size: 9, bold: true, align: 'right' })
      canvas.text(col.revenue, y, pdfMoney(group.revenue), { size: 9, bold: true, align: 'right' })
      y += 22
    }
  } else {
    rows.forEach((row, index) => {
      ensureRoom(15)
      canvas.text(col.rank + 2, y, String(index + 1), { size: 8, gray: 0.45 })
      canvas.text(col.name, y, fitText(row.category, 9, nameWidth), { size: 9 })
      canvas.text(col.quantity, y, count(row.quantity), { size: 9, align: 'right' })
      canvas.text(col.revenue, y, pdfMoney(row.revenue), { size: 9, align: 'right' })
      canvas.text(col.share, y, share(row.revenue, totalRevenue), { size: 9, align: 'right' })
      canvas.line(LEFT, y + 4, RIGHT, 0.3, 0.8)
      y += 15
    })
    y += 6
  }

  // ---- grand total and notes
  ensureRoom(30)
  canvas.line(LEFT, y - 4, RIGHT, 1.2)
  canvas.text(col.name, y + 10, 'TOTAL', { size: 11, bold: true })
  canvas.text(col.quantity, y + 10, count(totalQuantity), { size: 11, bold: true, align: 'right' })
  canvas.text(col.revenue, y + 10, pdfMoney(totalRevenue), { size: 11, bold: true, align: 'right' })
  if (!byProduct) canvas.text(col.share, y + 10, share(totalRevenue, totalRevenue), { size: 11, bold: true, align: 'right' })
  y += 16
  canvas.line(LEFT, y, RIGHT, 1.2)
  y += 16
  for (const note of reportNotes(filters)) {
    for (const line of wrapText(note, 8, RIGHT - LEFT)) {
      ensureRoom(11)
      canvas.text(LEFT, y, line, { size: 8, gray: 0.35 })
      y += 11
    }
    y += 3
  }

  // ---- page numbers
  pages.forEach((page, index) => {
    page.text(PAGE_WIDTH / 2, FOOTER_Y, `Page ${index + 1} of ${pages.length}`, { size: 8, align: 'center', gray: 0.35 })
    page.text(RIGHT, FOOTER_Y, `Printed ${printed}`, { size: 7, align: 'right', gray: 0.5 })
  })
  return pages.map((page) => page.ops.join('\n'))
}

function pdfObject(id, body) {
  return `${id} 0 obj\n${body}\nendobj\n`
}

// Wraps page drawing commands into a complete PDF file.
export function assemblePdf(contents, pageWidth = PAGE_WIDTH, pageHeight = PAGE_HEIGHT) {
  // 1 catalog, 2 pages, 3 regular font, 4 bold font, then a page + content pair each.
  const objects = [pdfObject(1, '<< /Type /Catalog /Pages 2 0 R >>')]
  const kids = []
  const pageObjects = []
  contents.forEach((content, index) => {
    const pageId = 5 + index * 2
    kids.push(`${pageId} 0 R`)
    pageObjects.push(pdfObject(pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageId + 1} 0 R >>`))
    pageObjects.push(pdfObject(pageId + 1, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`))
  })
  objects.push(pdfObject(2, `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`))
  objects.push(pdfObject(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'))
  objects.push(pdfObject(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'))
  objects.push(...pageObjects)

  let pdf = '%PDF-1.4\n'
  const offsets = []
  for (const object of objects) {
    offsets.push(pdf.length)
    pdf += object
  }
  const xrefOffset = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return pdf
}

export function buildSummaryReportPdf(report) {
  return assemblePdf(layoutSummaryReport(report))
}

function tauriInvoke(win = globalThis) {
  return win.__TAURI__?.core?.invoke || win.__TAURI__?.invoke
}

// Saves a PDF. The desktop app opens its own "Save file" window; a browser
// downloads it. Returns { saved, path, method }; saved is false when the person
// closed the desktop save window without choosing a place.
export async function savePdfFile(filename, pdf, { invoke = tauriInvoke(), doc = globalThis.document } = {}) {
  if (invoke) {
    const path = await invoke('save_print_file', { defaultFilename: filename, contents: pdf, fileType: 'PDF', extension: 'pdf' })
    return path ? { saved: true, path, method: 'file' } : { saved: false, path: '', method: 'file' }
  }
  const blob = new Blob([pdf], { type: 'application/pdf' })
  const url = URL.createObjectURL(blob)
  const link = doc.createElement('a')
  link.href = url
  link.download = filename
  doc.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return { saved: true, path: filename, method: 'download' }
}
