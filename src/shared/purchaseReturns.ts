import type { PurchasePayment, PurchaseCursor, PurchaseDetail, PurchaseHistoryLine } from './purchases'

export interface ReturnInvoiceSearch {
  search: string
  supplierId?: number
  limit?: number
  cursor?: PurchaseCursor
}

export interface ReturnInvoiceLine extends PurchaseHistoryLine {
  stockScaled: number
  maxReturnQuantityScaled: number
  remainingMinor: number
}

export interface ReturnInvoice extends PurchaseDetail {
  supplierActive: boolean
  eligibility: 'FULL' | 'PARTIAL' | 'NO_STOCK' | 'FULLY_RETURNED'
  pendingRefundMinor: number
  outstandingMinor: number
  lines: readonly ReturnInvoiceLine[]
}

export interface PurchaseReturnPick {
  itemId: number
  quantityScaled: number
}

export interface PurchaseReturnDraft {
  purchaseId: number
  selection: {mode:'full'} | {mode:'partial', lines:readonly (PurchaseReturnPick | {itemId:number, quantity:string})[]}
}

export interface PurchaseReturnQuoteLine extends PurchaseReturnPick {
  previousScaled: number
  grossMinor: number
  discountMinor: number
  netMinor: number
  remainingQuantityScaled: number
  remainingMinor: number
}

export interface PurchaseReturnQuote {
  purchaseId: number
  balanceBefore: number
  lines: readonly PurchaseReturnQuoteLine[]
  grossMinor: number
  discountMinor: number
  creditMinor: number
  remainingMinor: number
  debtReductionMinor: number
  newRefundMinor: number
  pendingMinor: number
  balanceAfter: number
}

export interface PostPurchaseReturn extends PurchaseReturnDraft {
  expected: PurchaseReturnQuote
  reason: string
  refunds: readonly PurchasePayment[]
}

export interface ReceiveSupplierRefund {
  purchaseId: number
  expectedPendingMinor: number
  refunds: readonly PurchasePayment[]
}

export interface SupplierRefundReceipt {
  purchaseId: number
  refundIds: readonly number[]
  receivedMinor: number
  balanceMinor: number
  pendingMinor: number
}

export interface PostedPurchaseReturn extends SupplierRefundReceipt {
  returnItemIds: readonly number[]
  movementIds: readonly number[]
}

export interface PurchaseEventKey {
  kind: 'return' | 'refund'
  id: number
}

export interface PurchaseEventCursor extends PurchaseEventKey {
  createdAt: string
  scope: string
}

export interface PurchaseEventFilter {
  kind?: PurchaseEventKey['kind']
  purchaseId?: number
  supplierId?: number
  employeeId?: number
  from?: string
  to?: string
  limit?: number
  cursor?: PurchaseEventCursor
}

interface PurchaseEventBase {
  id: number
  createdAt: string
  employeeId: number
  employeeName: string
  purchaseId: number
  invoiceNo: string
  supplierInvoiceNo: string | null
  supplierId: number
  supplierName: string
  invoiceReturnedMinor: number
  invoiceRefundedMinor: number
  invoiceBalanceMinor: number
  invoicePendingMinor: number
}

export type PurchaseEvent = PurchaseEventBase & (
  | {kind:'refund'} & PurchasePayment
  | {kind:'return', originalItemId:number, movementId:number, reason:string|null,
     variantId:number, sku:string, itemName:string, unitCode:string, decimalPlaces:number,
     quantityScaled:number, unitCostMinor:number, grossMinor:number, discountMinor:number, totalMinor:number}
)

export interface PurchaseEventPage {
  items: readonly PurchaseEvent[]
  more: boolean
  nextCursor: PurchaseEventCursor | null
}
