// Step 6.7.1 design. All amounts are integer currency minor units.
import type { OperationError, OperationResult } from './catalog'

export interface CartLine {
  variantId: number
  quantityScaled: number
  expectedPriceMinor: number // compare only, never use as the selling price
  discountMinor: number
}
export interface SaleCart {
  customerId: number | null
  lines: readonly CartLine[]
  discountMinor: number // additional invoice discount
}
export type SalePayment =
  | { method: 'cash'; tenderedMinor: number }
  | { method: 'card' | 'transfer' | 'wallet'; amountMinor: number; reference?: string }
export interface PostSaleInput extends SaleCart {
  payments: readonly SalePayment[]
  expectedTotalMinor: number
}
export interface PricedLine {
  variantId: number
  sku: string
  itemName: string
  unitCode: string
  quantityScaled: number
  unitPriceMinor: number
  grossMinor: number
  discountMinor: number // line discount plus allocated invoice share
  totalMinor: number
}
export interface SaleQuote {
  customerId: number | null
  lines: readonly PricedLine[]
  grossMinor: number
  discountMinor: number
  totalMinor: number
}
export interface PostedSale extends SaleQuote {
  saleId: number
  invoiceNo: string
  paidMinor: number
  balanceMinor: number
  changeMinor: number
}
export type SaleError = OperationError | 'INVALID_QUANTITY' | 'DUPLICATE_VARIANT'
  | 'INVALID_DISCOUNT' | 'INVALID_PAYMENT' | 'PRICE_CHANGED' | 'TOTAL_CHANGED'
  | 'INSUFFICIENT_STOCK' | 'CUSTOMER_REQUIRED' | 'INVALID_INVOICE_SETTINGS'
  | 'AMOUNT_OVERFLOW'
export type SaleResult<T> = OperationResult<T, SaleError>
export interface SalesBridge {
  quoteSale(cart: SaleCart): Promise<SaleResult<SaleQuote>>
  postSale(input: PostSaleInput): Promise<SaleResult<PostedSale>>
}

// Read-only cart preparation, separate from quoting and posting.
export type CartSource =
  | { mode: 'barcode'; barcode: string }
  | { mode: 'sku'; sku: string }
  | { mode: 'variant'; variantId: number }
export interface ResolvedCart {
  cart: SaleCart
  items: readonly import('./catalog').CheckoutItem[] // in cart line order
}

// Live snapshot only. Never include internal stock levels or thresholds.
export interface CheckoutStock {
  sufficient: boolean
  lines: readonly { variantId: number; sufficient: boolean }[]
}
