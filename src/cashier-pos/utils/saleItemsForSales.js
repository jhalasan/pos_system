// Line items for a list of cloud sales, looked up by sale id.
//
// "Recent Transactions" used to fetch sale_items by the DAY WINDOW of the item's
// own PocketBase `created` time (the moment it reached the server) while the
// sales came from the day window of the sale's `created_at` (the moment the
// terminal stamped it). Those are different days whenever a sale is uploaded
// after midnight, or its terminal's clock is wrong -- and then the sale showed up
// with no lines at all. On 2026-11-08 a receipt reprinted from this list
// printed "Items 0" with no products for a sale that has four on the server: the
// day computer's clock was about 8 hours slow, so the sale was stamped 11/7 10:08
// PM but its items reached the server at 6:01 AM on 11/8.
//
// Fetching by sale id is exact whatever the timestamps say (see the same
// reasoning in fetchByIdChunks.js).
import { fetchByIdChunks } from '../../utils/fetchByIdChunks.js'
import { groupSaleItemsBySaleId } from '../../utils/saleItemGrouping.js'

// -> { itemsBySaleId: Map(saleId -> sale_items rows), failed: boolean }
export async function fetchSaleItemsForSales(pb, sales = []) {
  const ids = sales.map((sale) => sale.id).filter(Boolean)
  if (!ids.length) return { itemsBySaleId: new Map(), failed: false }
  try {
    const rows = await fetchByIdChunks(pb, 'sale_items', 'sale_id', ids, { expand: 'product_id', sort: 'created' })
    return { itemsBySaleId: groupSaleItemsBySaleId(rows), failed: false }
  } catch {
    return { itemsBySaleId: new Map(), failed: true }
  }
}
