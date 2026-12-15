import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchAllReceiptPages } from '../src/admin-page/utils/pagedReceipts.js'

// "Unable to load transactions" (Dec 2026): this month's receipts were 5.4 MB in
// one response, over the ~4.5 MB a Vercel function can send. They now arrive a
// page at a time.

const receipt = (n) => ({ id: `r${n}`, transactionNo: `T${n}` })
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => receipt(from + i))

function server(pages, { legacy = false } = {}) {
  const calls = []
  let active = 0
  let maxActive = 0
  const fetchPage = async (page, skipTotal) => {
    calls.push({ page, skipTotal })
    if (legacy) return pages.flat()
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 5 - Math.min(page, 4))) // later pages can finish first
    active -= 1
    return { page, totalPages: pages.length, items: pages[page - 1] || [] }
  }
  return { fetchPage, calls, maxActive: () => maxActive }
}

test('every page is fetched and the receipts come back in page order', async () => {
  const s = server([range(1, 3), range(4, 6), range(7, 9), range(10, 11), range(12, 12)])
  const all = await fetchAllReceiptPages(s.fetchPage)
  assert.deepEqual(all.map((r) => r.id), range(1, 12).map((r) => r.id))
  assert.deepEqual(s.calls.map((c) => c.page).sort((a, b) => a - b), [1, 2, 3, 4, 5])
})

test('only the first page asks the server to count; later pages skip the count', async () => {
  const s = server([range(1, 2), range(3, 4), range(5, 6)])
  await fetchAllReceiptPages(s.fetchPage)
  assert.equal(s.calls.find((c) => c.page === 1).skipTotal, false)
  assert.ok(s.calls.filter((c) => c.page > 1).every((c) => c.skipTotal === true))
})

test('no more than three pages are in flight at once', async () => {
  const s = server(Array.from({ length: 12 }, (_, i) => [receipt(i + 1)]))
  await fetchAllReceiptPages(s.fetchPage)
  assert.ok(s.maxActive() <= 3, `max in flight ${s.maxActive()}`)
})

test('a single page needs just one request', async () => {
  const s = server([range(1, 5)])
  assert.equal((await fetchAllReceiptPages(s.fetchPage)).length, 5)
  assert.equal(s.calls.length, 1)
})

test('an empty range returns an empty list', async () => {
  const s = server([[]])
  assert.deepEqual(await fetchAllReceiptPages(s.fetchPage), [])
})

test('a server that has not been updated (plain array answer) still works, with one request', async () => {
  const s = server([range(1, 4), range(5, 8)], { legacy: true })
  const all = await fetchAllReceiptPages(s.fetchPage)
  assert.equal(all.length, 8)
  assert.equal(s.calls.length, 1)
})

test('a receipt repeated at a page boundary (a sale arrived mid-load) is listed once', async () => {
  const s = server([range(1, 3), [receipt(3), receipt(4), receipt(5)], [receipt(5), receipt(6)]])
  const all = await fetchAllReceiptPages(s.fetchPage)
  assert.deepEqual(all.map((r) => r.id), ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'])
})

test('a failing page fails the whole load instead of returning a partial list', async () => {
  const s = server([range(1, 2), range(3, 4), range(5, 6)])
  const failing = async (page, skipTotal) => {
    if (page === 2) throw new Error('Request failed with HTTP 500.')
    return s.fetchPage(page, skipTotal)
  }
  await assert.rejects(() => fetchAllReceiptPages(failing), /HTTP 500/)
})
