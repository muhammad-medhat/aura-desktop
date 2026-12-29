import type { DatabaseSync } from 'node:sqlite'
import type {
  CatalogError, LookupInput, ProductFilter, SaveProductInput,
  CatalogFilter, CatalogResult, SaveCategoryInput, SaveUnitInput, SetActiveInput
} from '../../shared/catalog'
import { createCategoryRepository } from '../database/categoryRepository.ts'
import { createUnitRepository } from '../database/unitRepository.ts'
import { createProductRepository } from '../database/productRepository.ts'
import type { Permission, PermissionService } from './permissionService'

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

// Check the array itself before accessing elements. Sparse, extended or accessor
// arrays are outside the catalog contract, including in an edit snapshot.
function dense(value: unknown): value is unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      value.length < 1 || value.length > 100 || Reflect.ownKeys(value).length !== value.length + 1) return false
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, i)
    if (!d?.enumerable || !('value' in d)) return false
  }
  return true
}

function validateProduct(input: unknown): CatalogError | null {
  if (!record(input, ['mode','values','expected'], true)) return 'INVALID_INPUT'
  const { mode, values, expected } = input
  const names = ['nameAr','nameEn']
  const fields = [...names,'sku','barcode','costMinor','priceMinor','lowStockThresholdScaled']
  if (mode === 'edit') {
    if (!record(expected, [...names,'categoryId','id','active','createdAt','variants']) ||
        !dense(expected.variants)) return 'INVALID_INPUT'
    for (const v of expected.variants) {
      if (!record(v, [...fields,'id','productId','unitId','active','createdAt'])) return 'INVALID_INPUT'
    }
  } else if (mode !== 'create' || Object.hasOwn(input,'expected')) return 'INVALID_INPUT'
  if (!record(values, [...names,'categoryId','kind','variants']) || !dense(values.variants) ||
      (values.kind !== 'simple' && values.kind !== 'variable') ||
      (values.kind === 'simple' && values.variants.length !== 1)) return 'INVALID_INPUT'

  const seen = new Set<string>()
  for (const v of values.variants) {
    if (!record(v, [...fields,'id','unitId','openingQuantityScaled'], true)) return 'INVALID_INPUT'
    const existing = Object.hasOwn(v,'id')
    if (existing && mode !== 'edit') return 'INVALID_INPUT'
    const keys = existing ? [...fields,'id'] : [...fields,'unitId']
    if (!existing && Object.hasOwn(v,'openingQuantityScaled')) keys.push('openingQuantityScaled')
    if (!record(v,keys)) return 'INVALID_INPUT'
    let named = false
    for (const key of names) {
      const name = v[key]
      if (name === null) continue
      if (!label(name) || values.kind === 'simple') return 'INVALID_INPUT'
      const normalized = name.trim().normalize('NFC').toLowerCase()
      if (!normalized) continue
      named = true
      const token = key + ':' + normalized
      if (seen.has(token)) return 'DUPLICATE_NAME'
      seen.add(token)
    }
    if (!named && values.kind === 'variable') return 'INVALID_INPUT'
  }
  // The repository enforces integer amounts, active references, ownership,
  // immutable units, identifier uniqueness and snapshots under the write lock.
  return null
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

  type Repo = ReturnType<typeof createProductRepository>
  // Full variant records include costs, barcodes and thresholds.
  const details: Permission[] = ['products.manage','products.cost','variants.manage',
    'barcodes.manage','inventory.lowStock']
  const writes: Permission[] = [...details,'units.manage','categories.manage','inventory.view']

  function products<T>(
    keys: Permission[], args: unknown[], kind: 'list' | 'read' | 'save' | 'active',
    run: (repo: Repo, actorId: number) => CatalogResult<T>
  ): CatalogResult<T> {
    try {
      const actor = permissions.requirePermission(keys[0])
      if (!actor || !Number.isSafeInteger(actor.id) || actor.id < 1) return {ok:false,code:'FORBIDDEN'}
      const required = [...keys]
      if (kind === 'list' ? args.length > 1 : args.length !== 1) return {ok:false,code:'INVALID_INPUT'}
      if (kind === 'save') {
        const code = validateProduct(args[0])
        if (code) return {ok:false,code}
        const draft = args[0] as SaveProductInput
        if (draft.values.variants.some(v => v.openingQuantityScaled !== undefined &&
            v.openingQuantityScaled !== 0)) required.push('inventory.adjust')
      }
      const check = (): boolean => {
        try { return required.every(key => permissions.requirePermission(key) === actor) }
        catch { return false }
      }
      if (!check()) return {ok:false,code:'FORBIDDEN'}
      const reply = run(createProductRepository(db,check),actor.id)
      if ((kind === 'list' || kind === 'read') && !check()) return {ok:false,code:'FORBIDDEN'}
      return reply
    } catch (e) {
      return {ok:false,code:e instanceof Error && e.message === 'FORBIDDEN' ? 'FORBIDDEN' : 'FAILED'}
    }
  }

  return Object.freeze({
    lookup(...args: [LookupInput]) {
      return products(['products.lookup','sales.create'],args,'read',repo => repo.lookup(args[0]))
    },
    listProducts(...args: [filter?: ProductFilter]) {
      return products(['products.manage'],args,'list',repo => repo.listProducts(args[0]))
    },
    getProduct(...args: [number]) {
      return products(details,args,'read',repo => repo.getProduct(args[0]))
    },
    getVariant(...args: [number]) {
      return products(details,args,'read',repo => repo.getVariant(args[0]))
    },
    getInventoryBalance(...args: [number]) {
      return products(['products.manage','inventory.view','inventory.lowStock'],args,'read',
        repo => repo.getInventoryBalance(args[0]))
    },
    saveProduct(...args: [SaveProductInput]) {
      return products(writes,args,'save',(repo,id) => repo.saveProduct(args[0],id))
    },
    setProductActive(...args: [SetActiveInput]) {
      return products(writes,args,'active',(repo,id) => repo.setProductActive(args[0],id))
    },
    setVariantActive(...args: [SetActiveInput]) {
      return products(writes,args,'active',(repo,id) => repo.setVariantActive(args[0],id))
    },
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
