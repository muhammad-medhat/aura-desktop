import { postSale } from '../database/salesPayments.ts'
import type { PostSaleInput } from '../../shared/sales'
import type { DatabaseSync } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import type { CartSource, SaleCart, SaleResult } from '../../shared/sales'
import type { PermissionService } from './permissionService'
import { createSalesCartRepository } from '../database/salesCartRepository.ts'

export function createSalesCartService(db: DatabaseSync, permissions: PermissionService) {
  const repo = createSalesCartRepository(db)
  function guard<T>(args: unknown[], max: number, cart: SaleCart | undefined, run: (allowDiscount: boolean) => SaleResult<T>): SaleResult<T> {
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
      const allowed = !!cart && (actor.role === 'admin' || actor.role === 'manager') &&
        permissions.requirePermission('sales.discount') === actor
      const result = run(allowed)
      if (permissions.requirePermission('sales.create') !== actor ||
          permissions.requirePermission('products.lookup') !== actor ||
          (allowed && permissions.requirePermission('sales.discount') !== actor) ||
          (customer != null && permissions.requirePermission('customers.lookup') !== actor)) {
        return {ok:false,code:'FORBIDDEN'}
      }
      return result
    } catch {
      return {ok:false,code:'FORBIDDEN'}
    }
  }
  return Object.freeze({
    postSale(...args: [PostSaleInput]) {
      if (args.length !== 1) return {ok:false,code:"INVALID_INPUT"} as const
      return postSale(db,permissions,args[0])
    },
    resolveProduct(...args: [CartSource]) {
      return guard(args,1,undefined,()=>repo.resolveProduct(...args))
    },
    addItem(...args: [SaleCart, CartSource, string?]) {
      return guard(args,3,args[0],allowed=>repo.addItem(args[0],args[1],args[2],allowed))
    },
    validateCart(...args: [SaleCart]) {
      return guard(args,1,args[0],allowed=>repo.validateCart(args[0],allowed))
    },
    checkStock(...args: [SaleCart]) {
      return guard(args,1,args[0],allowed=>repo.checkStock(args[0],allowed))
    },
    quoteSale(...args: [SaleCart]) {
      return guard(args,1,args[0],allowed=>repo.quoteSale(args[0],allowed))
    }
  })
}
