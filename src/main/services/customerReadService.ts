import type { DatabaseSync } from 'node:sqlite'
import type { CustomerBridge, CustomerResult } from '../../shared/customers'
import type { PermissionService } from './permissionService'
import { createCustomerRepository } from '../database/customerRepository.ts'

type Reads = Pick<CustomerBridge,'lookupCustomers' | 'listCustomers' | 'getCustomer' | 'getCustomerBalance' | 'getCustomerInvoices'>
type CustomerReadService = {
  readonly [K in keyof Reads]: (...args: Parameters<Reads[K]>) => Awaited<ReturnType<Reads[K]>>
}

// Main-process boundary. Only lookupCustomers is available to checkout staff.
export function createCustomerReadService(db: DatabaseSync, permissions: PermissionService): CustomerReadService {
  const repo = createCustomerRepository(db)
  function guarded<T>(method: keyof Reads, args: unknown[], run: () => CustomerResult<T>): CustomerResult<T> {
    try {
      const lookup = method === 'lookupCustomers'
      const financial = method === 'getCustomerBalance' || method === 'getCustomerInvoices'
      const key = lookup ? 'customers.lookup' : 'customers.manage'
      const actor = permissions.requirePermission(key)
      const authorized = () => permissions.requirePermission(key) === actor &&
        (!financial || permissions.requirePermission('invoices.all') === actor) &&
        (!lookup || permissions.requirePermission('sales.create') === actor)
      if (!actor || !Number.isSafeInteger(actor.id) || actor.id < 1 || !authorized()) {
        return { ok:false, code:'FORBIDDEN' }
      }
      if (method === 'listCustomers' ? args.length > 1 : args.length !== 1) {
        return { ok:false, code:'INVALID_INPUT' }
      }
      const result = run()
      return authorized() ? result : { ok:false, code:'FORBIDDEN' }
    } catch {
      return { ok:false, code:'FORBIDDEN' }
    }
  }
  const service: CustomerReadService = {
    lookupCustomers(...args) { return guarded('lookupCustomers',args,() => repo.lookupCustomers(args[0])) },
    listCustomers(...args) { return guarded('listCustomers',args,() => repo.listCustomers(args[0])) },
    getCustomerBalance(...args) {
      return guarded('getCustomerBalance',args,() => repo.getCustomerBalance(args[0]))
    },
    getCustomerInvoices(...args) {
      return guarded('getCustomerInvoices',args,() => repo.getCustomerInvoices(args[0]))
    },
    getCustomer(...args) { return guarded('getCustomer',args,() => repo.getCustomer(args[0])) }
  }
  return Object.freeze(service)
}
