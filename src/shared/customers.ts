import type { OperationError, OperationResult, Page, PageRequest } from './catalog'

export interface CustomerValues {
  name: string
  phone: string | null
  address: string | null
  notes: string | null
}
export interface Customer extends CustomerValues {
  id: number
  active: boolean
  createdAt: string
}
export type SaveCustomerInput =
  | { mode: 'create'; values: CustomerValues }
  | { mode: 'edit'; expected: Customer; values: CustomerValues }
export interface SetCustomerActiveInput {
  expected: Customer
  active: boolean
}
export interface CustomerFilter extends PageRequest {
  search?: string
  active?: boolean
}
export interface CustomerLookup extends PageRequest {
  search: string
}
export interface CustomerMatch {
  id: number
  name: string
  phoneLast4: string | null
}
export interface CustomerBalance {
  customerId: number
  owedMinor: number
  refundDueMinor: number
  balanceMinor: number // owed minus refunds
}
export interface CustomerInvoice {
  id: number
  invoiceNo: string
  customerId: number
  customerName: string // immutable invoice snapshot
  createdAt: string
  soldMinor: number // after discounts, before returns
  returnedMinor: number
  receivedMinor: number
  refundedMinor: number
  netMinor: number
  paidMinor: number
  balanceMinor: number
}
export interface CustomerHistoryFilter {
  customerId: number
  beforeId?: number
  limit?: number
}
export type CustomerError = OperationError | 'INVALID_PHONE' | 'DUPLICATE_PHONE' | 'UNSETTLED_INVOICES'
export type CustomerResult<T> = OperationResult<T, CustomerError>

export interface CustomerBridge {
  lookupCustomers(input: CustomerLookup): Promise<CustomerResult<Page<CustomerMatch>>>
  listCustomers(filter?: CustomerFilter): Promise<CustomerResult<Page<Customer>>>
  getCustomer(id: number): Promise<CustomerResult<Customer>>
  saveCustomer(input: SaveCustomerInput): Promise<CustomerResult<Customer>>
  setCustomerActive(input: SetCustomerActiveInput): Promise<CustomerResult<Customer>>
  getCustomerBalance(id: number): Promise<CustomerResult<CustomerBalance>>
  getCustomerInvoices(filter: CustomerHistoryFilter): Promise<CustomerResult<Page<CustomerInvoice>>>
}
