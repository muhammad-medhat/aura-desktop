import type { DatabaseSync } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import type { InventoryBridge, InventoryResult } from '../../shared/inventory'
import { createInventoryRepository, type InventoryWriteContext } from '../database/inventoryRepository.ts'
import type { PermissionService } from './permissionService'

export type InventoryService = {
  readonly [K in keyof InventoryBridge]: (
    ...args: Parameters<InventoryBridge[K]>
  ) => Awaited<ReturnType<InventoryBridge[K]>>
}

// Main-process only. The repository validates each flat command and its business
// rules. No renderer-supplied context, employee ID or signed movement is accepted.
export function createInventoryService(db: DatabaseSync, permissions: PermissionService): InventoryService {
  const repo = createInventoryRepository(db)

  function guarded<T>(
    kind: 'balances' | 'history' | 'write',
    args: unknown[],
    run: (context: InventoryWriteContext) => InventoryResult<T>
  ): InventoryResult<T> {
    try {
      const actor = permissions.requirePermission('inventory.view')
      if (!actor || !Number.isSafeInteger(actor.id) || actor.id < 1) {
        return { ok: false, code: 'FORBIDDEN' }
      }
      const actorId = actor.id
      // Each login has its own immutable user object. Recheck the same session
      // after reads and, for writes, again after BEGIN IMMEDIATE.
      function reauthorize(): boolean {
        try {
          return permissions.requirePermission('inventory.view') === actor &&
            (kind === 'history' || permissions.requirePermission('inventory.lowStock') === actor) &&
            (kind !== 'write' || permissions.requirePermission('inventory.adjust') === actor) &&
            actor.id === actorId
        } catch {
          return false
        }
      }
      if (!reauthorize()) return { ok: false, code: 'FORBIDDEN' }
      if ((kind === 'balances' ? args.length > 1 : args.length !== 1) || isProxy(args[0])) {
        return { ok: false, code: 'INVALID_INPUT' }
      }
      const result = run({ actorId, reauthorize })
      if (kind !== 'write' && !reauthorize()) return { ok: false, code: 'FORBIDDEN' }
      return result
    } catch (error) {
      return { ok: false, code: error instanceof Error && error.message === 'FORBIDDEN' ? 'FORBIDDEN' : 'FAILED' }
    }
  }

  const service: InventoryService = {
    listBalances(...args) {
      return guarded('balances', args, () => repo.listBalances(args[0]))
    },
    getHistory(...args) {
      return guarded('history', args, () => repo.getHistory(args[0]))
    },
    recordOpening(...args) {
      return guarded('write', args, context => repo.recordOpening(args[0], context))
    },
    receiveStock(...args) {
      return guarded('write', args, context => repo.receiveStock(args[0], context))
    },
    recordDamage(...args) {
      return guarded('write', args, context => repo.recordDamage(args[0], context))
    },
    reconcileCount(...args) {
      return guarded('write', args, context => repo.reconcileCount(args[0], context))
    }
  }
  return Object.freeze(service)
}
