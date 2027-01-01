import type { ResolvedCart, SaleQuote, SaleResult } from '../../shared/sales'
import { priceInvoice, type PricingInput } from './invoicePricing.ts'

// Selling prices always come from the live catalog, never from the cart.
export function priceResolvedCart({ cart, items }: ResolvedCart): SaleResult<SaleQuote> {
  const inputs: PricingInput[] = []
  for (const [index,line] of cart.lines.entries()) {
    const item = items[index]
    if (!item || item.variantId !== line.variantId || item.priceMinor !== line.expectedPriceMinor) {
      return {ok:false,code:'PRICE_CHANGED'}
    }
    inputs.push({variantId:item.variantId,decimalPlaces:item.unit.decimalPlaces,
      quantityScaled:line.quantityScaled,unitAmountMinor:item.priceMinor,discountMinor:line.discountMinor})
  }
  const priced = priceInvoice(inputs,cart.discountMinor)
  if (!priced.ok) return priced
  const lines = priced.data.lines.map((amounts,index)=>{
    const item = items[index]
    const product = item.productName.nameAr ?? item.productName.nameEn
    const variant = item.variantName.nameAr ?? item.variantName.nameEn
    return {
      variantId:item.variantId,sku:item.sku,itemName:[product,variant].filter(Boolean).join(' / '),
      unitCode:item.unit.code,quantityScaled:cart.lines[index].quantityScaled,
      unitPriceMinor:item.priceMinor,...amounts
    }
  })
  if (lines.some(line=>!line.itemName)) return {ok:false,code:'FAILED'}
  return {ok:true,data:{customerId:cart.customerId,...priced.data,lines}}
}
