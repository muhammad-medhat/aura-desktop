import type { DatabaseSync } from 'node:sqlite'
import type { PermissionService } from '../../src/main/services/permissionService'
import type { OperationError, OperationResult, DecimalPlaces } from '../../src/shared/catalog'
import type { SupplierService } from '../../src/main/services/supplierService'

// Draft quantities are human-readable strings. Monetary inputs are minor units.
export type Source = {mode:'sku';sku:string} | {mode:'barcode';barcode:string}
  | {mode:'variant';variantId:number}
export interface Selection {
  variantId:number
  sku:string
  itemName:string
  unitCode:string
  decimalPlaces:DecimalPlaces
  suggestedCostMinor:number
}
export interface Draft {
  supplierId:number
  supplierInvoiceNo:string|null
  lines:readonly {variantId:number;quantity:string;unitCostMinor:number;discountMinor:number}[]
  discountMinor:number
}
export interface Line extends Omit<Selection,'suggestedCostMinor'> {
  quantityScaled:number
  unitCostMinor:number
  grossMinor:number
  discountMinor:number
  totalMinor:number
}
export interface Quote {
  supplierId:number
  supplierName:string
  supplierInvoiceNo:string|null
  lines:readonly Line[]
  grossMinor:number
  discountMinor:number
  totalMinor:number
}
export interface Payment {
  method:'cash'|'card'|'transfer'|'wallet'
  amountMinor:number
  reference:string|null
}
export interface Post {
  draft:Draft
  expected:Quote
  payments:readonly Payment[]
}
export interface Settlement {
  purchaseId:number
  paidMinor:number
  balanceMinor:number
}
export interface Pay {
  purchaseId:number
  expectedBalanceMinor:number
  payments:readonly Payment[]
}
export type Result<T> = OperationResult<T,OperationError|'INVALID_QUANTITY'|'INVALID_DISCOUNT'
  |'INVALID_PAYMENT'|'DUPLICATE_VARIANT'|'DUPLICATE_INVOICE'|'INVALID_INVOICE_SETTINGS'|'AMOUNT_OVERFLOW'>
// Synchronous main-process boundary. No actor, movement IDs or generated numbers in public input.
export interface PurchaseRepository {
  resolveVariant(input:Source):Result<Selection>
  quotePurchase(draft:Draft):Result<Quote>
  postPurchase(input:Post):Result<Quote & Settlement & {invoiceNo:string}>
  payPurchase(input:Pay):Result<Settlement>
}
export type CreatePurchaseRepository = (db:DatabaseSync,permissions:PermissionService)=>PurchaseRepository
export type SupplierOperations = Pick<SupplierService,'lookupSuppliers'|'getSupplierBalance'|'getSupplierPurchases'>
