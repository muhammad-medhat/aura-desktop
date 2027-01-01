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
export type PurchaseError = OperationError | 'INVALID_REASON' | 'INVALID_RETURN' | 'INSUFFICIENT_STOCK' | 'INVALID_QUANTITY' | 'DUPLICATE_VARIANT' |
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

export type PurchaseKey = { purchaseId:number } | { invoiceNo:string } |
  { supplierId:number; supplierInvoiceNo:string }
export type PurchaseBalanceFilter = 'outstanding' | 'settled' | 'refundDue' | 'open'
export interface PurchaseCursor {
  beforeId:number
  scope:string
}
interface PurchasePageFilter {
  from?:string // Inclusive UTC calendar dates.
  to?:string
  limit?:number
  cursor?:PurchaseCursor
}
export interface PurchaseHistoryFilter extends PurchasePageFilter {
  supplierId?:number
  search?:string
  balance?:PurchaseBalanceFilter
}
export interface PurchasePaymentFilter extends PurchasePageFilter {
  purchaseId:number
  direction?:'payment'|'refund'
}
export interface PurchasePage<T> {
  items:readonly T[]
  more:boolean
  nextCursor:PurchaseCursor|null
}
export interface PurchaseSummary extends PurchaseSettlement {
  invoiceNo:string
  supplierId:number
  supplierName:string
  supplierInvoiceNo:string|null
  employeeId:number
  createdAt:string
  grossMinor:number
  discountMinor:number
  purchasedMinor:number
  returnedMinor:number
  netMinor:number
  sentMinor:number
  refundedMinor:number
  returnCount:number
  paymentCount:number
  refundCount:number
}
export interface PurchaseHistoryLine extends PricedPurchaseLine {
  itemId:number
  movementId:number
  returnedQuantityScaled:number
  remainingQuantityScaled:number
  returnedMinor:number
}
export interface PurchaseDetail extends PurchaseSummary {
  lines:readonly PurchaseHistoryLine[]
}
export interface PurchasePaymentEntry extends PurchasePayment {
  id:number
  purchaseId:number
  employeeId:number
  direction:'payment'|'refund'
  createdAt:string
}

// Contract for the future renderer bridge. Authentication stays in main.
export interface PurchaseBridge {
  resolveVariant(source: PurchaseSource): Promise<PurchaseResult<PurchaseSelection>>
  addPurchaseItem(input: AddPurchaseItem): Promise<PurchaseResult<PurchaseDraft>>
  validateDraft(draft: PurchaseDraft): Promise<PurchaseResult<ResolvedPurchaseDraft>>
  quotePurchase(draft: PurchaseDraft): Promise<PurchaseResult<PurchaseQuote>>
  postPurchase(input: PostPurchaseInput): Promise<PurchaseResult<PostedPurchase>>
  payPurchase(input: PayPurchaseInput): Promise<PurchaseResult<PurchaseSettlement>>
  getPurchase(key: PurchaseKey): Promise<PurchaseResult<PurchaseDetail>>
  listPurchases(filter?: PurchaseHistoryFilter): Promise<PurchaseResult<PurchasePage<PurchaseSummary>>>
  listPurchasePayments(filter: PurchasePaymentFilter): Promise<PurchaseResult<PurchasePage<PurchasePaymentEntry>>>
}
