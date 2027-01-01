import type { PurchaseCursor, PurchaseDetail, PurchaseHistoryLine } from './purchases'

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
  selection: {mode:'full'} | {mode:'partial', lines:readonly PurchaseReturnPick[]}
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
  refunds: readonly [] // Pending only until receipt recording is enabled.
}

export interface PostedPurchaseReturn {
  purchaseId: number
  returnItemIds: readonly number[]
  movementIds: readonly number[]
  refundIds: readonly number[]
  balanceMinor: number
  pendingMinor: number
}
