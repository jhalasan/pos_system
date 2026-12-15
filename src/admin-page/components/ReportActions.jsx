import { useEffect, useRef, useState } from 'react'
import { IconDownload, IconPrint } from './Icons'
import { buildReportHtml } from '../utils/reportEngine'
import { buildReportPdf } from '../utils/reportEnginePdf'
import { printHtmlDocument } from '../utils/summaryReport'
import { savePdfFile } from '../utils/summaryReportPdf'
import { STORE_ADDRESS_LINES, STORE_NAME } from '../../cashier-pos/services/receiptPrinter'

// The Save PDF and Print buttons for a report (see utils/reportEngine.js).
// buildReport() returns the report model for what the screen shows right now;
// both buttons build from it at the moment they are pressed, so they can never
// disagree with each other or with the screen.
export default function ReportActions({ buildReport, filename, disabled = false, small = false }) {
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const timer = useRef(0)

  useEffect(() => () => window.clearTimeout(timer.current), [])

  function say(message, ms = 3200) {
    setNotice(message)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setNotice(''), ms)
  }

  async function run(kind) {
    setBusy(kind)
    // Let the button show "Preparing..." before a big report is built.
    await new Promise((resolve) => window.setTimeout(resolve, 30))
    try {
      const model = { storeName: STORE_NAME, storeAddress: STORE_ADDRESS_LINES, generatedAt: new Date(), ...buildReport() }
      if (kind === 'print') {
        printHtmlDocument(buildReportHtml(model))
      } else {
        const result = await savePdfFile(typeof filename === 'function' ? filename() : filename, buildReportPdf(model))
        // Closing the desktop Save window without choosing a place is not an error.
        if (result.saved) say(result.method === 'file' ? `PDF saved to ${result.path}.` : `PDF downloaded: ${result.path}.`)
      }
    } catch (error) {
      say((typeof error === 'string' ? error : error?.message) || 'Unable to prepare the report.')
    } finally {
      setBusy('')
    }
  }

  const size = small ? ' btn-sm' : ''
  return (
    <>
      <button type="button" className={`btn btn-outline${size}`} onClick={() => run('pdf')} disabled={disabled || Boolean(busy)}>
        <IconDownload size={16} /> {busy === 'pdf' ? 'Preparing…' : 'Save PDF'}
      </button>
      <button type="button" className={`btn btn-primary${size}`} onClick={() => run('print')} disabled={disabled || Boolean(busy)}>
        <IconPrint size={16} /> {busy === 'print' ? 'Preparing…' : 'Print'}
      </button>
      {notice && <div className="toast"><IconDownload size={15} /> {notice}</div>}
    </>
  )
}
