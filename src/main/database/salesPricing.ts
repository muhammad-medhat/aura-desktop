import type { ResolvedCart, SaleQuote, SaleResult } from '../../shared/sales'

const sqliteMax = 9223372036854775807n
const publicMax = BigInt(Number.MAX_SAFE_INTEGER)

// Internal only. Items come from SQLite in the same order as validated cart lines.
export function priceResolvedCart({ cart, items }: ResolvedCart): SaleResult<SaleQuote> {
  let grossTotal = 0n
  let subtotal = 0n
  const rows: {
    item: ResolvedCart['items'][number]
    line: ResolvedCart['cart']['lines'][number]
    gross: bigint
    base: bigint
    share: bigint
    remainder: bigint
  }[] = []
  for (const [index, line] of cart.lines.entries()) {
    const item = items[index]
    if (!item || item.variantId !== line.variantId || item.priceMinor !== line.expectedPriceMinor) {
      return { ok:false, code:'PRICE_CHANGED' }
    }
    const quantity = BigInt(line.quantityScaled)
    const scale = 10n ** BigInt(item.unit.decimalPlaces)
    // Match migration 006 for both sale rounding and later cumulative returns.
    const numerator = BigInt(item.priceMinor) * quantity + scale / 2n
    const gross = numerator / scale
    grossTotal += gross
    if (numerator > sqliteMax || gross * quantity + quantity / 2n > sqliteMax || grossTotal > publicMax) {
      return { ok:false, code:'AMOUNT_OVERFLOW' }
    }
    const base = gross - BigInt(line.discountMinor)
    if (base < 0n) return { ok:false, code:'INVALID_DISCOUNT' }
    subtotal += base
    rows.push({ item, line, gross, base, share:0n, remainder:0n })
  }

  const invoiceDiscount = BigInt(cart.discountMinor)
  if (invoiceDiscount > subtotal) return { ok:false, code:'INVALID_DISCOUNT' }
  if (invoiceDiscount > 0n) {
    let remaining = invoiceDiscount
    for (const row of rows) {
      const weight = row.base * invoiceDiscount
      row.share = weight / subtotal
      row.remainder = weight % subtotal
      remaining -= row.share
    }
    // Largest remainders receive one minor unit each. Keep receipt order unchanged.
    const ranked = [...rows].sort((a,b) => a.remainder === b.remainder
      ? a.item.variantId - b.item.variantId : a.remainder > b.remainder ? -1 : 1)
    for (let i = 0; i < Number(remaining); i++) ranked[i].share++
  }

  const lines = rows.map(({ item,line,gross,base,share }) => {
    const product = item.productName.nameAr ?? item.productName.nameEn
    const variant = item.variantName.nameAr ?? item.variantName.nameEn
    const net = base - share
    return {
      variantId:item.variantId, sku:item.sku, itemName:[product,variant].filter(Boolean).join(' / '),
      unitCode:item.unit.code, quantityScaled:line.quantityScaled, unitPriceMinor:item.priceMinor,
      grossMinor:Number(gross), discountMinor:Number(gross-net), totalMinor:Number(net)
    }
  })
  const total = subtotal - invoiceDiscount
  if (lines.some(line => line.totalMinor < 0 || !line.itemName) ||
      lines.reduce((sum,line) => sum + BigInt(line.totalMinor),0n) !== total) {
    return { ok:false, code:'FAILED' }
  }
  return { ok:true, data:{
    customerId:cart.customerId, lines, grossMinor:Number(grossTotal),
    discountMinor:Number(grossTotal-total), totalMinor:Number(total)
  } }
}
