// Loads the receipts for a date range from the web API a page at a time.
//
// The API can send back at most about 4.5 MB per response, and one month of this
// store's receipts is more than that (5.4 MB for Dec 1-15), so a single request
// for "this month" failed with "Unable to load transactions". Pages are about
// 0.4 MB each.
//
// fetchPage(page, skipTotal) -> the server's answer for that page. A server that
// has not been updated yet ignores the page and answers with the whole list as a
// plain array; that is accepted as it is.
export const RECEIPT_PAGE_CONCURRENCY = 3

export async function fetchAllReceiptPages(fetchPage, { concurrency = RECEIPT_PAGE_CONCURRENCY } = {}) {
  const first = await fetchPage(1, false)
  if (Array.isArray(first)) return first

  const totalPages = Math.max(1, Number(first?.totalPages) || 1)
  const pages = new Array(totalPages)
  pages[0] = first?.items || []

  let nextPage = 2
  async function worker() {
    for (;;) {
      const page = nextPage
      nextPage += 1
      if (page > totalPages) return
      const result = await fetchPage(page, true)
      pages[page - 1] = Array.isArray(result) ? result : (result?.items || [])
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, totalPages - 1) }, worker))

  // A sale made while the pages are loading pushes everything down by one, so
  // the last receipt of one page can come back again at the top of the next.
  const seen = new Set()
  const receipts = []
  for (const receipt of pages.flat()) {
    const key = receipt.id ?? receipt.transactionNo
    if (key !== undefined && seen.has(key)) continue
    if (key !== undefined) seen.add(key)
    receipts.push(receipt)
  }
  return receipts
}
