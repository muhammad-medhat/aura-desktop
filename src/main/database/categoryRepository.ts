import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type {
  CatalogError,
  CatalogFilter,
  CatalogName,
  CatalogResult,
  Category,
  Page,
  SaveCategoryInput,
  SetActiveInput
} from '../../shared/catalog'

// Internal main-process API. The service must authorize categories.manage before use.
class CategoryError extends Error {
  readonly code: CatalogError

  constructor(code: CatalogError) {
    super(code)
    this.code = code
  }
}

function invalid(): never {
  throw new CategoryError('INVALID_INPUT')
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

function names(values: CatalogName): CatalogName {
  fields(values, ['nameAr', 'nameEn'])
  const nameAr = values.nameAr === null ? null : cleanText(values.nameAr) || null
  const nameEn = values.nameEn === null ? null : cleanText(values.nameEn) || null
  if (nameAr !== null) return { nameAr, nameEn }
  if (nameEn !== null) return { nameAr, nameEn }
  return invalid()
}

function decode(row: Record<string, SQLOutputValue>): Category {
  const { id, name_ar: nameAr, name_en: nameEn, is_active: flag } = row
  if (validId(id) && (flag === 0 || flag === 1)) {
    const active = flag === 1
    if (typeof nameAr === 'string' && (nameEn === null || typeof nameEn === 'string')) {
      return { id, nameAr, nameEn, active }
    }
    if (nameAr === null && typeof nameEn === 'string') return { id, nameAr, nameEn, active }
  }
  throw new CategoryError('FAILED')
}

function result<T>(work: () => T): CatalogResult<T> {
  try {
    return { ok: true, data: work() }
  } catch (error) {
    if (error instanceof CategoryError) return { ok: false, code: error.code }
    if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number') {
      const primary = error.errcode & 255
      if (primary === 5 || primary === 6) return { ok: false, code: 'BUSY' }
    }
    return { ok: false, code: 'FAILED' }
  }
}

export function createCategoryRepository(db: DatabaseSync, authorizeWrite?: () => boolean) {
  const columns = 'id, name_ar, name_en, is_active'

  // Own only transactions started here. Keep comparison and mutation under one lock.
  function write(work: () => Category): Category {
    if (db.isTransaction) throw new CategoryError('BUSY')
    db.exec('BEGIN IMMEDIATE')
    try {
      // The lock may have waited. No catalog changes have run yet. Preserve any
      // session-expiry audit event emitted by the main-process permission check.
      if (authorizeWrite && authorizeWrite() !== true) {
        db.exec('COMMIT')
        throw new CategoryError('FORBIDDEN')
      }
      const category = work()
      db.exec('COMMIT')
      return category
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  function read(id: number): Category {
    if (!validId(id)) invalid()
    const row = db.prepare('SELECT ' + columns + ' FROM categories WHERE id = ?').get(id)
    if (!row) throw new CategoryError('NOT_FOUND')
    return decode(row)
  }

  function getCategory(id: number): CatalogResult<Category> {
    return result(() => read(id))
  }

  function listCategories(filter: CatalogFilter = {}): CatalogResult<Page<Category>> {
    return result(() => {
      fields(filter, ['search', 'active', 'limit', 'offset'], [])
      const { search = '', active, limit = 25, offset = 0 } = filter
      if (active !== undefined && typeof active !== 'boolean') invalid()
      if (!validId(limit) || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) invalid()
      const text = cleanText(search)
      // instr treats %, _ and backslashes literally. SQLite lower folds ASCII English.
      const rows = db.prepare(`
        SELECT ${columns} FROM categories
        WHERE (? IS NULL OR is_active = ?)
          AND (? = '' OR instr(name_ar, ?) > 0 OR instr(lower(name_en), lower(?)) > 0)
        ORDER BY coalesce(name_ar, name_en) COLLATE NOCASE, id
        LIMIT ? OFFSET ?
      `)
      const flag = active === undefined ? null : Number(active)
      const page = rows.all(flag, flag, text, text, text, limit + 1, offset)
      return { items: page.slice(0, limit).map(decode), more: page.length > limit }
    })
  }

  function saveCategory(input: SaveCategoryInput): CatalogResult<Category> {
    return result(() => {
      fields(input, ['mode', 'values', 'expected'], ['mode', 'values'])
      if (input.mode === 'edit') {
        const expected = input.expected
        fields(expected, ['id', 'nameAr', 'nameEn', 'active'])
        if (!validId(expected.id) || typeof expected.active !== 'boolean' ||
            (expected.nameAr !== null && typeof expected.nameAr !== 'string') ||
            (expected.nameEn !== null && typeof expected.nameEn !== 'string') ||
            (expected.nameAr === null && expected.nameEn === null)) invalid()
      } else if (input.mode !== 'create' || 'expected' in input) invalid()
      const { nameAr, nameEn } = names(input.values)

      return write(() => {
        const expected = input.mode === 'edit' ? input.expected : null
        if (expected) {
          const current = read(expected.id)
          if (current.nameAr !== expected.nameAr || current.nameEn !== expected.nameEn ||
              current.active !== expected.active) throw new CategoryError('STALE_RECORD')
        }
        // Use the same collations as the unique indexes. Inactive names stay reserved.
        const conflict = db.prepare(`
          SELECT 1 FROM categories
          WHERE (name_ar = ? OR name_en = ?) AND id IS NOT ? LIMIT 1
        `).get(nameAr, nameEn, expected?.id ?? null)
        if (conflict) throw new CategoryError('DUPLICATE_NAME')

        if (expected) {
          const change = db.prepare('UPDATE categories SET name_ar = ?, name_en = ? WHERE id = ?')
            .run(nameAr, nameEn, expected.id)
          if (change.changes !== 1) throw new CategoryError('FAILED')
          return read(expected.id)
        }
        const created = db.prepare('INSERT INTO categories (name_ar, name_en) VALUES (?, ?)')
          .run(nameAr, nameEn)
        if (created.changes !== 1 || !validId(created.lastInsertRowid)) throw new CategoryError('FAILED')
        return read(created.lastInsertRowid)
      })
    })
  }

  function setCategoryActive(input: SetActiveInput): CatalogResult<Category> {
    return result(() => {
      fields(input, ['id', 'active'])
      const { id, active } = input
      if (!validId(id) || typeof active !== 'boolean') invalid()
      return write(() => {
        const current = read(id)
        if (current.active === active) return current
        if (!active && db.prepare(
          'SELECT 1 FROM products WHERE category_id = ? AND is_active = 1 LIMIT 1'
        ).get(id)) throw new CategoryError('IN_USE')
        const change = db.prepare('UPDATE categories SET is_active = ? WHERE id = ?')
          .run(Number(active), id)
        if (change.changes !== 1) throw new CategoryError('FAILED')
        return read(id)
      })
    })
  }

  return Object.freeze({ getCategory, listCategories, saveCategory, setCategoryActive })
}
