import { useCallback, useEffect, useMemo, useState } from 'react'
import PageHeader from '../components/PageHeader'
import PageLoader from '../components/PageLoader'
import Modal from '../components/Modal'
import { IconDownload, IconList, IconSearch } from '../components/Icons'
import { api } from '../services/api'
import { useApi } from '../hooks/useApi'
import { exportCsv } from '../utils/exportCsv'
import { localDateKey } from '../utils/localDate'
import { exportLocationKeys, getExportLocation } from '../utils/exportSettings'
import ReportActions from '../components/ReportActions'
import { activityLogReport } from '../utils/reportBuilders'
import { reportFilenameFor } from '../utils/reportEngine'

const actionBadge = {
  Login: 'badge-info',
  Logout: 'badge-neutral',
  Sale: 'badge-success',
  Product: 'badge-neutral',
  Inventory: 'badge-warning',
  Cashier: 'badge-info',
  Sync: 'badge-info',
  'Transaction Void': 'badge-danger',
  'Item Removed': 'badge-warning',
  'Transaction Refund': 'badge-warning',
  'Transaction Exchange': 'badge-warning',
  Refund: 'badge-warning',
  Exchange: 'badge-warning',
  'Receipt Lookup': 'badge-info',
  'Receipt Reprint': 'badge-info',
  Discount: 'badge-success',
  Discounts: 'badge-success',
  'Stock Update': 'badge-warning',
  'Password Reset': 'badge-info',
  'Cloud Sync': 'badge-info',
  'Cash In': 'badge-success',
  'Cash Out': 'badge-danger',
  'Shift Open': 'badge-info',
  'Shift Close': 'badge-warning',
  'Cash Audit': 'badge-info',
  'Cash Register Opened': 'badge-warning',
  'Session Locked': 'badge-neutral',
  'Session Unlocked': 'badge-info',
  'Cashier Work Session Ended': 'badge-info',
  'Security Alert': 'badge-danger',
}

const baseActionTypes = [
  'Discounts',
  'Transaction Void',
  'Item Removed',
  'Transaction Refund',
  'Transaction Exchange',
  'Receipt Lookup',
  'Receipt Reprint',
  'Sale',
  'Product',
  'Stock Update',
  'Cashier',
  'Settings',
  'Cash In',
  'Cash Out',
  'Shift Open',
  'Shift Close',
  'Cash Audit',
  'Cash Register Opened',
  'Session Locked',
  'Session Unlocked',
  'Cashier Work Session Ended',
  'Security Alert',
  'Login',
  'Logout',
]

const PAGE_SIZE = 10

function getDateRange(range) {
  const now = new Date()
  const end = new Date(now)
  end.setHours(23, 59, 59, 999)

  if (range === 'Today') {
    const start = new Date(now)
    start.setHours(0, 0, 0, 0)
    return { start, end }
  }

  if (range === 'Last 7 Days') {
    const start = new Date(now)
    start.setDate(start.getDate() - 6)
    start.setHours(0, 0, 0, 0)
    return { start, end }
  }

  if (range === 'Last 30 Days') {
    const start = new Date(now)
    start.setDate(start.getDate() - 29)
    start.setHours(0, 0, 0, 0)
    return { start, end }
  }

  return { start: null, end: null }
}

function getCustomDateRange(from, to) {
  const start = from ? new Date(`${from}T00:00:00`) : null
  const end = to ? new Date(`${to}T23:59:59.999`) : null
  return { start, end }
}

function logMatchesFilters(log, filters) {
  const label = actionLabel(log.action)
  const mu = filters.userType === 'All' || log.userType === filters.userType
  const ma = filters.action === 'All' || label === filters.action
  const query = String(filters.query || '').trim().toLowerCase()
  const mq = !query || [
    log.user,
    log.userType,
    label,
    log.detail,
    log.time,
  ].some((value) => String(value || '').toLowerCase().includes(query))
  const dt = new Date(log.time)
  const md = (!filters.range.start || dt >= filters.range.start) &&
    (!filters.range.end || dt <= filters.range.end)
  return mu && ma && mq && md
}

