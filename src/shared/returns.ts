import type { OperationError, OperationResult } from './catalog'
export type ReturnError = OperationError | 'INVALID_QUANTITY' | 'NOT_RETURNABLE'
  | 'INVALID_REFUND' | 'AMOUNT_OVERFLOW' | 'STALE_INVOICE'
export type ReturnResult<T> = OperationResult<T, ReturnError>
export type InvoiceKey = { saleId:number } | { invoiceNo:string }
export interface Revision {
  lastItemId:number
  lastPaymentId:number // 0 when unpaid
}
export interface ReturnableLine {
  originalItemId:number
  sku:string
  itemName:string
  unitCode:string
  decimalPlaces:number
  unitPriceMinor:number
  soldScaled:number
  eligible:boolean
  originalDiscountMinor:number
  originalNetMinor:number
  returnedScaled:number
  remainingScaled:number
  remainingNetMinor:number
  remainingDiscountMinor:number
}
export interface ReturnInvoice {
  saleId:number
  invoiceNo:string
  revision:Revision
  lines:readonly ReturnableLine[]
  eligible:boolean
  refundDueMinor:number
  netMinor:number
  paidMinor:number
  balanceMinor:number
}
export type Selection = { mode:'full' } | {
  mode:'partial'
  lines:readonly { originalItemId:number; quantityScaled:number }[]
}
export interface ReturnRequest {
  saleId:number
  expected:Revision
  selection:Selection
}
export interface ReturnQuote {
  saleId:number
  revision:Revision
  lines:readonly {
    originalItemId:number
    quantityScaled:number
    grossMinor:number
    discountMinor:number
    totalMinor:number
    remainingScaled:number
    remainingNetMinor:number
    remainingDiscountMinor:number
  }[]
  returnMinor:number
  remainingNetMinor:number
  remainingDebtMinor:number
  debtReductionMinor:number
  previousRefundDueMinor:number
  newRefundDueMinor:number // incremental entitlement only
  refundableMinor:number // previous plus incremental
}

export type Refund =
  | {method:'cash'; amountMinor:number}
  | {method:'card'|'transfer'|'wallet'; amountMinor:number; reference?:string}
export interface PostRefund {
  saleId:number
  expected:Revision
  expectedRefundableMinor:number
  refunds:readonly Refund[]
}
export interface PostReturn extends ReturnRequest {
  reason:string
  expectedReturnMinor:number
  expectedRefundableMinor:number
  refunds:readonly Refund[]
}
export interface PostedAdjustment {
  saleId:number
  revision:Revision
  returnItemIds:readonly number[]
  paymentIds:readonly number[]
  returnedMinor:number
  refundedMinor:number
  balanceMinor:number
}

export type HistoryKind = 'return' | 'refund'
export interface HistoryCursor {
  createdAt:string
  kind:HistoryKind
  id:number
  maxItemId:number
  maxPaymentId:number
  scope:string
}
export interface ReturnHistoryFilter {
  invoice?:InvoiceKey
  kind?:HistoryKind
  employeeId?:number
  from?:string // inclusive UTC date, YYYY-MM-DD
  to?:string
  limit?:number
  cursor?:HistoryCursor
}
interface HistoryEntry {
  id:number
  createdAt:string
  saleId:number
  invoiceNo:string
  employeeId:number
  employeeName:string
}
export type ReturnHistoryEvent = HistoryEntry & (
  | {kind:'return'; originalItemId:number; movementId:number; reason:string|null
     sku:string; itemName:string; unitCode:string; decimalPlaces:number
     quantityScaled:number; unitPriceMinor:number; grossMinor:number; discountMinor:number; totalMinor:number}
  | {kind:'refund'; method:Refund['method']; amountMinor:number}
)
export interface HistoryInvoice {
  saleId:number
  invoiceNo:string
  returnedMinor:number
  refundedMinor:number
  balanceMinor:number
  refundDueMinor:number
}
export interface ReturnHistoryPage {
  items:readonly ReturnHistoryEvent[]
  invoices:readonly HistoryInvoice[]
  more:boolean
  nextCursor:HistoryCursor|null
}
