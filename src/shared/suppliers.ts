import type { OperationError, OperationResult } from './catalog'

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
export type SaveSupplierInput = { mode:'create'; values:SupplierValues }
export type SupplierError = OperationError | 'INVALID_PHONE' | 'DUPLICATE_PHONE'
export type SupplierResult<T> = OperationResult<T,SupplierError>
