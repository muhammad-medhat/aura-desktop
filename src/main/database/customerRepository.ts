import { createCustomerReads } from './customerReads.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { Customer, CustomerResult, SaveCustomerInput } from '../../shared/customers'
import { normalizeCustomerPhone } from './customerPhone.ts'

export interface CustomerWriteContext {
  readonly actorId: number
  readonly reauthorize: () => boolean
}

function exact(input: unknown, keys: string[]): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const proto = Object.getPrototypeOf(input)
  if (proto !== null && proto !== Object.prototype) return false
  return Reflect.ownKeys(input).length === keys.length && keys.every(key => {
    const d = Object.getOwnPropertyDescriptor(input, key)
    return d?.enumerable && 'value' in d
  })
}

function clean(raw: unknown, max: number): string | null | undefined {
  if (raw === null) return null
  if (typeof raw !== 'string' || /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(raw)) return undefined
  const text = raw.trim()
  if (!text) return null
  if (text.length > max * 2 || Array.from(text).length > max || !/[^\s\p{C}\p{M}]/u.test(text)) return undefined
  return text
}

type Registration = Extract<SaveCustomerInput, { mode: 'create' }>

// Trusted main-process context only. The service owns session and edition checks.
export function createCustomerRepository(db: DatabaseSync) {
  function saveCustomer(input: Registration, context: CustomerWriteContext): CustomerResult<Customer> {
    try {
      const actorId = context?.actorId
      if (!Number.isSafeInteger(actorId) || actorId < 1 || typeof context.reauthorize !== 'function') {
        return { ok:false, code:'FORBIDDEN' }
      }
      if (!exact(input, ['mode','values']) || input.mode !== 'create' ||
          !exact(input.values, ['name','phone','address','notes'])) {
        return { ok:false, code:'INVALID_INPUT' }
      }
      const name = clean(input.values.name, 150)
      const address = clean(input.values.address, 300)
      const notes = clean(input.values.notes, 1000)
      const phone = normalizeCustomerPhone(input.values.phone)
      if (!name || address === undefined || notes === undefined) return { ok:false, code:'INVALID_INPUT' }
      if (phone === undefined) return { ok:false, code:'INVALID_PHONE' }
      if (db.isTransaction) return { ok:false, code:'BUSY' }
      db.exec('BEGIN IMMEDIATE')
      try {
        if (context.reauthorize() !== true) {
          db.exec('COMMIT') // Preserve session invalidation audit entries.
          return { ok:false, code:'FORBIDDEN' }
        }
        if (!db.isTransaction) return { ok:false, code:'FAILED' }
        if (!db.prepare(`SELECT 1 FROM users u JOIN roles r ON u.role_id=r.id
            WHERE u.id=? AND u.is_active=1 AND u.must_change_password=0
            AND r.code IN ('admin','manager')`).get(actorId)) return { ok:false, code:'FORBIDDEN' }
        const row = db.prepare(`INSERT INTO customers(name,phone,address,notes)
          VALUES(?,?,?,?) ON CONFLICT(phone) WHERE phone IS NOT NULL DO NOTHING
          RETURNING id,created_at`).get(name, phone, address, notes)
        if (!row) {
          if (phone && db.prepare('SELECT 1 FROM customers WHERE phone=?').get(phone)) {
            return { ok:false, code:'DUPLICATE_PHONE' }
          }
          return { ok:false, code:'FAILED' }
        }
        const { id, created_at: createdAt } = row
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof createdAt !== 'string') {
          return { ok:false, code:'FAILED' }
        }
        db.exec('COMMIT')
        return { ok:true, data:{ id, name, phone, address, notes, active:true, createdAt } }
      } finally {
        if (db.isTransaction) {
          try { db.exec('ROLLBACK') } catch (error) { db.close(); throw error }
        }
      }
    } catch (error) {
      if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' &&
          [5,6].includes(error.errcode & 255)) return { ok:false, code:'BUSY' }
      return { ok:false, code:'FAILED' }
    }
  }
  return Object.freeze({ saveCustomer, ...createCustomerReads(db) })
}
