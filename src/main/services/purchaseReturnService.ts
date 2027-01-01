import type { DatabaseSync } from 'node:sqlite'
import type { PurchaseResult } from '../../shared/purchases'
import { createPurchaseReturnRepository } from '../database/purchaseRepository.ts'
import type { PermissionService } from './permissionService'

export type PurchaseReturnService = ReturnType<typeof createPurchaseReturnRepository>

// Each request is bound to one login, including rechecks under the writer
// lock, immediately before commit, and after the read snapshot is closed.
export function createPurchaseReturnService(
  db: DatabaseSync, permissions: Pick<PermissionService, 'requirePermission'>
): PurchaseReturnService {
  function execute<T>(run: (repo: PurchaseReturnService) => PurchaseResult<T>): PurchaseResult<T> {
    let repo: PurchaseReturnService
    try {
      const actor = permissions.requirePermission('purchases.return')
      const {id,role} = actor
      if (!Number.isSafeInteger(id) || id < 1 || (role !== 'admin' && role !== 'manager')) {
        return {ok:false,code:'FORBIDDEN'}
      }
      repo = createPurchaseReturnRepository(db,{
        requirePermission(key) {
          const current = permissions.requirePermission(key)
          if (current !== actor || current.id !== id || current.role !== role) {
            throw new Error('FORBIDDEN')
          }
          return current
        }
      })
    } catch {
      return {ok:false,code:'FORBIDDEN'}
    }
    try {
      return run(repo)
    } catch {
      return {ok:false,code:'FAILED'}
    }
  }

  // Keep strict request validation and quantity conversion inside the same
  // transaction as invoice verification. Forward extra arguments for rejection.
  const service: PurchaseReturnService = {
    lookup(...args) { return execute(r => r.lookup(...args)) },
    search(...args) { return execute(r => r.search(...args)) },
    quote(...args) { return execute(r => r.quote(...args)) },
    post(...args) { return execute(r => r.post(...args)) },
    receive(...args) { return execute(r => r.receive(...args)) },
    history(...args) { return execute(r => r.history(...args)) },
    detail(...args) { return execute(r => r.detail(...args)) }
  }
  return Object.freeze(service)
}
