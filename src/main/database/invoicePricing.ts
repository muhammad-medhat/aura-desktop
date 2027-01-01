import type { DecimalPlaces, OperationResult } from '../../shared/catalog'

export interface PricingInput {
  variantId: number
  decimalPlaces: DecimalPlaces
  quantityScaled: number
  unitAmountMinor: number
  discountMinor: number
}
interface Amounts {
  grossMinor: number
  discountMinor: number
  totalMinor: number
}
type Totals = Amounts & { lines: Amounts[] }
type PricingError = 'INVALID_DISCOUNT' | 'AMOUNT_OVERFLOW' | 'FAILED'
const sqliteMax = 9223372036854775807n
const publicMax = BigInt(Number.MAX_SAFE_INTEGER)
const natural = (n: number) => Number.isSafeInteger(n) && n >= 0

// Internal arithmetic only. Callers resolve unique variants and authorize prices/costs.
export function priceInvoice(inputs: readonly PricingInput[], discountMinor: number):
  OperationResult<Totals, PricingError> {
  if (!natural(discountMinor)) return {ok:false,code:'INVALID_DISCOUNT'}
  let grossTotal = 0n
  let subtotal = 0n
  const rows: {id:number; gross:bigint; base:bigint; share:bigint; remainder:bigint}[] = []
  for (const input of inputs) {
    if (!natural(input.discountMinor)) return {ok:false,code:'INVALID_DISCOUNT'}
    if (!natural(input.quantityScaled) || !input.quantityScaled || !natural(input.unitAmountMinor) ||
        !natural(input.decimalPlaces) || input.decimalPlaces > 3) return {ok:false,code:'FAILED'}
    const quantity = BigInt(input.quantityScaled)
    const scale = 10n ** BigInt(input.decimalPlaces)
    // Match migrations 006/007, including the largest cumulative return numerator.
    const numerator = BigInt(input.unitAmountMinor) * quantity + scale / 2n
    const gross = numerator / scale
    grossTotal += gross
    if (numerator > sqliteMax || gross * quantity + quantity / 2n > sqliteMax || grossTotal > publicMax) {
      return {ok:false,code:'AMOUNT_OVERFLOW'}
    }
    const base = gross - BigInt(input.discountMinor)
    if (base < 0n) return {ok:false,code:'INVALID_DISCOUNT'}
    subtotal += base
    rows.push({id:input.variantId,gross,base,share:0n,remainder:0n})
  }

  const discount = BigInt(discountMinor)
  if (discount > subtotal) return {ok:false,code:'INVALID_DISCOUNT'}
  if (discount > 0n) {
    let pending = discount
    for (const row of rows) {
      const weight = row.base * discount
      row.share = weight / subtotal
      row.remainder = weight % subtotal
      pending -= row.share
    }
    // Rank a copy so that reordering the draft cannot change the allocation.
    const ranked = [...rows].sort((a,b) => a.remainder === b.remainder
      ? a.id - b.id : a.remainder > b.remainder ? -1 : 1)
    for (let i=0; i<Number(pending); i++) ranked[i].share++
  }

  const lines = rows.map(({gross,base,share}) => {
    const total = base - share
    return {grossMinor:Number(gross),discountMinor:Number(gross-total),totalMinor:Number(total)}
  })
  const total = subtotal - discount
  if (lines.some(line=>line.totalMinor < 0) ||
      lines.reduce((sum,line)=>sum+BigInt(line.totalMinor),0n) !== total) {
    return {ok:false,code:'FAILED'}
  }
  return {ok:true,data:{lines,grossMinor:Number(grossTotal),
    discountMinor:Number(grossTotal-total),totalMinor:Number(total)}}
}
