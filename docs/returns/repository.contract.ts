// Proposed main-process contract only. Never send the database or permissions over IPC.
import type { DatabaseSync } from 'node:sqlite'
import type { PermissionService } from '../../src/main/services/permissionService'
import type { OperationError, OperationResult } from '../../src/shared/catalog'
import type { SalePayment } from '../../src/shared/sales'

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
  }[]
  returnMinor:number
  debtReductionMinor:number
  previousRefundDueMinor:number
  newRefundDueMinor:number // incremental entitlement only
  refundableMinor:number // previous plus incremental
}
export type Refund = { method:'cash'; amountMinor:number } | Exclude<SalePayment,{method:'cash'}>
export interface PostReturn extends ReturnRequest {
  reason:string
  expectedReturnMinor:number
  expectedRefundableMinor:number
  refunds:readonly Refund[]
}
export interface PostRefund {
  saleId:number
  expected:Revision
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
export interface ReturnsRepository {
  getInvoice(key:InvoiceKey):ReturnResult<ReturnInvoice>
  quoteReturn(request:ReturnRequest):ReturnResult<ReturnQuote>
  postReturn(request:PostReturn):ReturnResult<PostedAdjustment>
  postRefund(request:PostRefund):ReturnResult<PostedAdjustment>
}
export type CreateReturnsRepository = (db:DatabaseSync, permissions:PermissionService)=>ReturnsRepository
