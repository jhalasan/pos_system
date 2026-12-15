// When a screen that holds a big list may reload it on its own.
//
// Transaction Logs used to re-download its whole date range every time the
// window regained focus, the browser tab became visible again, or a sync
// finished. For a month of sales that is about 18 MB through the store's
// internet link each time, so just clicking back to the tab started a long
// load. Focus and visibility now reload only when the list is a few minutes
// old; the Refresh button always reloads, and nothing starts a second load
// while one is still running.
export const FOCUS_REFRESH_MIN_AGE_MS = 3 * 60 * 1000

export function shouldRefreshNow({ lastLoadedAt = 0, now = Date.now(), inFlight = false, minAgeMs = 0 } = {}) {
  if (inFlight) return false
  return now - lastLoadedAt >= minAgeMs
}
