// Design arithmetic for trusted fixtures. No Electron runtime imports this file.
function check(ok, code) {
  if (!ok) throw Error(code)
}
function money(value) {
  check(Number.isSafeInteger(value) && value >= 0,'AMOUNT_OVERFLOW')
  return value
}
export function priceCart(lines,discountMinor,load) {
  check(Array.isArray(lines) && lines.length && lines.length <= 100,'INVALID_INPUT')
  const seen = new Set()
  let grossMinor = 0
  let subtotal = 0
  const rows = lines.map(line => {
    const {variantId,quantityScaled:q,discountMinor:d} = line
    check(Number.isSafeInteger(variantId) && variantId > 0,'INVALID_INPUT')
    check(!seen.has(variantId),'DUPLICATE_VARIANT')
    seen.add(variantId)
    check(Number.isSafeInteger(q) && q > 0,'INVALID_QUANTITY')
    const v = load(variantId)
    check(v && v.active,'INACTIVE')
    check(money(v.priceMinor) === line.expectedPriceMinor,'PRICE_CHANGED')
    check(money(v.stock) >= q,'INSUFFICIENT_STOCK')
    check([0,1,2,3].includes(v.places),'INVALID_QUANTITY')
    const scale = 10n ** BigInt(v.places)
    const numerator = BigInt(v.priceMinor)*BigInt(q) + scale/2n
    const max = 9223372036854775807n
    check(numerator <= max,'AMOUNT_OVERFLOW')
    const gross = money(Number(numerator/scale))
    // Migration 006 must also be able to price a full future return.
    check(BigInt(gross)*BigInt(q)+BigInt(q)/2n <= max,'AMOUNT_OVERFLOW')
    check(Number.isSafeInteger(d) && d >= 0 && d <= gross,'INVALID_DISCOUNT')
    grossMinor = money(grossMinor+gross)
    subtotal = money(subtotal+(gross-d))
    return {variantId,gross,base:gross-d,quantityScaled:q}
  })
  check(Number.isSafeInteger(discountMinor) && discountMinor >= 0 && discountMinor <= subtotal,'INVALID_DISCOUNT')
  let left = discountMinor
  for (const row of rows) {
    const weight = BigInt(row.base)*BigInt(discountMinor)
    row.share = subtotal ? Number(weight/BigInt(subtotal)) : 0
    row.remainder = subtotal ? weight%BigInt(subtotal) : 0n
    left -= row.share
  }
  const ranked = [...rows].sort((a,b) => a.remainder === b.remainder
    ? a.variantId-b.variantId : a.remainder > b.remainder ? -1 : 1)
  for (let i=0; i<left; i++) ranked[i].share++
  return { grossMinor, totalMinor:subtotal-discountMinor, lines:rows.map(r=>({
    variantId:r.variantId, quantityScaled:r.quantityScaled, grossMinor:r.gross,
    discountMinor:r.gross-r.base+r.share, totalMinor:r.base-r.share
  })) }
}

export function settle(total,payments) {
  let due = money(total)
  let cash = 0
  const receipts = []
  check(Array.isArray(payments) && payments.length<=10,'INVALID_PAYMENT')
  for (const p of payments) {
    if (p.method==='cash') {
      check(!cash && Number.isSafeInteger(p.tenderedMinor) && p.tenderedMinor>0,'INVALID_PAYMENT')
      cash = p.tenderedMinor
    } else {
      check(['card','transfer','wallet'].includes(p.method) &&
        Number.isSafeInteger(p.amountMinor) && p.amountMinor>0 && p.amountMinor<=due,'INVALID_PAYMENT')
      due -= p.amountMinor
      receipts.push({method:p.method,amountMinor:p.amountMinor,reference:p.reference ?? null})
    }
  }
  check(!cash || due>0,'INVALID_PAYMENT')
  const applied = Math.min(cash,due)
  if (applied) receipts.push({method:'cash',amountMinor:applied,reference:null})
  return {receipts,changeMinor:cash-applied,paidMinor:total-due+applied,balanceMinor:due-applied}
}
