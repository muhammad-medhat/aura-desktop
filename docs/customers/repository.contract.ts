// Design only. The future service derives context from a live session.
import type { DatabaseSync } from 'node:sqlite'
import type { CustomerBridge, CustomerMatch, CustomerValues } from '../../src/shared/customers'

export interface CustomerWriteContext {
  readonly actorId: number
  readonly reauthorize: () => boolean
}
type Write = 'saveCustomer' | 'setCustomerActive'
export type CustomerRepository = {
  readonly [K in keyof CustomerBridge]: (
    ...args: K extends Write
      ? [...Parameters<CustomerBridge[K]>, CustomerWriteContext]
      : Parameters<CustomerBridge[K]>
  ) => Awaited<ReturnType<CustomerBridge[K]>>
}
export type CreateCustomerRepository = (db: DatabaseSync) => CustomerRepository

type Assert<T extends true> = T
type ExactKeys<T, K extends PropertyKey> =
  [keyof T] extends [K] ? [K] extends [keyof T] ? true : false : false
export type CheckoutProjection = Assert<ExactKeys<CustomerMatch, 'id' | 'name' | 'phoneLast4'>>
export type EditableFields = Assert<ExactKeys<CustomerValues, 'name' | 'phone' | 'address' | 'notes'>>
export type NoDeletion = Assert<'deleteCustomer' extends keyof CustomerRepository ? false : true>
