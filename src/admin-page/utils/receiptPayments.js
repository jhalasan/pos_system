// How one receipt's money splits between cash and GCash. A split payment keeps
// the cash and GCash parts it recorded; a plain cash or GCash sale is all one.
export function paymentBreakdown(receipt) {
  const method = String(receipt.paymentMethod || '').toLowerCase()
  const splitCash = Number(receipt.splitPayments?.cash) || 0
  const splitGcash = Number(receipt.splitPayments?.gcash) || 0
  const total = Number(receipt.totalAmount) || 0
  const cash = method === 'split' ? splitCash : (method === 'cash' ? Number(receipt.cashAmount || total) || 0 : 0)
  const gcash = method === 'split' ? splitGcash : (method === 'gcash' ? Number(receipt.gcashAmount || total) || 0 : 0)
  return {
    cash,
    gcash,
    cashSubtotal: cash,
    gcashSubtotal: gcash,
    total,
  }
}

export function paymentLabel(receipt) {
  const method = String(receipt.paymentMethod || '').toLowerCase()
  if (method === 'gcash') return 'GCash'
  if (method === 'split') return 'Split'
  return 'Cash'
}
