// The A4 PDF rendering of a report model (see reportEngine.js for the model).
import { PageCanvas, assemblePdf, fitText, textWidth, wrapText } from './summaryReportPdf.js'
import { normalizeRow } from './reportEngine.js'

const A4_LONG = 841.89
const A4_SHORT = 595.28
const MARGIN = 36
const MAX_CELL_LINES = 6
const TONE_COLORS = { muted: 0.45, bad: [0.72, 0.11, 0.11], good: [0.08, 0.5, 0.24], bold: 0 }

// The biggest font size (down to a floor) at which text fits a width. Numbers
// shrink to fit their column instead of being cut off with "...".
function sizeToFit(text, width, sizes, bold = false) {
  return sizes.find((size) => textWidth(text, size, bold) <= width) ?? sizes[sizes.length - 1]
}

export function layoutReport(model) {
  const {
    title = 'Report', subtitle = '', rangeLabel = '', filters = [], storeName = '', storeAddress = [],
    generatedAt = new Date(), orientation = 'portrait', cards = [], columns = [], sections = [],
    total = null, signatures = [], notes = [], emptyMessage = 'Nothing to show for this period.',
  } = model
  const landscape = orientation === 'landscape'
  const pageWidth = landscape ? A4_LONG : A4_SHORT
  const pageHeight = landscape ? A4_SHORT : A4_LONG
  const LEFT = MARGIN
  const RIGHT = pageWidth - MARGIN
  const BODY_BOTTOM = pageHeight - 46
  const FOOTER_Y = pageHeight - 22
  const SIZE = 8.5
  const LINE = 10
  const printed = generatedAt.toLocaleString('en-PH')

  const weightTotal = columns.reduce((sum, column) => sum + (Number(column.weight) || 1), 0)
  let cursor = LEFT
  const cols = columns.map((column) => {
    const width = ((Number(column.weight) || 1) / weightTotal) * (RIGHT - LEFT)
    const placed = { ...column, left: cursor, right: cursor + width, width }
    cursor += width
    return placed
  })

  const pages = []
  let canvas
  let y

  function cellX(col) {
    if (col.align === 'right') return col.right - 4
    if (col.align === 'center') return (col.left + col.right) / 2
    return col.left + 4
  }

  function columnHeader() {
    for (const col of cols) canvas.text(cellX(col), y, fitText(col.label, 8, col.width - 6, true), { size: 8, bold: true, align: col.align || 'left' })
    y += 5
    canvas.line(LEFT, y, RIGHT, 1.2)
    y += 12
  }

  function newPage() {
    canvas = new PageCanvas(pageHeight)
    pages.push(canvas)
    y = MARGIN
    if (pages.length > 1) {
      canvas.text(LEFT, y + 8, `${title}${rangeLabel ? ` - ${rangeLabel}` : ''} (continued)`, { size: 9, bold: true })
      y += 22
      columnHeader()
    }
  }

  function ensureRoom(height) {
    if (y + height <= BODY_BOTTOM) return false
    newPage()
    return true
  }

  function sectionHeading(section, continued) {
    canvas.rect(LEFT, y - 11, RIGHT - LEFT, 17, { fill: 0.94 })
    const label = continued ? `${section.heading} (continued)` : section.heading
    canvas.text(LEFT + 4, y + 1, fitText(label, 9.5, (RIGHT - LEFT) * 0.6, true), { size: 9.5, bold: true })
    if (!continued && section.headingNote) canvas.text(RIGHT - 4, y + 1, fitText(section.headingNote, 8, (RIGHT - LEFT) * 0.38), { size: 8, align: 'right', gray: 0.35 })
    y += 17
  }

  function rowLines(cells) {
    return cols.map((col, index) => {
      const text = String(cells[index] ?? '')
      if (!col.wrap) return [text]
      const lines = wrapText(text, SIZE, col.width - 8)
      if (lines.length <= MAX_CELL_LINES) return lines.length ? lines : ['']
      const kept = lines.slice(0, MAX_CELL_LINES)
      kept[MAX_CELL_LINES - 1] = fitText(`${kept[MAX_CELL_LINES - 1]} ...`, SIZE, col.width - 8)
      return kept
    })
  }

  function drawRow(cells, tone, { bold = false, rule = true } = {}) {
    const lines = rowLines(cells)
    const height = Math.max(...lines.map((l) => l.length), 1) * LINE + 5
    return { lines, height, draw() {
      const color = TONE_COLORS[tone] ?? 0
      cols.forEach((col, index) => {
        lines[index].forEach((text, lineIndex) => {
          const isBold = bold || tone === 'bold'
          const fits = col.wrap ? SIZE : sizeToFit(text, col.width - 8, [SIZE, 8, 7.5, 7], isBold)
          const shown = col.wrap ? text : fitText(text, fits, col.width - 8, isBold)
          canvas.text(cellX(col), y + lineIndex * LINE, shown, { size: fits, bold: isBold, align: col.align || 'left', color })
        })
      })
      if (rule) canvas.line(LEFT, y + height - LINE - 1, RIGHT, 0.3, 0.8)
      y += height
    } }
  }

  // A subtotal / total line: its label runs across the leading empty columns.
  function drawLabelLine(line, { size, ruleAbove, ruleBelow }) {
    const cells = line.cells || []
    const first = cells.findIndex((text, index) => index > 0 && String(text ?? '') !== '')
    const labelRightLimit = first > 0 ? cols[first].left - 6 : RIGHT
    if (ruleAbove) canvas.line(LEFT, y - 4, RIGHT, ruleAbove)
    canvas.text(LEFT + 4, y + 8, fitText(line.label ?? cells[0] ?? '', size, labelRightLimit - LEFT - 4, true), { size, bold: true })
    cols.forEach((col, index) => {
      if (first > 0 && index < first) return
      if (index === 0 && first <= 0) return
      const text = String(cells[index] ?? '')
      if (!text) return
      const fits = sizeToFit(text, col.width - 8, [size, size - 1, size - 2, 7.5, 7], true)
      canvas.text(cellX(col), y + 8, fitText(text, fits, col.width - 8, true), { size: fits, bold: true, align: col.align || 'left' })
    })
    y += size + 9
    if (ruleBelow) canvas.line(LEFT, y - 3, RIGHT, ruleBelow)
  }

  // ---- first page: store, title, period, key figures
  newPage()
  if (storeName) {
    canvas.text(pageWidth / 2, y + 12, storeName, { size: 13, bold: true, align: 'center' })
    y += 18
    for (const line of storeAddress) {
      canvas.text(pageWidth / 2, y + 8, line, { size: 8, align: 'center', gray: 0.35 })
      y += 11
    }
    y += 4
    canvas.line(LEFT, y, RIGHT, 1.2)
    y += 8
  }
  canvas.text(LEFT, y + 14, title, { size: 16, bold: true })
  y += 24
  if (subtitle) {
    for (const line of wrapText(subtitle, 9, RIGHT - LEFT)) {
      canvas.text(LEFT, y + 9, line, { size: 9, gray: 0.35 })
      y += 12
    }
  }
  if (rangeLabel) {
    canvas.text(LEFT, y + 9, `Period: ${rangeLabel}`, { size: 10 })
    y += 14
  }
  for (const line of filters.length ? wrapText(`Filters: ${filters.join('; ')}`, 9, RIGHT - LEFT) : []) {
    canvas.text(LEFT, y + 9, line, { size: 9 })
    y += 12
  }
  canvas.text(LEFT, y + 9, `Printed: ${printed}`, { size: 9, gray: 0.35 })
  y += 20

  if (cards.length) {
    const gap = 8
    const cardWidth = (RIGHT - LEFT - gap * (cards.length - 1)) / cards.length
    cards.forEach(([label, value], index) => {
      const x = LEFT + index * (cardWidth + gap)
      canvas.rect(x, y, cardWidth, 38, { stroke: 0.6 })
      canvas.text(x + 8, y + 14, fitText(String(label).toUpperCase(), 7, cardWidth - 16), { size: 7, gray: 0.35 })
      // Shrinks a long figure to fit the box before it would ever be cut off.
      const size = [12, 11, 10, 9, 8, 7].find((s) => textWidth(value, s, true) <= cardWidth - 16) ?? 7
      canvas.text(x + 8, y + 29, fitText(value, size, cardWidth - 16, true), { size, bold: true })
    })
    y += 38 + 16
  }
  columnHeader()

  // ---- table
  const hasRows = sections.some((section) => (section.rows || []).length)
  if (!hasRows) {
    canvas.text((LEFT + RIGHT) / 2, y + 12, emptyMessage, { size: 10, align: 'center', gray: 0.45 })
    y += 30
  }
  for (const section of sections) {
    const rows = (section.rows || []).map(normalizeRow)
    if (!rows.length) continue
    if (section.heading) {
      ensureRoom(22 + 2 * (LINE + 5))
      sectionHeading(section, false)
    }
    for (const row of rows) {
      const drawn = drawRow(row.cells, row.tone)
      if (ensureRoom(drawn.height) && section.heading) sectionHeading(section, true)
      drawn.draw()
    }
    if (section.subtotal) {
      if (ensureRoom(20) && section.heading) sectionHeading(section, true)
      drawLabelLine(section.subtotal, { size: 8.5, ruleAbove: 0.6 })
      y += 6
    }
  }

  // ---- grand total
  if (total) {
    ensureRoom(34)
    y += 4
    drawLabelLine(total, { size: 11, ruleAbove: 1.2, ruleBelow: 1.2 })
    y += 4
  }

  // ---- sign-off lines
  if (signatures.length) {
    ensureRoom(70)
    y += 36
    const gap = 24
    const width = (RIGHT - LEFT - gap * (signatures.length - 1)) / signatures.length
    signatures.forEach((label, index) => {
      const x = LEFT + index * (width + gap)
      canvas.line(x, y, x + width, 0.8)
      canvas.text(x, y + 11, label, { size: 8, gray: 0.35 })
    })
    y += 26
  }

  // ---- notes
  for (const note of notes) {
    for (const line of wrapText(note, 8, RIGHT - LEFT)) {
      ensureRoom(11)
      canvas.text(LEFT, y, line, { size: 8, gray: 0.35 })
      y += 11
    }
    y += 3
  }

  pages.forEach((page, index) => {
    page.text(pageWidth / 2, FOOTER_Y, `Page ${index + 1} of ${pages.length}`, { size: 8, align: 'center', gray: 0.35 })
    page.text(RIGHT, FOOTER_Y, `Printed ${printed}`, { size: 7, align: 'right', gray: 0.5 })
  })
  return { contents: pages.map((page) => page.ops.join('\n')), pageWidth, pageHeight }
}

export function buildReportPdf(model) {
  const { contents, pageWidth, pageHeight } = layoutReport(model)
  return assemblePdf(contents, pageWidth, pageHeight)
}

export { textWidth }
