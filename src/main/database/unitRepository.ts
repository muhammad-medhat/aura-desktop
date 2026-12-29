import { isUnitPrecision } from '../../shared/unitQuantity.ts'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type {
  CatalogError,
  CatalogFilter,
  CatalogResult,
  MeasurementUnit,
  Page,
  SaveUnitInput,
  SetActiveInput
} from '../../shared/catalog'

// Internal main-process API. The service must authorize units.manage before use.
class UnitError extends Error {
  readonly code: CatalogError

  constructor(code: CatalogError) {
    super(code)
    this.code = code
  }
}

function invalid(): never {
  throw new UnitError('INVALID_INPUT')
}

function fields(value: unknown, allowed: string[], required = allowed): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some(key => !allowed.includes(key)) ||
      required.some(key => !Object.prototype.hasOwnProperty.call(value, key))) invalid()
}

function validId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0
}

function cleanText(value: unknown): string {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(value)) invalid()
  const text = value.trim()
  if (text.length > 300 || Array.from(text).length > 150) invalid()
  return text
}

function result<T>(work: () => T): CatalogResult<T> {
  try {
    return { ok: true, data: work() }
  } catch (error) {
    if (error instanceof UnitError) return { ok: false, code: error.code }
    if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number') {
      const primary = error.errcode & 255
      if (primary === 5 || primary === 6) return { ok: false, code: 'BUSY' }
    }
    return { ok: false, code: 'FAILED' }
  }
}

