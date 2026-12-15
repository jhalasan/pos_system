import { formatQty, roundMoney } from '../../utils/quantity'

const RECEIPT_WIDTH = 32
const DEFAULT_COPY_COUNT = 1
const RECEIPT_SETTINGS_KEY = 'nexa_receipt_print_settings'
export const STORE_NAME = 'ARJOV CONSUMER GOODS TRADING'
export const STORE_ADDRESS_LINES = [
  'Aparente Street Ext.',
  'Purok Malakas Brgy. San Isidro',
  'General Santos City',
]
const REFUND_RETURN_POLICY_LINES = [
  'Refunds/returns accepted within',
  '24 hours from purchase only.',
  'Keep receipt for verification.',
]

function tauriInvoke() {
  return window.__TAURI__?.core?.invoke || window.__TAURI__?.invoke
}

// When no printer is explicitly configured, resolve the real Windows default
// printer name so PDF-virtual-printer detection (isVirtualPdfPrinter) can see
// it too. Passing an empty name straight to print_receipt/printer_status also
// resolves the default on the backend, but without the name in hand here we
// can't tell whether that default happens to be a PDF printer.
async function resolveDefaultPrinterName(invoke) {
  try {
    const printers = await invoke('list_printers')
    const defaultPrinter = Array.isArray(printers) ? printers.find((printer) => printer.isDefault) : null
    return defaultPrinter?.name || ''
  } catch {
    return ''
  }
}

function envNumber(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

function clampNumber(value, fallback, min, max) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.floor(parsed)))
}

function savedReceiptPrinterName() {
  try {
    const settings = JSON.parse(localStorage.getItem(RECEIPT_SETTINGS_KEY) || '{}')
    return String(settings.printerName || '').trim()
  } catch {
    return ''
  }
}

function receiptPrinterName(options = {}) {
  // Empty string is intentional here: it tells the Tauri backend to resolve
  // the actual Windows default printer (GetDefaultPrinterW) instead of
  // guessing a fixed name that may not match what's installed.
  return String(options.printerName || savedReceiptPrinterName() || import.meta.env.VITE_RECEIPT_PRINTER_NAME || '').trim()
}

function savedReceiptSpacing() {
  try {
    const settings = JSON.parse(localStorage.getItem(RECEIPT_SETTINGS_KEY) || '{}')
    return {
      beforeLines: clampNumber(settings.receiptBeforeFeedLines, 0, 0, 8),
      afterLines: clampNumber(settings.receiptAfterFeedLines ?? settings.receiptFeedLines, 0, 0, 8),
    }
  } catch {
    return { beforeLines: 0, afterLines: 0 }
  }
}

// Different printer/drawer pairs need different pulse widths to physically
// fire the solenoid (confirmed across two real installs with the same pin
// but very different on-times), so this is a per-PC setting rather than a
// fixed constant.
function savedDrawerPulseMs() {
  try {
    const settings = JSON.parse(localStorage.getItem(RECEIPT_SETTINGS_KEY) || '{}')
    return clampNumber(settings.drawerPulseMs, 50, 2, 500)
  } catch {
    return 50
  }
}

function printerStatusMessage(status) {
  const messages = Array.isArray(status?.messages) ? status.messages : []
  const queueCount = Array.isArray(status?.jobs) ? status.jobs.length : 0
  const detail = messages.length ? messages.join(' ') : 'Printer is not ready.'
  return queueCount > 0 ? `${detail} Windows queue has ${queueCount} job(s).` : detail
}

const PRINTER_STATUS_TIMEOUT_MS = 8000

