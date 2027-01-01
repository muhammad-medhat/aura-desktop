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
