import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchSaleItemsForSales } from '../src/cashier-pos/utils/saleItemsForSales.js'

// 2026-11-08: a receipt reprinted from Recent Transactions printed "Items 0" and
// no products for a sale that has four on the server. The list fetched the items
// by the day window of their own upload time, but the day computer's clock was
// ~8 hours slow, so the sale was stamped 11/7 10:08 PM while its items reached
// the server at 6:01 AM on 11/8 -- a different day, so they were never fetched.

// A PocketBase stand-in that understands "sale_id = X || sale_id = Y" filters.
function makePb(rows, { fail = false } = {}) {
  const requests = []
  return {
    requests,
    filter: (text, params) => JSON.stringify({ text, params }),
    collection(name) {
      assert.equal(name, 'sale_items')
      return {
        async getFullList(options) {
          requests.push(options)
          if (fail) throw new Error('boom')
          const wanted = new Set(options.filter.split(' || ').map((part) => JSON.parse(part).params.id))
          return rows.filter((row) => wanted.has(row.sale_id))
        },
      }
    },
  }
}

test('items are found whatever day they reached the server (stamped 11/7 evening, uploaded 11/8 morning)', async () => {
  const sales = [{ id: 'sale298' }]
  const rows = [
    { id: 'i1', sale_id: 'sale298', created: '2026-11-07 22:01:47.000Z', quantity_sold: 1 },
    { id: 'i2', sale_id: 'sale298', created: '2026-11-07 22:01:47.100Z', quantity_sold: 1 },
    { id: 'i3', sale_id: 'sale298', created: '2026-11-07 22:01:47.200Z', quantity_sold: 1 },
    { id: 'i4', sale_id: 'sale298', created: '2026-11-07 22:01:47.300Z', quantity_sold: 1 },
  ]
  const { itemsBySaleId, failed } = await fetchSaleItemsForSales(makePb(rows), sales)
  assert.equal(failed, false)
  assert.equal(itemsBySaleId.get('sale298').length, 4)
})

test('the request filters by sale id only -- never by a date window on the item', async () => {
  const pb = makePb([])
  await fetchSaleItemsForSales(pb, [{ id: 'a' }, { id: 'b' }])
  assert.equal(pb.requests.length, 1)
  assert.doesNotMatch(pb.requests[0].filter, /created/)
  assert.equal(pb.requests[0].expand, 'product_id')
})

test('each sale gets only its own lines', async () => {
  const rows = [
    { sale_id: 'a', quantity_sold: 1 }, { sale_id: 'b', quantity_sold: 2 }, { sale_id: 'a', quantity_sold: 3 },
    { sale_id: 'zzz', quantity_sold: 9 },
  ]
  const { itemsBySaleId } = await fetchSaleItemsForSales(makePb(rows), [{ id: 'a' }, { id: 'b' }])
  assert.equal(itemsBySaleId.get('a').length, 2)
  assert.equal(itemsBySaleId.get('b').length, 1)
  assert.equal(itemsBySaleId.get('zzz'), undefined, 'a sale that is not in the list is never pulled in')
})

test('a busy day (several hundred sales) is split into small requests, not one oversized filter', async () => {
  const sales = Array.from({ length: 300 }, (_, i) => ({ id: `sale${i}` }))
  const rows = sales.map((sale) => ({ sale_id: sale.id, quantity_sold: 1 }))
  const pb = makePb(rows)
  const { itemsBySaleId } = await fetchSaleItemsForSales(pb, sales)
  assert.equal(itemsBySaleId.size, 300)
  assert.ok(pb.requests.length >= 4, 'chunked')
  for (const request of pb.requests) assert.ok(request.filter.split(' || ').length <= 80, 'no chunk over 80 ids')
})

test('a failed fetch is reported as failed, not as "these sales have no items"', async () => {
  const { itemsBySaleId, failed } = await fetchSaleItemsForSales(makePb([], { fail: true }), [{ id: 'a' }])
  assert.equal(failed, true)
  assert.equal(itemsBySaleId.size, 0)
})

test('no sales means no request at all', async () => {
  const pb = makePb([])
  const result = await fetchSaleItemsForSales(pb, [])
  assert.equal(pb.requests.length, 0)
  assert.equal(result.failed, false)
})
