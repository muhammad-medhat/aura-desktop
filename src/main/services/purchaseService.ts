import type { DatabaseSync } from 'node:sqlite'
import type { PurchaseBridge, PurchaseResult } from '../../shared/purchases'
import { createPurchaseRepository } from '../database/purchaseRepository.ts'
import type { PermissionService } from './permissionService'

export type PurchaseService = {
  readonly [K in keyof PurchaseBridge]: (
    ...args: Parameters<PurchaseBridge[K]>
  ) => Awaited<ReturnType<PurchaseBridge[K]>>
}

// Capture a fresh session for every operation. Never cache a grant across calls.
export function createPurchaseService(db: DatabaseSync, permissions: PermissionService): PurchaseService {
  function execute<T>(run: (repo: PurchaseService) => PurchaseResult<T>): PurchaseResult<T> {
    let repo: PurchaseService
    try {
      const actor = permissions.requirePermission('purchases.manage')
      const { id, role } = actor
      if (!Number.isSafeInteger(id) || id < 1 || (role !== 'admin' && role !== 'manager')) {
        return { ok: false, code: 'FORBIDDEN' }
      }

      // All supplier, balance and cost checks must resolve to this exact login,
      // including checks under the writer lock and before returning financial data.
      repo = createPurchaseRepository(db, {
        requirePermission(key) {
          const current = permissions.requirePermission(key)
          if (current !== actor || current.id !== id || current.role !== role) {
            throw new Error('FORBIDDEN')
          }
          return current
        }
      })
    } catch {
      return { ok: false, code: 'FORBIDDEN' }
    }

    // Forward the original argument count. The repository validates plain data
    // and live prices, identities and balances inside its own transaction.
    try {
      return run(repo)
    } catch {
      return { ok: false, code: 'FAILED' }
    }
  }

  const service: PurchaseService = {
    resolveVariant(...args) { return execute(repo => repo.resolveVariant(...args)) },
    addPurchaseItem(...args) { return execute(repo => repo.addPurchaseItem(...args)) },
    validateDraft(...args) { return execute(repo => repo.validateDraft(...args)) },
    quotePurchase(...args) { return execute(repo => repo.quotePurchase(...args)) },
    postPurchase(...args) { return execute(repo => repo.postPurchase(...args)) },
    payPurchase(...args) { return execute(repo => repo.payPurchase(...args)) },
    getPurchase(...args) { return execute(repo => repo.getPurchase(...args)) },
    listPurchases(...args) { return execute(repo => repo.listPurchases(...args)) },
    listPurchasePayments(...args) { return execute(repo => repo.listPurchasePayments(...args)) }
  }
  return Object.freeze(service)
}