function actionLabel(action) {
  if (action === 'Discount') return 'Discounts'
  if (action === 'Refund') return 'Transaction Refund'
  if (action === 'Exchange') return 'Transaction Exchange'
  return action
}

export default function ActivityLogs() {
  const [userType, setUserType] = useState('All')
  const [query, setQuery] = useState('')
  const [action, setAction] = useState('All')
  // Defaults to a bounded window, not the full history -- this page used to
  // fetch and merge the ENTIRE activity_logs table on every open (a live
  // "logs are slow" report that only gets worse as the table grows).
  // "All Time" remains available as an explicit, occasional choice.
  const [dateRange, setDateRange] = useState('Last 30 Days')
  const [customFrom, setCustomFrom] = useState('')
  const [customTo, setCustomTo] = useState('')
  const [exportOpen, setExportOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportStatus, setExportStatus] = useState('')
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  const [exportFilters, setExportFilters] = useState({
    userType: 'All',
    action: 'All',
    dateRange: 'Today',
    from: '',
    to: '',
  })
  const [exportPreview, setExportPreview] = useState([])
  const [exportPreviewLoading, setExportPreviewLoading] = useState(false)

  const selectedRange = useMemo(() => (
    dateRange === 'Custom' ? getCustomDateRange(customFrom, customTo) : getDateRange(dateRange)
  ), [customFrom, customTo, dateRange])

  const loadActivityLogs = useCallback(
    () => api.activityLogs({ fromDate: selectedRange.start, toDate: selectedRange.end }),
    [selectedRange],
  )
  const { data: activityLogs, loading, error } = useApi(loadActivityLogs, [])

  const actionTypes = [...new Set([...baseActionTypes, ...activityLogs.map((l) => actionLabel(l.action)).filter(Boolean)])]

  const filtered = useMemo(() => {
    return activityLogs.filter((log) => logMatchesFilters(log, {
      userType,
      action,
      query,
      range: selectedRange,
    }))
  }, [activityLogs, userType, action, query, selectedRange])

  const visibleLogs = filtered.slice(0, visibleCount)
  const todayRange = getDateRange('Today')
  const todayCount = activityLogs.filter((log) => logMatchesFilters(log, {
    userType: 'All', action: 'All', query: '', range: todayRange,
  })).length

  // Fetched independently from the (now bounded) main list -- an "All Time"
  // export must still see the full history regardless of whatever window
  // the page itself currently has loaded.
  useEffect(() => {
    if (!exportOpen) return undefined
    let active = true
    const range = exportFilters.dateRange === 'Custom'
      ? getCustomDateRange(exportFilters.from, exportFilters.to)
      : getDateRange(exportFilters.dateRange)
    // This is React's own documented "fetch on dependency change" pattern
    // (react.dev/learn/you-might-not-need-an-effect#fetching-data) -- kick
    // off the loading flag synchronously, then resolve it in the fetch's
    // .then/.catch/.finally below. There's no derivable-during-render value
    // to replace this with (it's a genuine async side effect keyed off
    // exportOpen/exportFilters), so the lint rule's general "don't setState
    // synchronously in an effect" guidance doesn't have a better
    // alternative to offer here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setExportPreviewLoading(true)
    api.activityLogs({ fromDate: range.start, toDate: range.end })
      .then((logs) => {
        if (!active) return
        setExportPreview(logs.filter((log) => logMatchesFilters(log, { ...exportFilters, range })))
      })
      .catch(() => { if (active) setExportPreview([]) })
      .finally(() => { if (active) setExportPreviewLoading(false) })
    return () => { active = false }
  }, [exportOpen, exportFilters])

  async function exportLogs() {
    setExporting(true)
    setExportStatus('Exporting...')
    try {
      const result = await exportCsv(`activity-logs-${localDateKey()}.csv`, [
      ['Timestamp', 'User', 'User Type', 'Action', 'Details'],
      ...exportPreview.map((log) => [
        new Date(log.time).toLocaleString(),
        log.user,
        log.userType,
        actionLabel(log.action),
        log.detail,
      ]),
      ], { directory: getExportLocation(exportLocationKeys.activityLogs) })
      setExportStatus(`Exported in - "${result.path}"`)
      setExportOpen(false)
    } catch (err) {
      setExportStatus(err.message || 'Unable to export logs.')
    } finally {
      setExporting(false)
    }
  }

  if (loading) {
    return <PageLoader title="Activity Logs" message="Loading activity logs…" />
  }

  if (error) {
    return (
      <>
        <PageHeader title="Activity Logs" subtitle="Real-time audit trail of all system activities." />
        <div className="card"><div className="empty"><h4>Unable to load logs</h4><p>{error}</p></div></div>
      </>
    )
  }

  return (
    <>
      <PageHeader
        title="Activity Logs"
        subtitle="Real-time audit trail of all system activities."
      >
        <button className="btn btn-outline" onClick={() => setExportOpen(true)}>
          <IconDownload size={16} /> Export Logs
        </button>
        <ReportActions
          disabled={filtered.length === 0}
          filename={() => reportFilenameFor('Activity-Log', { fromDate: selectedRange.start ? localDateKey(selectedRange.start) : '', toDate: selectedRange.end ? localDateKey(selectedRange.end) : '' })}
          buildReport={() => activityLogReport({
            logs: filtered.map((log) => ({ time: log.time, user: log.user, userType: log.userType, action: actionLabel(log.action), detail: log.detail })),
            rangeLabel: dateRange === 'Custom' ? `${customFrom || 'start'} to ${customTo || 'today'}` : dateRange,
            filters: [
              userType !== 'All' && `User type: ${userType}`,
              action !== 'All' && `Action: ${action}`,
              query.trim() && `Search: ${query.trim()}`,
            ].filter(Boolean),
          })}
        />
      </PageHeader>
      {exportStatus && <div className="export-status">{exportStatus}</div>}

      <div className="card activity-card">
        <div className="toolbar activity-toolbar">
          <div className="input-search">
            <IconSearch size={16} />
            <input
              className="input"
              placeholder="Search user, action, details..."
              value={query}
              onChange={(e) => { setQuery(e.target.value); setVisibleCount(PAGE_SIZE) }}
            />
          </div>
          <div className="field">
            <select className="select" value={userType} onChange={(e) => { setUserType(e.target.value); setVisibleCount(PAGE_SIZE) }}>
              <option value="All">All User Types</option>
              <option value="Admin">Admin</option>
              <option value="Cashier">Cashier</option>
            </select>
          </div>
          <div className="field">
            <select className="select" value={action} onChange={(e) => { setAction(e.target.value); setVisibleCount(PAGE_SIZE) }}>
              <option value="All">All Action Types</option>
              {actionTypes.map((a) => <option key={a}>{a}</option>)}
            </select>
          </div>
          <div className="field">
            <select className="select" value={dateRange} onChange={(e) => { setDateRange(e.target.value); setVisibleCount(PAGE_SIZE) }}>
              <option value="Today">Today</option>
              <option value="Last 7 Days">Last 7 Days</option>
              <option value="Last 30 Days">Last 30 Days</option>
              <option value="All Time">All Time</option>
              <option value="Custom">Custom</option>
            </select>
          </div>
          {dateRange === 'Custom' && (
            <>
              <div className="field">
                <input className="input" type="date" value={customFrom} onChange={(e) => { setCustomFrom(e.target.value); setVisibleCount(PAGE_SIZE) }} />
              </div>
              <div className="field">
                <input className="input" type="date" value={customTo} onChange={(e) => { setCustomTo(e.target.value); setVisibleCount(PAGE_SIZE) }} />
              </div>
            </>
          )}
          <span className="count">{filtered.length} shown · {todayCount} today · {activityLogs.length} total</span>
        </div>

        {filtered.length === 0 ? (
          <div className="empty">
            <div className="em-icon"><IconList size={24} /></div>
            <h4>No logs found</h4>
            <p>No activity matches the selected filters.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Timestamp</th>
                  <th>User</th>
                  <th>User Type</th>
                  <th>Action</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {visibleLogs.map((l) => (
                  <tr key={l.id}>
                    <td className="mono">{new Date(l.time).toLocaleString()}</td>
                    <td className="prod-name">{l.user}</td>
                    <td>
                      <span className={'badge ' + (l.userType === 'Admin' ? 'badge-info' : 'badge-neutral')}>
                        {l.userType}
                      </span>
                    </td>
                    <td>
                      <span className={'badge ' + (actionBadge[l.action] || 'badge-neutral')}>
                        {actionLabel(l.action)}
                      </span>
                    </td>
                    <td className="muted">{l.detail}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {filtered.length > visibleLogs.length && (
              <div className="table-more-row">
                <button className="btn btn-outline" onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}>
                  Show More ({filtered.length - visibleLogs.length} remaining)
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {exportOpen && (
        <Modal
          title="Export Activity Logs"
          onClose={() => setExportOpen(false)}
          footer={(
            <>
              <button className="btn btn-outline" onClick={() => setExportOpen(false)}>Cancel</button>
              <button className="btn btn-primary" onClick={exportLogs} disabled={exporting || exportPreviewLoading}>
                <IconDownload size={16} /> {exporting ? 'Exporting...' : exportPreviewLoading ? 'Loading...' : `Export ${exportPreview.length} Log(s)`}
              </button>
            </>
          )}
        >
          <div className="export-filter-grid">
            <label className="field">
              <span>Date Range</span>
              <select
                className="select"
                value={exportFilters.dateRange}
                onChange={(event) => setExportFilters({ ...exportFilters, dateRange: event.target.value })}
              >
                <option value="Today">Today</option>
                <option value="Last 7 Days">Last 7 Days</option>
                <option value="Last 30 Days">Last 30 Days</option>
                <option value="All Time">All Time</option>
                <option value="Custom">Custom</option>
              </select>
            </label>
            <label className="field">
              <span>User Type</span>
              <select
                className="select"
                value={exportFilters.userType}
                onChange={(event) => setExportFilters({ ...exportFilters, userType: event.target.value })}
              >
                <option value="All">All User Types</option>
                <option value="Admin">Admin</option>
                <option value="Cashier">Cashier</option>
              </select>
            </label>
            <label className="field">
              <span>Action Type</span>
              <select
                className="select"
                value={exportFilters.action}
                onChange={(event) => setExportFilters({ ...exportFilters, action: event.target.value })}
              >
                <option value="All">All Action Types</option>
                {actionTypes.map((a) => <option key={a}>{a}</option>)}
              </select>
            </label>
            {exportFilters.dateRange === 'Custom' && (
              <>
                <label className="field">
                  <span>From</span>
                  <input
                    className="input"
                    type="date"
                    value={exportFilters.from}
                    onChange={(event) => setExportFilters({ ...exportFilters, from: event.target.value })}
                  />
                </label>
                <label className="field">
                  <span>To</span>
                  <input
                    className="input"
                    type="date"
                    value={exportFilters.to}
                    onChange={(event) => setExportFilters({ ...exportFilters, to: event.target.value })}
                  />
                </label>
              </>
            )}
          </div>
          <div className="export-summary">{exportPreviewLoading ? 'Counting matching records...' : `${exportPreview.length} matching record(s)`}</div>
        </Modal>
      )}
    </>
  )
}
