import type { DatabaseSync } from 'node:sqlite'
import type { SupplierBridge, SupplierResult } from '../../shared/suppliers'
import { createSupplierRepository } from '../database/supplierRepository.ts'
import type { Permission, PermissionService } from './permissionService'

export type SupplierService = {
  readonly [K in keyof SupplierBridge]: (
    ...args: Parameters<SupplierBridge[K]>
  ) => Awaited<ReturnType<SupplierBridge[K]>>
}

// Every operation requires suppliers.manage. Additional grants are checked
// before validating input or testing whether an account exists.
const additional = {
  saveSupplier: [],
  getSupplier: [],
  listSuppliers: [],
  setSupplierActive: ['suppliers.balances'],
  getSupplierBalance: ['suppliers.balances'],
  getSupplierPurchases: ['suppliers.balances', 'purchases.manage'],
  lookupSuppliers: ['purchases.manage']
} as const satisfies Record<keyof SupplierService, readonly Permission[]>

// Main process only. Bind each operation to one session, including all checks
// performed by the repository under the write lock and before releasing reads.
export function createSupplierService(db: DatabaseSync, permissions: PermissionService): SupplierService {
  function execute<T>(
    method: keyof SupplierService,
    args: unknown[],
    run: (repo: SupplierService) => SupplierResult<T>
  ): SupplierResult<T> {
    let repo: SupplierService
    try {
      const actor = permissions.requirePermission('suppliers.manage')
      const { id, role } = actor
      if (!Number.isSafeInteger(id) || id < 1 || (role !== 'admin' && role !== 'manager')) {
        return { ok: false, code: 'FORBIDDEN' }
      }
      function requirePermission(key: Permission) {
        const current = permissions.requirePermission(key)
        if (current !== actor || current.id !== id || current.role !== role) throw Error('FORBIDDEN')
        return current
      }
      for (const key of additional[method]) requirePermission(key)
      if (method === 'listSuppliers' ? args.length > 1 : args.length !== 1) {
        return { ok: false, code: 'INVALID_INPUT' }
      }
      repo = createSupplierRepository(db, { requirePermission })
    } catch {
      return { ok: false, code: 'FORBIDDEN' }
    }

    // Keep exact-record validation, normalization and live conflict checks
    // together in the repository. Never reauthorize after a committed write.
    try {
      return run(repo)
    } catch {
      return { ok: false, code: 'FAILED' }
    }
  }

  const service: SupplierService = {
    saveSupplier(...args) {
      return execute('saveSupplier', args, repo => repo.saveSupplier(...args))
    },
    getSupplier(...args) {
      return execute('getSupplier', args, repo => repo.getSupplier(...args))
    },
    listSuppliers(...args) {
      return execute('listSuppliers', args, repo => repo.listSuppliers(...args))
    },
    setSupplierActive(...args) {
      return execute('setSupplierActive', args, repo => repo.setSupplierActive(...args))
    },
    getSupplierBalance(...args) {
      return execute('getSupplierBalance', args, repo => repo.getSupplierBalance(...args))
    },
    getSupplierPurchases(...args) {
      return execute('getSupplierPurchases', args, repo => repo.getSupplierPurchases(...args))
    },
    lookupSuppliers(...args) {
      const result = execute('lookupSuppliers', args, repo => repo.lookupSuppliers(...args))
      if (!result.ok) return result
      const { items, more } = result.data
      return { ok: true, data: {
        items: items.map(({ id, name, phoneLast4 }) => ({ id, name, phoneLast4 })),
        more
      } }
    }
  }
  return Object.freeze(service)
}
