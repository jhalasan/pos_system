import assert from 'node:assert/strict'
import { test } from 'node:test'

process.env.VERCEL = '1'
process.env.AUTO_BACKUP_ENABLED = 'false'

const { RECEIPT_ITEM_FIELDS, RECEIPT_SALE_FIELDS, buildCreatedAtRangeFilter, receiptRecordFromSale } = await import('../server/index.js')

// /api/receipts now asks PocketBase for only the fields the receipt mapping
// reads (the full records were 3-4x the bytes over the store's slow internet
// link). These tests fail if the mapping ever starts reading a field that the
// request no longer returns -- the receipt would silently lose it.

// What PocketBase does with a `fields` list, including dotted expand paths.
function project(record, list) {
  const out = {}
  for (const path of list.split(',')) {
    const keys = path.split('.')
    let from = record
    let to = out
    for (let i = 0; i < keys.length; i += 1) {
      if (from === undefined || from === null || !(keys[i] in from)) break
      if (i === keys.length - 1) to[keys[i]] = from[keys[i]]
      else { to[keys[i]] ||= {}; to = to[keys[i]]; from = from[keys[i]] }
    }
  }
  return out
}

const cashier = { id: 'cash1', name: 'Jerly Campaner', email: 'jerly@x.test', role: 'cashier', void_barcode: '81000001', status: 'active', password: 'x' }
const product = {
  id: 'prod1', name: 'Calumet Baking Soda 50g', barcode: '4800', category: 'cat9', category_name: 'Baking', price: 19,
  cost: 12, profitMargin: 36, selling_units: [{ unit: 'pc', conversion: 1 }], quantity: 80, min_stock: 5, product_img: 'a.png',
}
const sales = [
  { id: 's1', transaction_no: '2026120105073100001', created_at: '2026-12-01 02:00:00.000Z', created: '2026-12-01 02:00:01.000Z', cashier_id: 'cash1', total_amount: 123.36, status: 'completed', payment_method: 'cash', ref_number: '', customer_name: 'Ana', subtotal_amount: 130, discount_amount: 6.64, expand: { cashier_id: cashier } },
  { id: 's2', transaction_no: '2026120105073100002', created_at: '2026-12-01 03:00:00.000Z', created: '2026-12-01 03:00:01.000Z', cashier_id: 'cash1', total_amount: 340, status: 'completed', payment_method: 'gcash', ref_number: 'GC123', expand: { cashier_id: cashier } },
  { id: 's3', transaction_no: '2026120105073100003', created_at: '2026-12-01 04:00:00.000Z', created: '2026-12-01 04:00:01.000Z', cashier_id: 'cash1', total_amount: 500, status: 'voided', payment_method: 'cash', ref_number: 'split:{"cash":200,"gcash":300,"gcashRef":"R9"}', expand: { cashier_id: cashier } },
  { id: 's4', transaction_no: '2026120105073100004', created_at: '2026-12-01 05:00:00.000Z', created: '2026-12-01 05:00:01.000Z', cashier_id: 'cash1', total_amount: 10, status: 'adjusted', payment_method: 'cash', ref_number: '' },
]
const itemsFor = (saleId) => [
  { id: `${saleId}i1`, sale_id: saleId, product_id: 'prod1', barcode: '4800', matching_unit_barcode: '4800', base_quantity_sold: 2, quantity_sold: 2, price_at_sale: 19, line_id: 'l1', created: '2026-12-01 02:00:01.000Z', expand: { product_id: product } },
  { id: `${saleId}i2`, sale_id: saleId, product_id: 'prod2', quantity_sold: 1, expand: { product_id: { ...product, id: 'prod2', name: 'No price product', price: 77 } } },
]

test('a receipt built from the trimmed records is identical to one built from the full records', () => {
  for (const sale of sales) {
    const items = itemsFor(sale.id)
    const full = receiptRecordFromSale(sale, items)
    const trimmed = receiptRecordFromSale(
      project(sale, RECEIPT_SALE_FIELDS),
      items.map((item) => project(item, RECEIPT_ITEM_FIELDS)),
    )
    assert.deepEqual(trimmed, full, `sale ${sale.id}`)
  }
})

// Real production records save 66-76% (measured 2026-12-15); this small made-up
// sample only has to show the list is doing something.
test('the trimmed records really are smaller', () => {
  const sale = sales[0]
  const items = itemsFor(sale.id)
  const fullBytes = JSON.stringify([sale, items]).length
  const trimmedBytes = JSON.stringify([project(sale, RECEIPT_SALE_FIELDS), items.map((item) => project(item, RECEIPT_ITEM_FIELDS))]).length
  assert.ok(trimmedBytes < fullBytes * 0.75, `${trimmedBytes} vs ${fullBytes}`)
})

test('cost, margin and cashier credentials are never requested', () => {
  for (const secret of ['cost', 'profitMargin', 'password', 'void_barcode', 'selling_units']) {
    assert.ok(!RECEIPT_SALE_FIELDS.includes(secret) && !RECEIPT_ITEM_FIELDS.includes(secret), secret)
  }
})

test('the receipts date filter can drop the "or created_at is empty" allowance, and the dashboard keeps it', () => {
  const from = new Date('2026-12-01T00:00:00.000Z')
  const to = new Date('2026-12-15T23:59:59.999Z')
  const plain = buildCreatedAtRangeFilter(from, to, { includeMissing: false })
  assert.doesNotMatch(plain, /created_at = ""|\|\|/)
  assert.match(plain, /created_at >= '2026-12-01/)
  assert.match(plain, /created_at <= '2026-12-15/)
  assert.match(plain, /&&/)
  assert.match(buildCreatedAtRangeFilter(from, to), /created_at = ""/, 'default (dashboard) is unchanged')
  assert.equal(buildCreatedAtRangeFilter(null, null, { includeMissing: false }), '')
})
