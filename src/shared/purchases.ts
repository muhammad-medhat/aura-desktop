import type { DecimalPlaces, OperationError, OperationResult } from './catalog'

export type PurchaseSource =
  | { mode: 'sku'; sku: string }
  | { mode: 'barcode'; barcode: string }
  | { mode: 'variant'; variantId: number }

export interface PurchaseSelection {
  variantId: number
  sku: string
  itemName: string
  unitCode: string
  decimalPlaces: DecimalPlaces
  suggestedCostMinor: number
}
export interface PurchaseDraftLine {
  variantId: number
  quantity: string
  unitCostMinor: number
  discountMinor: number
}
export interface PurchaseDraft {
  supplierId: number
  supplierInvoiceNo: string | null
  lines: readonly PurchaseDraftLine[]
  discountMinor: number
}
export interface AddPurchaseItem {
  draft: PurchaseDraft
  source: PurchaseSource
  quantity: string
}
export interface ResolvedPurchaseLine extends PurchaseSelection {
  quantityScaled: number
  unitCostMinor: number
  discountMinor: number
}
export interface ResolvedPurchaseDraft extends Omit<PurchaseDraft, 'lines'> {
  supplierName: string
  lines: readonly ResolvedPurchaseLine[]
}
export type PurchaseError = OperationError | 'INVALID_QUANTITY' | 'DUPLICATE_VARIANT' |
  'INVALID_DISCOUNT' | 'DUPLICATE_INVOICE' | 'AMOUNT_OVERFLOW' | 'INVALID_INVOICE_SETTINGS' | 'INVALID_PAYMENT'
export type PurchaseResult<T> = OperationResult<T, PurchaseError>

export interface PricedPurchaseLine extends Omit<ResolvedPurchaseLine, 'suggestedCostMinor'> {
  grossMinor: number
  discountMinor: number // Item discount plus allocated invoice share.
  totalMinor: number
}
export interface PurchaseQuote extends Omit<ResolvedPurchaseDraft, 'lines'> {
  lines: readonly PricedPurchaseLine[]
  grossMinor: number
  discountMinor: number // Combined discounts across all lines.
  totalMinor: number
}

export interface PurchasePayment {
  method: 'cash' | 'card' | 'transfer' | 'wallet'
  amountMinor: number
  reference: string | null
}
export interface PayPurchaseInput {
  purchaseId: number
  expectedBalanceMinor: number
  payments: readonly PurchasePayment[]
}
export interface PostPurchaseInput {
  draft: PurchaseDraft
  expected: PurchaseQuote
  payments: readonly PurchasePayment[]
}
export interface PurchaseSettlement {
  purchaseId: number
  paidMinor: number
  balanceMinor: number
}
export interface PostedPurchase extends PurchaseQuote, PurchaseSettlement {
  invoiceNo: string
}
