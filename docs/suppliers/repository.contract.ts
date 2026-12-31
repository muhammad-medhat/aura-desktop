// Design only. Keep database handles, authorization and actor identity in main.
import type { DatabaseSync } from 'node:sqlite'
import type { PermissionService } from '../../src/main/services/permissionService'
import type { OperationError, OperationResult, Page, PageRequest } from '../../src/shared/catalog'

export interface SupplierValues {
  name:string
  phone:string|null
  address:string|null
  notes:string|null
}
export interface Supplier extends SupplierValues {
  id:number
  active:boolean
  createdAt:string
}
export type SaveSupplierInput =
  | { mode:'create'; values:SupplierValues }
  | { mode:'edit'; expected:Supplier; values:SupplierValues }
export interface SupplierFilter extends PageRequest { search?:string; active?:boolean }
export interface SupplierMatch { id:number; name:string; phoneLast4:string|null }
export interface SupplierBalance {
  supplierId:number
  owedMinor:number
  refundDueMinor:number
  balanceMinor:number
}
export interface SupplierPurchase {
  id:number
  supplierId:number
  supplierName:string
  invoiceNo:string
  supplierInvoiceNo:string|null
  createdAt:string
  purchasedMinor:number
  returnedMinor:number
  sentMinor:number
  refundedMinor:number
  netMinor:number
  paidMinor:number
  balanceMinor:number
}
export type SupplierError = OperationError | 'INVALID_PHONE' | 'DUPLICATE_PHONE' | 'UNSETTLED_INVOICES'
export type SupplierResult<T> = OperationResult<T,SupplierError>
export interface SuppliersRepository {
  saveSupplier(input:SaveSupplierInput):SupplierResult<Supplier>
  getSupplier(id:number):SupplierResult<Supplier>
  listSuppliers(filter?:SupplierFilter):SupplierResult<Page<Supplier>>
  lookupSuppliers(filter:PageRequest & {search:string}):SupplierResult<Page<SupplierMatch>>
  setSupplierActive(input:{expected:Supplier;active:boolean}):SupplierResult<Supplier>
  getSupplierBalance(id:number):SupplierResult<SupplierBalance>
  getSupplierPurchases(filter:{supplierId:number;beforeId?:number;limit?:number}):SupplierResult<Page<SupplierPurchase>>
}
export type CreateSuppliersRepository = (db:DatabaseSync,permissions:PermissionService)=>SuppliersRepository
