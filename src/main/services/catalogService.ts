import type { DatabaseSync } from 'node:sqlite'
import type {
  CatalogFilter, CatalogResult, SaveCategoryInput, SaveUnitInput, SetActiveInput
} from '../../shared/catalog'
import { createCategoryRepository } from '../database/categoryRepository.ts'
import { createUnitRepository } from '../database/unitRepository.ts'
import type { PermissionService } from './permissionService'

type ManagementKey = 'categories.manage' | 'units.manage'
type Commands = {
  listCategories: [filter?: CatalogFilter]
  getCategory: [id: number]
  saveCategory: [input: SaveCategoryInput]
  setCategoryActive: [input: SetActiveInput]
  listUnits: [filter?: CatalogFilter]
  getUnit: [id: number]
  getUnitByCode: [code: string]
  saveUnit: [input: SaveUnitInput]
  setUnitActive: [input: SetActiveInput]
}

// Only plain, shallow request records. Reject hidden fields, accessor properties,
// nested payloads outside the expected shape and caller-supplied authority.
function record(value: unknown, keys: string[], optional = false): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  const own = Reflect.ownKeys(value)
  return (optional || own.length === keys.length) && own.every(key => {
    const d = Object.getOwnPropertyDescriptor(value, key)
    return typeof key === 'string' && keys.includes(key) && d?.enumerable === true && 'value' in d
  })
}

function label(value: unknown): value is string {
  // Reject direction overrides and invisible-only labels without excluding Arabic text.
  return typeof value === 'string' && !/[\u202a-\u202e\u2066-\u2069]/u.test(value) &&
    (value.trim() === '' || /[^\s\p{Cf}]/u.test(value))
}

function validateSave(value: unknown, unit: boolean): 'INVALID_INPUT' | 'INVALID_PRECISION' | null {
  if (!record(value, ['mode', 'values', 'expected'], true)) return 'INVALID_INPUT'
  const { mode, values, expected } = value
  const names = ['nameAr', 'nameEn']
  if (mode === 'edit') {
    const keys = unit ? [...names, 'code', 'decimalPlaces'] : names
    if (!record(expected, [...keys, 'id', 'active'])) return 'INVALID_INPUT'
  } else if (mode !== 'create' || Object.hasOwn(value, 'expected')) return 'INVALID_INPUT'

  if (unit && mode === 'edit' && record(values, [...names, 'decimalPlaces'])) {
    return 'INVALID_PRECISION'
  }
  if (!record(values, unit && mode === 'create' ? [...names, 'code', 'decimalPlaces'] : names)) {
    return 'INVALID_INPUT'
  }
  const { nameAr, nameEn } = values
  if (unit) {
    return label(nameAr) && label(nameEn) && nameAr.trim() && nameEn.trim() ? null : 'INVALID_INPUT'
  }
  if ((nameAr !== null && !label(nameAr)) || (nameEn !== null && !label(nameEn))) {
    return 'INVALID_INPUT'
  }
  return nameAr?.trim() || nameEn?.trim() ? null : 'INVALID_INPUT'
}

// Main only. PermissionService reads the live session, role and edition feature
// on every call. IPC will separately validate the sender and expose only bridge methods.
export function createCatalogService(db: DatabaseSync, permissions: PermissionService) {
  function guarded<T>(
    key: ManagementKey,
    args: unknown[],
    kind: 'list' | 'get' | 'active' | 'save',
    run: (check: () => boolean) => CatalogResult<T>
  ): CatalogResult<T> {
    try {
      const actor = permissions.requirePermission(key)
      if (!actor) return { ok: false, code: 'FORBIDDEN' }
      const check = (): boolean => {
        try {
          // Each authenticated session owns a distinct immutable user object.
          return permissions.requirePermission(key) === actor
        } catch {
          return false
        }
      }
      const input = args[0]
      if (kind === 'list' ? args.length > 1 : args.length !== 1) {
        return { ok: false, code: 'INVALID_INPUT' }
      }
      if ((kind === 'list' && input !== undefined &&
            !record(input, ['active', 'limit', 'offset', 'search'], true)) ||
          (kind === 'active' && !record(input, ['id', 'active']))) {
        return { ok: false, code: 'INVALID_INPUT' }
      }
      if (kind === 'save') {
        const code = validateSave(input, key === 'units.manage')
        if (code) return { ok: false, code }
      }
      // Repositories enforce field limits, precision, references, conflicts and
      // stale snapshots. Writes call check under BEGIN IMMEDIATE before mutation.
      const reply = run(check)
      if ((kind === 'get' || kind === 'list') && !check()) {
        return { ok: false, code: 'FORBIDDEN' }
      }
      return reply
    } catch (error) {
      return { ok: false, code: error instanceof Error && error.message === 'FORBIDDEN'
        ? 'FORBIDDEN' : 'FAILED' }
    }
  }

  return Object.freeze({
    listCategories(...args: Commands['listCategories']) {
      return guarded('categories.manage', args, 'list', check =>
        createCategoryRepository(db, check).listCategories(...args))
    },
    getCategory(...args: Commands['getCategory']) {
      return guarded('categories.manage', args, 'get', check =>
        createCategoryRepository(db, check).getCategory(...args))
    },
    saveCategory(...args: Commands['saveCategory']) {
      return guarded('categories.manage', args, 'save', check =>
        createCategoryRepository(db, check).saveCategory(...args))
    },
    setCategoryActive(...args: Commands['setCategoryActive']) {
      return guarded('categories.manage', args, 'active', check =>
        createCategoryRepository(db, check).setCategoryActive(...args))
    },
    listUnits(...args: Commands['listUnits']) {
      return guarded('units.manage', args, 'list', check =>
        createUnitRepository(db, check).listUnits(...args))
    },
    getUnit(...args: Commands['getUnit']) {
      return guarded('units.manage', args, 'get', check =>
        createUnitRepository(db, check).getUnit(...args))
    },
    getUnitByCode(...args: Commands['getUnitByCode']) {
      return guarded('units.manage', args, 'get', check =>
        createUnitRepository(db, check).getUnitByCode(...args))
    },
    saveUnit(...args: Commands['saveUnit']) {
      return guarded('units.manage', args, 'save', check =>
        createUnitRepository(db, check).saveUnit(...args))
    },
    setUnitActive(...args: Commands['setUnitActive']) {
      return guarded('units.manage', args, 'active', check =>
        createUnitRepository(db, check).setUnitActive(...args))
    }
  })
}

export type CatalogService = ReturnType<typeof createCatalogService>