// A network printer with a dead print server, or one stuck mid-error, can
// leave the Win32 spooler calls behind `printer_status` (OpenPrinterW /
// GetPrinterW / EnumJobsW) hanging indefinitely -- there is no timeout on
// the Rust side. Without a client-side bound here, that hang propagates all
// the way up through printReceiptCopy's awaited call chain and its
// receiptPrintLocksRef entry is only released in a `finally` once this
// promise settles, so the cashier is stuck unable to print that receipt
// again (with no real recourse but restarting the app) for as long as the
// spooler call is wedged.
function withTimeout(promise, ms, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export async function getReceiptPrinterStatus(options = {}) {
  const printerName = receiptPrinterName(options)
  const invoke = tauriInvoke()

  if (!invoke) {
    return {
      printerName: 'browser print dialog',
      isReady: true,
      status: 0,
      messages: [],
      jobs: [],
    }
  }

  return withTimeout(
    invoke('printer_status', { printerName }),
    PRINTER_STATUS_TIMEOUT_MS,
    'Printer status check timed out. Check the printer connection and power, then try again.',
  )
}

// print_receipt covers three very different jobs through the same Rust
// command -- a full receipt, a Z-read, and a bare cash-drawer kick -- and
// all three make the identical synchronous, un-timed Win32 spooler calls
// (OpenPrinterW/StartDocPrinterW/WritePrinter/EndDocPrinter) that motivated
// the printer_status timeout above. Wrapping only the status pre-check and
// leaving this one bare meant a printer that reports "ready" but then
// hangs mid-job (a dropped network-printer connection, a wedge in the
// spooler, a stuck paper feed) still hung forever -- and this call sits
// under printReceiptCopy's receiptPrintLocksRef (blocking all further
// reprints of that receipt) and, via openCashDrawer, under checkout's
// paymentFlow.busy (blocking the Confirm button for every future sale on
// the terminal), which is strictly worse than the status-check hang this
// file already guards against.
const PRINT_JOB_TIMEOUT_MS = 20000

function invokePrintReceipt(invoke, args) {
  return withTimeout(
    invoke('print_receipt', args),
    PRINT_JOB_TIMEOUT_MS,
    'Print job timed out. Check the printer connection and power, then try again.',
  )
}

export async function cancelReceiptPrinterJob(jobId, options = {}) {
  const invoke = tauriInvoke()
  if (!invoke) return false
  return invoke('cancel_printer_job', {
    printerName: receiptPrinterName(options),
    jobId: Number(jobId),
  })
}

async function assertReceiptPrinterReady(options = {}) {
  if (options.skipStatusCheck) return null
  const status = await getReceiptPrinterStatus(options)
  if (!status?.isReady) {
    throw new Error(printerStatusMessage(status))
  }
  return status
}

function moneyValue(value) {
  return Number(value || 0).toLocaleString('en-PH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
}

function cashMovementStamp(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  const hours = date.getHours()
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(hours % 12 || 12)}:${pad(date.getMinutes())}${hours < 12 ? 'A' : 'P'}`
}

// One entry per cash-in/cash-out the cashier recorded during the shift, so the
// Z-read can show where the drawer cash went instead of a single opaque
// total. Any part of the total not covered by a recorded entry (e.g. movements
// made on a shift that was already open before itemized entries were saved) is
// shown as one "Earlier entries" line so the section always adds up.
function cashMovementDetailLines(movements, totalAmount, title, fallbackLabel) {
  // undefined means the caller has no itemized entries at all (e.g. the admin
  // Audit page rebuilding a past Z-read from its log text), as opposed to []
  // meaning "known: none recorded" -- print nothing rather than a misleading
  // "Earlier entries" block for a report whose entries simply aren't available.
  if (movements === undefined) return []
  const entries = (Array.isArray(movements) ? movements : []).filter((movement) => Number(movement?.amount) > 0)
  const total = Number(totalAmount) || 0
  if (!entries.length && !(total > 0)) return []

  const itemized = roundMoney(entries.reduce((sum, movement) => sum + Number(movement.amount), 0))
  const unitemized = roundMoney(total - itemized)
  const noteWidth = RECEIPT_WIDTH - 2
  return [
    center(title),
    ...entries.flatMap((movement) => {
      const detail = `${cashMovementStamp(movement.at)} ${cleanText(movement.note)}`.trim()
      const detailLines = []
      let current = ''
      for (const word of detail.split(' ')) {
        const next = current ? `${current} ${word}` : word
        if (next.length <= noteWidth) {
          current = next
        } else {
          if (current) detailLines.push(`  ${current}`)
          current = word.slice(0, noteWidth)
        }
      }
      if (current) detailLines.push(`  ${current}`)
      detailLines.length = Math.min(detailLines.length, 3)
      return [
        columns(cleanText(movement.category) || fallbackLabel, moneyValue(movement.amount)),
        ...detailLines,
      ]
    }),
    ...(unitemized >= 0.01 ? [columns('Earlier entries', moneyValue(unitemized))] : []),
    line(),
  ]
}

export function buildShiftCloseReceiptText({
  cashierName,
  openedAt,
  closedAt,
  openingAmount,
  cashSales,
  gcashSales,
  cashIn,
  cashOut,
  cashInMovements,
  cashOutMovements,
  expectedCash,
  actualCash,
  variance,
  countMode,
  denominations = [],
  // Printing this receipt only PREVIEWS the end-of-day numbers -- the shift
  // itself is not actually closed until "Complete End of Day" is pressed
  // separately in the app (Cashier.jsx's closeShift). A real incident showed
  // this receipt printed with a "Closed" timestamp/label made a cashier
  // believe the shift was done, so she logged out without ever pressing
  // Complete -- the shift stayed open, and the exact same sales total
  // reappeared the next day. Defaulting to false (a real "already closed"
  // reprint is not a code path that exists yet) so the paper itself never
  // claims a finality the system hasn't reached.
  finalized = false,
}) {
  const openedDate = openedAt ? new Date(openedAt) : new Date()
  const closedDate = closedAt ? new Date(closedAt) : new Date()
  const breakdown = Array.isArray(denominations) ? denominations : []
  // Total revenue for the shift, cash + GCash combined. Printed prominently
  // up top, before the cash-count block -- previously GCash Sales was a
  // single line at the very bottom, easy to miss if a cashier only read
  // Cash Sales/Expected Cash and walked away thinking that was the total.
  const grossSale = roundMoney(Number(cashSales || 0) + Number(gcashSales || 0))

  return [
    center(STORE_NAME),
    ...STORE_ADDRESS_LINES.map(center),
    center(finalized ? 'Z-READ REPORT' : 'Z-READ REPORT (PREVIEW)'),
    line(),
    columns('Cashier', cashierName || 'Cashier'),
    columns('Opened', openedDate.toLocaleString('en-PH')),
    columns(finalized ? 'Closed' : 'Report Time', closedDate.toLocaleString('en-PH')),
    ...(finalized ? [] : [
      center('*** SHIFT NOT YET CLOSED ***'),
      center('Press "Complete End of Day"'),
      center('in the app to finish closing.'),
    ]),
    line(),
    columns('Gross Sale', moneyValue(grossSale)),
    line(),
    columns('Opening Cash', moneyValue(openingAmount)),
    columns('Cash Sales', moneyValue(cashSales)),
    columns('Cash In', moneyValue(cashIn)),
    columns('Cash Out', moneyValue(cashOut)),
    columns('Expected Cash', moneyValue(expectedCash)),
    columns('Counted Cash', moneyValue(actualCash)),
    columns('Variance', moneyValue(variance)),
    line(),
    ...cashMovementDetailLines(cashInMovements, cashIn, 'CASH IN DETAILS', 'Cash in'),
    ...cashMovementDetailLines(cashOutMovements, cashOut, 'CASH OUT DETAILS', 'Cash out'),
    // GCash never touches the physical drawer, so it's deliberately kept out
    // of the cash-count block above (Expected/Counted/Variance) -- this is a
    // separate, informational-only line for transparency on how much of the
    // shift's sales came in via GCash.
    columns('GCash Sales', moneyValue(gcashSales)),
    line(),
    center(`Counting Method: ${countMode === 'denomination' ? 'By Denomination' : 'Manual Total'}`),
    ...breakdown.map((item) => columns(`${item.denomination} x ${item.count}`, moneyValue((Number(item.count) || 0) * Number(item.denomination || 0)))),
    line(),
    center('Thank you!'),
  ].filter(Boolean).join('\n')
}

function cleanText(value) {
  return String(value ?? '')
    .replace(/[^\x20-\x7E\n]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function barcodeLine(value) {
  const code = cleanText(value).replace(/[^A-Za-z0-9._-]/g, '')
  return code ? `{{BARCODE:${code}}}` : ''
}

function line(char = '-') {
  return char.repeat(RECEIPT_WIDTH)
}

function center(text = '') {
  const value = cleanText(text).slice(0, RECEIPT_WIDTH)
  const left = Math.max(0, Math.floor((RECEIPT_WIDTH - value.length) / 2))
  return `${' '.repeat(left)}${value}`
}

function columns(left, right) {
  const rightText = cleanText(right)
  const availableLeft = Math.max(0, RECEIPT_WIDTH - rightText.length - 1)
  const leftText = cleanText(left).slice(0, availableLeft)
  return `${leftText}${' '.repeat(Math.max(1, RECEIPT_WIDTH - leftText.length - rightText.length))}${rightText}`
}

function itemLines(item) {
  const name = cleanText(item.name || 'Item')
  const quantity = Number(item.quantity) || 0
  const price = Number(item.price) || 0
  const total = roundMoney(quantity * price)
  return [
    name.slice(0, RECEIPT_WIDTH),
    columns(`${formatQty(quantity)} x ${moneyValue(price)}`, moneyValue(total)),
  ]
}

function paymentRows(payment = {}) {
  if (payment.paymentMethod === 'split') {
    const cash = Number(payment.splitPayments?.cash) || 0
    const gcash = Number(payment.splitPayments?.gcash) || 0
    const gcashRef = payment.splitPayments?.gcashRef
    const paid = cash + gcash
    return [
      columns('Payment', 'Split'),
      columns('Cash', moneyValue(cash)),
      columns('GCash', moneyValue(gcash)),
      gcashRef ? columns('GCash Ref', gcashRef) : '',
      columns('Paid', moneyValue(paid)),
      columns('Change', moneyValue(Math.max(0, paid - Number(payment.totalAmount || 0)))),
    ].filter(Boolean)
  }

  if (payment.paymentMethod === 'gcash') {
    const gcashAmount = Number(payment.gcashAmount) || Number(payment.totalAmount) || 0
    return [
      columns('Payment', 'GCash'),
      columns('GCash Amount', moneyValue(gcashAmount)),
      payment.gcashRef ? columns('Ref', payment.gcashRef) : '',
    ].filter(Boolean)
  }

  const cashAmount = Number(payment.cashAmount) || Number(payment.totalAmount) || 0
  const change = Number(payment.change)

  return [
    columns('Payment', 'Cash'),
    columns('Cash', moneyValue(cashAmount)),
    columns('Change', moneyValue(Math.max(0, Number.isFinite(change) ? change : cashAmount - Number(payment.totalAmount || 0)))),
  ]
}

export function buildReceiptText({ transactionNo, cashierName, customerName, completedAt, items, payment }) {
  // Standard POS convention: total units purchased (3 cans = "3 items"), not
  // distinct cart lines. A fractional quantity (e.g. 1.75 kg of rice) doesn't
  // make sense summed into that count, so fractional lines count as 1 each.
  const itemCount = items.reduce((sum, item) => sum + (item.fractional ? 1 : (Number(item.quantity) || 0)), 0)
  const subtotal = Number(payment.subtotalAmount) || 0
  const discountPercent = Number(payment.discountPercent) || 0
  const discountAmount = Number(payment.discountAmount) || 0
  const total = Number(payment.totalAmount) || 0
  const completedDate = completedAt ? new Date(completedAt) : new Date()

  return [
    center(STORE_NAME),
    ...STORE_ADDRESS_LINES.map(center),
    center('Sale Receipt'),
    line(),
    columns('Receipt No.', transactionNo),
    columns('Date', completedDate.toLocaleString('en-PH')),
    columns('Cashier', cashierName || 'Cashier'),
    customerName ? columns('Customer', customerName) : '',
    line(),
    ...items.flatMap(itemLines),
    line(),
    columns('Items', itemCount),
    columns('Subtotal', moneyValue(subtotal)),
    discountPercent > 0 ? columns(`Discount ${discountPercent}%`, `-${moneyValue(discountAmount)}`) : '',
    columns('TOTAL', moneyValue(total)),
    line(),
    ...paymentRows(payment),
    line(),
    center('Scan for lookup'),
    barcodeLine(transactionNo),
    line(),
    ...REFUND_RETURN_POLICY_LINES.map(center),
    line(),
    center('NOT AN OFFICIAL RECEIPT'),
    center('Thank you!'),
  ].filter(Boolean).join('\n')
}

function buildPrintableHtml(receipts) {
  const escaped = receipts
    .map((receipt) => String(receipt)
      .replace(/\{\{BARCODE:([^}]+)\}\}/g, '*$1*')
      .replace(/[&<>]/g, (char) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
    }[char])))
    .join('\n')

  return `<!doctype html>
<html>
<head>
  <title>Receipt</title>
  <style>
    @page { size: 58mm auto; margin: 3mm; }
    body { margin: 0; font-family: Consolas, monospace; font-size: 11px; white-space: pre-wrap; }
  </style>
</head>
<body>${escaped}<script>
  window.onafterprint = () => window.setTimeout(() => window.close(), 500);
  window.onload = () => window.setTimeout(() => window.print(), 100);
</script></body>
</html>`
}

function receiptTexts(receiptData, options = {}) {
  const copies = Number.isFinite(Number(options.copies)) && Number(options.copies) > 0
    ? Number(options.copies)
    : envNumber(import.meta.env.VITE_RECEIPT_COPIES, DEFAULT_COPY_COUNT)
  return Array.from({ length: copies }, () => buildReceiptText(receiptData))
}

function printWithBrowser(receipts, windowName = 'receipt-print') {
  const popup = window.open('', windowName, 'width=360,height=640')
  if (!popup) throw new Error('Receipt popup was blocked.')
  popup.document.open()
  popup.document.write(buildPrintableHtml(receipts))
  popup.document.close()
}

function pdfEscape(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
}

function pdfObject(id, body) {
  return `${id} 0 obj\n${body}\nendobj\n`
}

export function buildReceiptPdf(receipts) {
  const pages = []
  const objects = [
    pdfObject(1, '<< /Type /Catalog /Pages 2 0 R >>'),
  ]
  const pageRefs = []
  const fontId = 3 + (receipts.length * 2)
  let nextObjectId = 3

  for (const receipt of receipts) {
    const lines = String(receipt)
      .replace(/\{\{BARCODE:([^}]+)\}\}/g, 'BARCODE: $1')
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
    const pageHeight = Math.max(300, (lines.length * 10) + 40)
    const content = [
      'BT',
      '/F1 8 Tf',
      '10 TL',
      `10 ${pageHeight - 20} Td`,
      ...lines.map((line) => `(${pdfEscape(line)}) Tj T*`),
      'ET',
    ].join('\n')
    const pageId = nextObjectId++
    const contentId = nextObjectId++
    pageRefs.push(`${pageId} 0 R`)
    pages.push(pdfObject(pageId, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 164 ${pageHeight}] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`))
    pages.push(pdfObject(contentId, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`))
  }

  objects.push(pdfObject(2, `<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pageRefs.length} >>`))
  objects.push(...pages)
  objects.push(pdfObject(fontId, '<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>'))

  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const object of objects) {
    offsets.push(pdf.length)
    pdf += object
  }
  const xrefOffset = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n`
  pdf += '0000000000 65535 f \n'
  for (const offset of offsets.slice(1)) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return pdf
}

