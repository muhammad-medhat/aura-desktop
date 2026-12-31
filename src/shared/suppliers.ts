import type { OperationError, OperationResult, Page, PageRequest } from './catalog'

export interface SupplierValues {
  name: string
  phone: string | null
  address: string | null
  notes: string | null
}
export interface Supplier extends SupplierValues {
  id: number
  active: boolean
  createdAt: string
}
export type SaveSupplierInput =
  | { mode:'create'; values:SupplierValues }
  | { mode:'edit'; expected:Supplier; values:SupplierValues }
export interface SetSupplierActiveInput { expected: Supplier; active: boolean }
export type SupplierError = OperationError | 'INVALID_PHONE' | 'DUPLICATE_PHONE' | 'UNSETTLED_INVOICES'
export type SupplierResult<T> = OperationResult<T,SupplierError>

export interface SupplierFilter extends PageRequest {
  search?: string
  active?: boolean
}
export interface SupplierLookup extends PageRequest { search: string }
export interface SupplierMatch {
  id: number
  name: string
  phoneLast4: string | null
}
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
export interface SupplierHistoryFilter {
  supplierId: number
  beforeId?: number
  limit?: number
}

export interface SupplierBridge {
  saveSupplier(input: SaveSupplierInput): Promise<SupplierResult<Supplier>>
  getSupplier(id: number): Promise<SupplierResult<Supplier>>
  listSuppliers(filter?: SupplierFilter): Promise<SupplierResult<Page<Supplier>>>
  setSupplierActive(input: SetSupplierActiveInput): Promise<SupplierResult<Supplier>>
  getSupplierBalance(id: number): Promise<SupplierResult<SupplierBalance>>
  getSupplierPurchases(filter: SupplierHistoryFilter): Promise<SupplierResult<Page<SupplierPurchase>>>
  lookupSuppliers(input: SupplierLookup): Promise<SupplierResult<Page<SupplierMatch>>>
}
