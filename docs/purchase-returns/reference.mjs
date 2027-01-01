// Design oracle only. Use verified PurchaseDetail and already scaled input.
import assert from 'node:assert/strict'
function integer(n) {
  assert(Number.isSafeInteger(n) && n >= 0, 'unsafe amount or quantity')
  return n
}
function portion(amount, qty, total) {
  const denominator = BigInt(integer(total))
  return integer(Number((BigInt(integer(amount))*BigInt(integer(qty)) + denominator/2n)/denominator))
}
export function quote(invoice, selection, stock) {
  const {purchaseId, balanceMinor:balanceBefore} = invoice
  integer(Math.abs(balanceBefore))
  const originals = new Map(invoice.lines.map(line => [line.itemId,line]))
  const available = new Map(stock)
  const seen = new Set()
  assert(['full','partial'].includes(selection.mode))
  const picks = selection.mode === 'full'
    ? invoice.lines.filter(l => l.remainingQuantityScaled > 0)
        .map(l => ({itemId:l.itemId,quantityScaled:l.remainingQuantityScaled}))
    : selection.lines
  assert(Array.isArray(picks) && picks.length, 'nothing to return')
  let creditMinor = 0
  const lines = picks.map(({itemId,quantityScaled}) => {
    const line = originals.get(itemId)
    assert(line && !seen.has(itemId), 'unknown or repeated original')
    seen.add(itemId)
    const {variantId, returnedQuantityScaled:previousScaled, quantityScaled:total} = line
    assert(integer(quantityScaled)>0 && quantityScaled<=total-previousScaled,'invalid quantity')
    const after = previousScaled + quantityScaled
    assert(BigInt(line.grossMinor)*BigInt(after)+BigInt(total)/2n <= 9223372036854775807n,'SQLite overflow')
    const remaining = integer(available.get(variantId))-quantityScaled
    assert(remaining>=0,'insufficient stock')
    available.set(variantId,remaining)
    const delta = amount => portion(amount,after,total)-portion(amount,previousScaled,total)
    const discountMinor = delta(line.discountMinor)
    const netMinor = delta(line.totalMinor)
    creditMinor = integer(creditMinor + netMinor)
    return {itemId,quantityScaled,previousScaled,discountMinor,netMinor,grossMinor:integer(netMinor+discountMinor)}
  })
  const balanceAfter = balanceBefore-creditMinor
  integer(Math.abs(balanceAfter))
  const debtReductionMinor = Math.min(Math.max(0,balanceBefore),creditMinor)
  return {purchaseId,balanceBefore,lines,creditMinor,debtReductionMinor,
    newRefundMinor:creditMinor-debtReductionMinor,pendingMinor:Math.max(0,-balanceAfter),balanceAfter}
}
