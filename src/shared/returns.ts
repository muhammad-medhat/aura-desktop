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
