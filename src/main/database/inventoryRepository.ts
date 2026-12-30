import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { Page } from '../../shared/catalog'
import type { BalanceFilter, HistoryFilter, InventoryResult, MovementType, StockBalance, StockMovement } from '../../shared/inventory'
import { isUnitPrecision } from '../../shared/unitQuantity.ts'

const keys = new Set(['categoryId', 'active', 'stock', 'search', 'limit', 'offset'])

function validInteger(value: unknown, minimum = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
}

const historyKeys = new Set(['variantId', 'movementType', 'beforeId', 'limit'])
const movementTypes = {
  opening: true, purchase: true, customer_return: true, sale: true,
  supplier_return: true, damage: true, adjustment: true
} satisfies Record<MovementType, boolean>

function isMovementType(value: unknown): value is MovementType {
  return typeof value === 'string' && Object.hasOwn(movementTypes, value)
}

function decodeMovement(row: Record<string, SQLOutputValue>): StockMovement {
  const { id, variant_id, user_id, movement_type, quantity_change_scaled, notes, created_at } = row
  if (!validInteger(id, 1) || !validInteger(variant_id, 1) || !validInteger(user_id, 1) ||
      !isMovementType(movement_type) || typeof quantity_change_scaled !== 'number' ||
      !Number.isSafeInteger(quantity_change_scaled) || quantity_change_scaled === 0 ||
      (notes !== null && typeof notes !== 'string') || typeof created_at !== 'string') {
    throw new Error('Invalid stock movement')
  }
  return {
    id, variantId: variant_id, userId: user_id, movementType: movement_type,
    quantityChangeScaled: quantity_change_scaled, notes, createdAt: created_at
  }
}

function plainFields(filter: unknown, allowed: ReadonlySet<string>): boolean {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return false
  const proto = Object.getPrototypeOf(filter)
  if (proto !== null && proto !== Object.prototype) return false
  for (const key of Reflect.ownKeys(filter)) {
    const d = Object.getOwnPropertyDescriptor(filter, key)
    if (typeof key !== 'string' || !allowed.has(key) || !d?.enumerable || !('value' in d)) return false
  }
  return true
}

function validFilter(filter: BalanceFilter): boolean {
  if (!plainFields(filter, keys)) return false
  const { categoryId, active, stock, search = '', limit = 25, offset = 0 } = filter
  return (categoryId === undefined || categoryId === null || validInteger(categoryId, 1)) &&
    (active === undefined || typeof active === 'boolean') &&
    (stock === undefined || stock === 'out' || stock === 'low' || stock === 'normal') &&
    validInteger(limit, 1) && limit <= 100 && validInteger(offset) &&
    typeof search === 'string' && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(search) &&
    search.trim().length <= 300 && Array.from(search.trim()).length <= 150
}

// The balance and count token must come from one SQLite snapshot.
const projection = `
  SELECT v.id AS variant_id, p.id AS product_id, p.name_ar AS pa, p.name_en AS pe,
         v.name_ar AS va, v.name_en AS ve, v.sku, v.barcode,
         u.code, u.name_ar, u.name_en, u.decimal_places,
         (p.is_active AND v.is_active AND u.is_active) AS effective_active,
         (p.category_id IS NULL OR c.id IS NOT NULL) AS category_ok,
         b.quantity_scaled, b.low_stock_threshold_scaled, b.is_low_stock,
         (SELECT max(m.id) FROM stock_movements m WHERE m.variant_id=v.id) AS latest
  FROM product_variants v
  JOIN products p ON p.id=v.product_id
  JOIN units u ON u.id=v.unit_id
  LEFT JOIN categories c ON c.id=p.category_id
  JOIN inventory_balances b ON b.variant_id=v.id`

function decode(r: Record<string, SQLOutputValue>): StockBalance {
  const { variant_id, product_id, pa, pe, va, ve, sku, barcode, name_ar, name_en,
    code, decimal_places, quantity_scaled, low_stock_threshold_scaled, latest } = r
  if (r.category_ok !== 1 || !validInteger(variant_id, 1) || !validInteger(product_id, 1) ||
      !validInteger(quantity_scaled) || !validInteger(low_stock_threshold_scaled) ||
      (latest !== null && !validInteger(latest, 1)) || !isUnitPrecision(decimal_places) ||
      typeof name_ar !== 'string' || typeof name_en !== 'string' || typeof code !== 'string' ||
      typeof sku !== 'string' || (barcode !== null && typeof barcode !== 'string') ||
      (pa !== null && typeof pa !== 'string') || (pe !== null && typeof pe !== 'string') ||
      (va !== null && typeof va !== 'string') || (ve !== null && typeof ve !== 'string')) {
    throw new Error('Invalid inventory row')
  }
  if (pa === null && pe === null) throw new Error('Missing product name')
  return {
    variantId: variant_id, productId: product_id,
    productName: pa === null ? { nameAr: null, nameEn: pe! } : { nameAr: pa, nameEn: pe },
    variantName: va === null ? { nameAr: null, nameEn: ve } : { nameAr: va, nameEn: ve },
    sku, barcode, active: r.effective_active === 1,
    unit: { code, nameAr: name_ar, nameEn: name_en, decimalPlaces: decimal_places },
    quantityScaled: quantity_scaled, lowStockThresholdScaled: low_stock_threshold_scaled,
    isLowStock: r.is_low_stock === 1, latestMovementId: latest
  }
}

