import type { DatabaseSync } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import type { CartSource, SaleCart, SaleResult } from '../../shared/sales'
import type { PermissionService } from './permissionService'
import { createSalesCartRepository } from '../database/salesCartRepository.ts'

export function createSalesCartService(db: DatabaseSync, permissions: PermissionService) {
  const repo = createSalesCartRepository(db)
  function guard<T>(args: unknown[], max: number, cart: SaleCart | undefined, run: () => SaleResult<T>): SaleResult<T> {
    try {
      const actor = permissions.requirePermission('sales.create')
      if (!actor || !Number.isSafeInteger(actor.id) || actor.id < 1 ||
          permissions.requirePermission('products.lookup') !== actor) return {ok:false,code:'FORBIDDEN'}
      if (args.length < (max === 3 ? 2 : 1) || args.length > max || isProxy(cart)) {
        return {ok:false,code:'INVALID_INPUT'}
      }
      const customer = cart && Object.getOwnPropertyDescriptor(cart,'customerId')?.value
      if (customer != null && permissions.requirePermission('customers.lookup') !== actor) {
        return {ok:false,code:'FORBIDDEN'}
      }
      const result = run()
      if (permissions.requirePermission('sales.create') !== actor ||
          permissions.requirePermission('products.lookup') !== actor ||
          (customer != null && permissions.requirePermission('customers.lookup') !== actor)) {
        return {ok:false,code:'FORBIDDEN'}
      }
      return result
    } catch {
      return {ok:false,code:'FORBIDDEN'}
    }
  }
  return Object.freeze({
    resolveProduct(...args: [CartSource]) {
      return guard(args,1,undefined,()=>repo.resolveProduct(...args))
    },
    addItem(...args: [SaleCart, CartSource, string?]) {
      return guard(args,3,args[0],()=>repo.addItem(...args))
    },
    validateCart(...args: [SaleCart]) {
      return guard(args,1,args[0],()=>repo.validateCart(...args))
    }
  })
}