export function createUnitRepository(db: DatabaseSync, authorizeWrite?: () => boolean) {
  const columns = 'id, code, name_ar, name_en, decimal_places, is_active'

  // Own only transactions started here. Keep comparison and mutation under one lock.
  function write(work: () => MeasurementUnit): MeasurementUnit {
    if (db.isTransaction) throw new UnitError('BUSY')
    db.exec('BEGIN IMMEDIATE')
    try {
      // The lock may have waited. No catalog changes have run yet. Preserve any
      // session-expiry audit event emitted by the main-process permission check.
      if (authorizeWrite && authorizeWrite() !== true) {
        db.exec('COMMIT')
        throw new UnitError('FORBIDDEN')
      }
      const unit = work()
      db.exec('COMMIT')
      return unit
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  function decode(row: Record<string, SQLOutputValue>): MeasurementUnit {
    const { id, code, name_ar: nameAr, name_en: nameEn, decimal_places: decimalPlaces, is_active } = row
    if (!validId(id) || typeof code !== 'string' || typeof nameAr !== 'string' ||
        typeof nameEn !== 'string' || !isUnitPrecision(decimalPlaces) ||
        (is_active !== 0 && is_active !== 1)) throw new UnitError('FAILED')
    return { id, code, nameAr, nameEn, decimalPlaces, active: is_active === 1 }
  }

  function read(id: number): MeasurementUnit {
    if (!validId(id)) invalid()
    const row = db.prepare('SELECT ' + columns + ' FROM units WHERE id = ?').get(id)
    if (!row) throw new UnitError('NOT_FOUND')
    return decode(row)
  }

  function getUnit(id: number): CatalogResult<MeasurementUnit> {
    return result(() => read(id))
  }

  function getUnitByCode(code: string): CatalogResult<MeasurementUnit> {
    return result(() => {
      const key = cleanText(code)
      if (!key) invalid()
      const row = db.prepare('SELECT ' + columns + ' FROM units WHERE code = ?').get(key)
      if (!row) throw new UnitError('NOT_FOUND')
      return decode(row)
    })
  }

  function listUnits(filter: CatalogFilter = {}): CatalogResult<Page<MeasurementUnit>> {
    return result(() => {
      fields(filter, ['search', 'active', 'limit', 'offset'], [])
      const { search = '', active, limit = 25, offset = 0 } = filter
      if (active !== undefined && typeof active !== 'boolean') invalid()
      if (!validId(limit) || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) invalid()
      const text = cleanText(search)
      const flag = active === undefined ? null : Number(active)
      const rows = db.prepare(`
        SELECT ${columns} FROM units
        WHERE (? IS NULL OR is_active = ?)
          AND (instr(lower(code), lower(?)) > 0 OR instr(name_ar, ?) > 0
            OR instr(lower(name_en), lower(?)) > 0)
        ORDER BY code COLLATE NOCASE, id
        LIMIT ? OFFSET ?
      `).all(flag, flag, text, text, text, limit + 1, offset)
      return { items: rows.slice(0, limit).map(decode), more: rows.length > limit }
    })
  }

  function saveUnit(input: SaveUnitInput): CatalogResult<MeasurementUnit> {
    return result(() => {
      fields(input, ['mode', 'values', 'expected'], ['mode', 'values'])
      if (input.mode === 'create') {
        if ('expected' in input) invalid()
        fields(input.values, ['code', 'decimalPlaces', 'nameAr', 'nameEn'])
      } else if (input.mode === 'edit') {
        fields(input.expected, ['id', 'code', 'decimalPlaces', 'nameAr', 'nameEn', 'active'])
        const old = input.expected
        if (!validId(old.id) || typeof old.active !== 'boolean' || !isUnitPrecision(old.decimalPlaces) ||
            typeof old.nameAr !== 'string' || typeof old.nameEn !== 'string' ||
            typeof old.code !== 'string') invalid()
        // The contract permits only name changes. Unit identity and scale are permanent.
        if (input.values && Object.prototype.hasOwnProperty.call(input.values, 'decimalPlaces')) {
          throw new UnitError('INVALID_PRECISION')
        }
        fields(input.values, ['nameAr', 'nameEn'])
      } else invalid()

      const nameAr = cleanText(input.values.nameAr)
      const nameEn = cleanText(input.values.nameEn)
      if (!nameAr || !nameEn) invalid()

      if (input.mode === 'create') {
        const code = cleanText(input.values.code)
        // Short identifiers support Arabic and ASCII letters and decimal digits.
        // Require alphanumeric ends. Keep case for display, use SQLite NOCASE for uniqueness.
        if (!/^[A-Za-z0-9ء-غف-ي٠-٩](?:[A-Za-z0-9ء-غف-ي٠-٩._-]{0,22}[A-Za-z0-9ء-غف-ي٠-٩])?$/.test(code)) invalid()
        const places = input.values.decimalPlaces
        if (!isUnitPrecision(places)) throw new UnitError('INVALID_PRECISION')
        return write(() => {
          if (db.prepare('SELECT 1 FROM units WHERE code = ?').get(code)) {
            throw new UnitError('DUPLICATE_UNIT_CODE')
          }
          const inserted = db.prepare(`
            INSERT INTO units(code, name_ar, name_en, decimal_places) VALUES (?, ?, ?, ?)
          `).run(code, nameAr, nameEn, places)
          if (inserted.changes !== 1 || !validId(inserted.lastInsertRowid)) throw new UnitError('FAILED')
          return read(inserted.lastInsertRowid)
        })
      }

      const old = input.expected
      return write(() => {
        const current = read(old.id)
        if (current.code !== old.code || current.nameAr !== old.nameAr || current.nameEn !== old.nameEn ||
            current.decimalPlaces !== old.decimalPlaces || current.active !== old.active) {
          throw new UnitError('STALE_RECORD')
        }
        const change = db.prepare('UPDATE units SET name_ar = ?, name_en = ? WHERE id = ?')
          .run(nameAr, nameEn, old.id)
        if (change.changes !== 1) throw new UnitError('FAILED')
        return read(old.id)
      })
    })
  }

  function setUnitActive(input: SetActiveInput): CatalogResult<MeasurementUnit> {
    return result(() => {
      fields(input, ['id', 'active'])
      const { id, active } = input
      if (!validId(id) || typeof active !== 'boolean') invalid()
      return write(() => {
        const unit = read(id)
        if (unit.active === active) return unit
        if (!active) {
          const isDefault = db.prepare(`
            SELECT 1 FROM settings WHERE key = 'inventory.default_unit_code'
              AND trim(value) = ? COLLATE NOCASE
          `).get(unit.code)
          const inUse = db.prepare(`
            SELECT 1 FROM product_variants WHERE unit_id = ? AND is_active = 1 LIMIT 1
          `).get(id)
          if (isDefault || inUse) throw new UnitError('IN_USE')
        }
        const changed = db.prepare('UPDATE units SET is_active = ? WHERE id = ?').run(Number(active), id)
        if (changed.changes !== 1) throw new UnitError('FAILED')
        return read(id)
      })
    })
  }

  return Object.freeze({ getUnit, getUnitByCode, listUnits, saveUnit, setUnitActive })
}