function read<T>(work: () => InventoryResult<T>): InventoryResult<T> {
  try {
    return work()
  } catch (error) {
    if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' &&
        [5, 6].includes(error.errcode & 255)) return { ok: false, code: 'BUSY' }
    return { ok: false, code: 'FAILED' }
  }
}

// Main only. Inventory service authorization is required before exposing exact quantities.
export function createInventoryRepository(db: DatabaseSync) {
  function getBalance(variantId: number): InventoryResult<StockBalance> {
    return read<StockBalance>(() => {
      if (!validInteger(variantId, 1)) return { ok: false, code: 'INVALID_INPUT' }
      const row = db.prepare(projection + ' WHERE v.id=? AND b.variant_id=?').get(variantId, variantId)
      return row ? { ok: true, data: decode(row) } : { ok: false, code: 'NOT_FOUND' }
    })
  }

  function listBalances(filter: BalanceFilter = {}): InventoryResult<Page<StockBalance>> {
    return read<Page<StockBalance>>(() => {
      if (!validFilter(filter)) return { ok: false, code: 'INVALID_INPUT' }
      const { search = '', categoryId, active, stock, limit = 25, offset = 0 } = filter
      const q = search.trim()
      const clauses: string[] = []
      const args: (number | string | null)[] = []
      if (categoryId !== undefined) {
        clauses.push('p.category_id IS ?')
        args.push(categoryId)
      }
      if (active !== undefined) {
        clauses.push('(p.is_active AND v.is_active AND u.is_active)=?')
        args.push(Number(active))
      }
      if (stock === 'out') clauses.push('b.quantity_scaled=0')
      if (stock === 'low') clauses.push('b.quantity_scaled>0 AND b.is_low_stock=1')
      if (stock === 'normal') clauses.push('b.is_low_stock=0')
      if (q) {
        // instr treats SQL wildcard characters literally. Barcode case and zeros matter.
        clauses.push(`(instr(p.name_ar,?) OR instr(lower(p.name_en),lower(?))
          OR instr(v.name_ar,?) OR instr(lower(v.name_en),lower(?))
          OR instr(lower(v.sku),lower(?)) OR instr(v.barcode,?))`)
        args.push(q, q, q, q, q, q)
      }
      const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''
      const rows = db.prepare(projection + where + `
        ORDER BY coalesce(p.name_ar,p.name_en) COLLATE NOCASE, p.id, v.id
        LIMIT ? OFFSET ?`).all(...args, limit + 1, offset)
      return { ok: true, data: { items: rows.slice(0, limit).map(decode), more: rows.length > limit } }
    })
  }

  // The LEFT JOIN distinguishes a missing variant from an empty history
  // in a single snapshot. Archived variants retain their complete ledger.
  function getHistory(filter: HistoryFilter): InventoryResult<Page<StockMovement>> {
    return read<Page<StockMovement>>(() => {
      if (!plainFields(filter, historyKeys) || !Object.hasOwn(filter, 'variantId')) {
        return { ok: false, code: 'INVALID_INPUT' }
      }
      const { variantId, movementType, beforeId, limit = 25 } = filter
      if (!validInteger(variantId, 1) || !validInteger(limit, 1) || limit > 100 ||
          (beforeId !== undefined && !validInteger(beforeId, 1)) ||
          (movementType !== undefined && !isMovementType(movementType))) {
        return { ok: false, code: 'INVALID_INPUT' }
      }

      const conditions = ['m.variant_id = v.id']
      const args: (number | string)[] = []
      if (beforeId !== undefined) {
        conditions.push('m.id < ?')
        args.push(beforeId)
      }
      if (movementType !== undefined) {
        conditions.push('m.movement_type = ?')
        args.push(movementType)
      }
      // Ledger IDs reflect posting order even when timestamps tie.
      const rows = db.prepare(`
        SELECT m.id, m.variant_id, m.user_id, m.movement_type,
               m.quantity_change_scaled, m.notes, m.created_at
        FROM product_variants v
        LEFT JOIN stock_movements m ON ${conditions.join(' AND ')}
        WHERE v.id = ?
        ORDER BY m.id DESC LIMIT ?`).all(...args, variantId, limit + 1)
      if (!rows.length) return { ok: false, code: 'NOT_FOUND' }
      const items = rows[0].id === null ? [] : rows.slice(0, limit).map(decodeMovement)
      return { ok: true, data: { items, more: rows.length > limit } }
    })
  }

  return Object.freeze({ listBalances, getBalance, getHistory })
}