function receiptPdfFilename(receiptData, copyLabels = []) {
  const transactionNo = String(receiptData.transactionNo || 'receipt').replace(/[^A-Za-z0-9_-]/g, '-')
  const label = String(copyLabels[0] || 'receipt').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return `${transactionNo}-${label || 'receipt'}.pdf`
}

function downloadPdf(filename, contents) {
  const blob = new Blob([contents], { type: 'application/pdf' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

function isVirtualPdfPrinter(printerName) {
  return /(?:microsoft\s+)?print\s+to\s+pdf|pdfcreator|adobe\s+pdf|bullzip|cute(pdf|writer)/i.test(String(printerName || ''))
}

export async function printCompletedReceipt(receiptData, options = {}) {
  let printerName = receiptPrinterName(options)
  const receipts = receiptTexts(receiptData, options)
  const openCashDrawer = Boolean(options.openCashDrawer)
  const spacing = savedReceiptSpacing()
  const beforeFeedLines = clampNumber(options.beforeFeedLines ?? spacing.beforeLines, 0, 0, 8)
  const afterFeedLines = clampNumber(options.afterFeedLines ?? spacing.afterLines, 0, 0, 8)
  const drawerPulseMs = clampNumber(options.drawerPulseMs ?? savedDrawerPulseMs(), 50, 2, 500)
  const documentName = options.documentName || `Receipt ${receiptData?.transactionNo || ''}`.trim()
  const invoke = tauriInvoke()

  if (invoke && !printerName) {
    printerName = await resolveDefaultPrinterName(invoke)
  }

  // Windows PDF printers cannot render the RAW ESC/POS bytes used by thermal
  // printers and otherwise create a zero-byte file. Generate a real PDF instead.
  if (invoke && isVirtualPdfPrinter(printerName)) {
    const result = await printReceiptPdf(receiptData, {
      copies: receipts.length,
      filename: `${String(receiptData?.transactionNo || 'receipt').replace(/[^A-Za-z0-9_-]/g, '-')}-receipt.pdf`,
      directory: options.directory,
    })
    return { printerName, copies: receipts.length, pdfPath: result.path, method: result.method }
  }

  if (invoke) {
    await assertReceiptPrinterReady({ ...options, printerName })
    // `copies` below already tells the Rust side (print_receipt_impl) to
    // send this job that many times, once per physical copy -- passing
    // `contents` pre-joined into `copies` concatenated receipts as well
    // used to multiply the two together (e.g. 3 copies requested printed
    // 3 x 3 = 9). A single receipt's text is the correct unit of work here;
    // the repeat count belongs only to `copies`.
    const contents = buildReceiptText(receiptData)
    try {
      return await invokePrintReceipt(invoke, {
        printerName,
        contents,
        copies: receipts.length,
        openCashDrawer,
        documentName,
        beforeFeedLines,
        afterFeedLines,
        drawerPulseMs,
      })
    } catch (error) {
      const message = typeof error === 'string' ? error : error?.message || ''
      if (printerName && /deleted|1905|open printer/i.test(message)) {
        return invokePrintReceipt(invoke, {
          printerName: '',
          contents,
          copies: receipts.length,
          openCashDrawer,
          documentName,
          beforeFeedLines,
          afterFeedLines,
          drawerPulseMs,
        })
      }
      throw error
    }
  }

  printWithBrowser(receipts)
  return { printerName: 'browser print dialog', copies: receipts.length }
}

export async function printShiftCloseReceipt(shiftCloseData, options = {}) {
  const printerName = receiptPrinterName(options)
  const contents = buildShiftCloseReceiptText(shiftCloseData)
  const spacing = savedReceiptSpacing()
  const beforeFeedLines = clampNumber(options.beforeFeedLines ?? spacing.beforeLines, 0, 0, 8)
  const afterFeedLines = clampNumber(options.afterFeedLines ?? spacing.afterLines, 0, 0, 8)
  const invoke = tauriInvoke()

  if (invoke) {
    await assertReceiptPrinterReady({ ...options, printerName })
    try {
      return await invokePrintReceipt(invoke, {
        printerName,
        contents,
        copies: 1,
        openCashDrawer: false,
        documentName: options.documentName || 'Shift Close Receipt',
        beforeFeedLines,
        afterFeedLines,
      })
    } catch (error) {
      const message = typeof error === 'string' ? error : error?.message || ''
      if (printerName && /deleted|1905|open printer/i.test(message)) {
        return invokePrintReceipt(invoke, {
          printerName: '',
          contents,
          copies: 1,
          openCashDrawer: false,
          documentName: options.documentName || 'Shift Close Receipt',
          beforeFeedLines,
          afterFeedLines,
        })
      }
      throw error
    }
  }

  printWithBrowser([contents], 'shift-close-print')
  return { printerName: 'browser print dialog', copies: 1 }
}

export async function openCashDrawer(options = {}) {
  let printerName = receiptPrinterName(options)
  const invoke = tauriInvoke()

  if (!invoke) {
    throw new Error('Cash drawer opening is only available in the desktop app.')
  }

  if (!printerName) {
    printerName = await resolveDefaultPrinterName(invoke)
  }

  if (isVirtualPdfPrinter(printerName)) {
    throw new Error(`Cash drawer command was not sent. "${printerName}" is a PDF printer. Select the physical receipt printer in Receipt Settings.`)
  }

  await assertReceiptPrinterReady({ ...options, printerName })

  const drawerPulseMs = clampNumber(options.drawerPulseMs ?? savedDrawerPulseMs(), 50, 2, 500)

  try {
    return await invokePrintReceipt(invoke, {
      printerName,
      contents: '',
      copies: 1,
      openCashDrawer: true,
      documentName: 'Cash drawer kick',
      beforeFeedLines: 0,
      afterFeedLines: 0,
      drawerPulseMs,
    })
  } catch (error) {
    const message = typeof error === 'string' ? error : error?.message || ''
    if (printerName && /deleted|1905|open printer/i.test(message)) {
      return invokePrintReceipt(invoke, {
        printerName: '',
        contents: '',
        copies: 1,
        openCashDrawer: true,
        documentName: 'Cash drawer kick',
        beforeFeedLines: 0,
        afterFeedLines: 0,
        drawerPulseMs,
      })
    }
    throw error
  }
}

export async function printReceiptPdf(receiptData, options = {}) {
  const receipts = receiptTexts(receiptData, options)
  const pdf = buildReceiptPdf(receipts)
  const filename = options.filename || receiptPdfFilename(receiptData, options.copyLabels)
  const directory = String(options.directory || '').trim()
  const invoke = tauriInvoke()

  if (invoke && directory) {
    const path = await invoke('write_export_file', {
      directory,
      filename,
      contents: pdf,
    })
    return { path, method: 'file', copies: receipts.length }
  }

  downloadPdf(filename, pdf)
  return { path: filename, method: 'download', copies: receipts.length }
}
