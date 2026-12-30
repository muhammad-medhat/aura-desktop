import type { DatabaseSync } from 'node:sqlite'
import type { Customer, CustomerBridge, CustomerResult } from '../../shared/customers'
import { createCustomerRepository, type CustomerWriteContext } from '../database/customerRepository.ts'
import type { PermissionService } from './permissionService'
import { createCustomerReadService } from './customerReadService.ts'

export type CustomerService = {
  readonly [K in keyof CustomerBridge]: (
    ...args: Parameters<CustomerBridge[K]>
  ) => Awaited<ReturnType<CustomerBridge[K]>>
}

// Main only. Reads retain the separate checkout, management and invoice guards.
// The repository validates exact records, canonicalizes fields and checks live
// state (including phone ownership and unsettled invoices) under the writer lock.
export function createCustomerService(db: DatabaseSync, permissions: PermissionService): CustomerService {
  const repository = createCustomerRepository(db)
  const reads = createCustomerReadService(db, permissions)

  function write(
    args: unknown[],
    execute: (context: CustomerWriteContext) => CustomerResult<Customer>
  ): CustomerResult<Customer> {
    const currentManager = () => {
      try {
        return permissions.requirePermission('customers.manage')
      } catch {
        return null
      }
    }
    const actor = currentManager()
    if (!actor || !Number.isSafeInteger(actor.id) || actor.id < 1) {
      return { ok: false, code: 'FORBIDDEN' }
    }
    if (args.length !== 1) return { ok: false, code: 'INVALID_INPUT' }
    const actorId = actor.id
    try {
      return execute({
        actorId,
        // The repository calls this inside BEGIN IMMEDIATE. PermissionService
        // checks the live role and edition. A new login has a new user object.
        reauthorize: () => currentManager() === actor && actor.id === actorId
      })
    } catch {
      return { ok: false, code: 'FAILED' }
    }
  }

  const service: CustomerService = {
    ...reads,
    saveCustomer(...args) {
      return write(args, context => repository.saveCustomer(args[0], context))
    },
    setCustomerActive(...args) {
      return write(args, context => repository.setCustomerActive(args[0], context))
    }
  }
  return Object.freeze(service)
}
