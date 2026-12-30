import { createCustomerReads } from './customerReads.ts'
import { isProxy } from 'node:util/types'
import type { DatabaseSync } from 'node:sqlite'
import type { Customer, CustomerResult, SaveCustomerInput, SetCustomerActiveInput } from '../../shared/customers'
import { normalizeCustomerPhone } from './customerPhone.ts'

export interface CustomerWriteContext {
  readonly actorId: number
  readonly reauthorize: () => boolean
}

function exact(input: unknown, keys: string[]): boolean {
  if (!input || typeof input !== 'object' || isProxy(input) || Array.isArray(input)) return false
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

const profileKeys = ['name','phone','address','notes']
const snapshotKeys = ['id','name','phone','address','notes','active','createdAt'] as const

function validSnapshot(value: Customer): boolean {
  return exact(value, [...snapshotKeys]) &&
    Number.isSafeInteger(value.id) && value.id > 0 &&
    typeof value.active === 'boolean' && typeof value.createdAt === 'string' &&
    typeof value.name === 'string' &&
    [value.phone,value.address,value.notes].every(v => v === null || typeof v === 'string')
}

// Trusted main-process context only. The service owns session and edition checks.
export function createCustomerRepository(db: DatabaseSync) {
  const reads = createCustomerReads(db)

  function write(
    context: CustomerWriteContext,
    expected: Customer | null,
    apply: () => CustomerResult<Customer>
  ): CustomerResult<Customer> {
    try {
      const actorId = context?.actorId
      if (!Number.isSafeInteger(actorId) || actorId < 1 || typeof context.reauthorize !== 'function') {
        return { ok:false, code:'FORBIDDEN' }
      }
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
        // BEGIN IMMEDIATE keeps the snapshot comparison and update together.
        if (expected) {
          const current = reads.getCustomer(expected.id)
          if (!current.ok) return current
          if (snapshotKeys.some(key => current.data[key] !== expected[key])) {
            return { ok:false, code:'STALE_RECORD' }
          }
        }
        const result = apply()
        if (result.ok) db.exec('COMMIT')
        return result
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

  function saveCustomer(input: SaveCustomerInput, context: CustomerWriteContext): CustomerResult<Customer> {
    if (!(exact(input, ['mode','values']) && input.mode === 'create') &&
        !(exact(input, ['mode','values','expected']) && input.mode === 'edit' && validSnapshot(input.expected))) {
      return { ok:false, code:'INVALID_INPUT' }
    }
    const expected = input.mode === 'edit' ? { ...input.expected } : null
    if (!exact(input.values, profileKeys)) {
      return { ok:false, code:'INVALID_INPUT' }
    }
    const name = clean(input.values.name, 150)
    const address = clean(input.values.address, 300)
    const notes = clean(input.values.notes, 1000)
    const phone = normalizeCustomerPhone(input.values.phone)
    if (!name || address === undefined || notes === undefined) return { ok:false, code:'INVALID_INPUT' }
    if (phone === undefined) return { ok:false, code:'INVALID_PHONE' }
    return write(context, expected, () => {
      if (expected && !expected.active) return { ok:false, code:'INACTIVE' }
      // Archived customers still own their numbers. Schema 16 also enforces uniqueness.
      if (phone && db.prepare('SELECT 1 FROM customers WHERE phone=? AND id IS NOT ?')
        .get(phone, expected?.id ?? null)) return { ok:false, code:'DUPLICATE_PHONE' }

      const row = expected
        ? db.prepare(`UPDATE customers SET name=?,phone=?,address=?,notes=?
            WHERE id=? AND is_active=1 RETURNING id`).get(name, phone, address, notes, expected.id)
        : db.prepare(`INSERT INTO customers(name,phone,address,notes)
            VALUES(?,?,?,?) RETURNING id`).get(name, phone, address, notes)
      if (!row || typeof row.id !== 'number' || !Number.isSafeInteger(row.id) || row.id < 1) {
        return { ok:false, code:'FAILED' }
      }
      const saved = reads.getCustomer(row.id)
      if (!saved.ok || !saved.data.active || saved.data.name !== name || saved.data.phone !== phone ||
          saved.data.address !== address || saved.data.notes !== notes ||
          (expected && (saved.data.id !== expected.id || saved.data.createdAt !== expected.createdAt))) {
        return { ok:false, code:'FAILED' }
      }
      return saved
    })
  }

  function setCustomerActive(input: SetCustomerActiveInput, context: CustomerWriteContext): CustomerResult<Customer> {
    if (!exact(input, ['expected','active']) || typeof input.active !== 'boolean' ||
        !validSnapshot(input.expected)) return { ok:false, code:'INVALID_INPUT' }
    const expected = { ...input.expected }
    const { active } = input
    return write(context, expected, () => {
      if (expected.active === active) return { ok:true, data:expected }
      if (active) {
        const { phone } = expected
        if (normalizeCustomerPhone(phone) !== phone) return { ok:false, code:'INVALID_PHONE' }
        if (phone && db.prepare('SELECT 1 FROM customers WHERE phone=? AND id<>?').get(phone, expected.id)) {
          return { ok:false, code:'DUPLICATE_PHONE' }
        }
      } else {
        // A refund on one invoice must never cancel an unpaid amount on another.
        const open = db.prepare(`SELECT 1 FROM sale_balances
          WHERE customer_id=? AND balance_minor<>0 LIMIT 1`).get(expected.id)
        if (open) return { ok:false, code:'UNSETTLED_INVOICES' }
      }
      const result = db.prepare('UPDATE customers SET is_active=? WHERE id=? AND is_active=?')
        .run(Number(active), expected.id, Number(expected.active))
      if (result.changes !== 1) return { ok:false, code:'FAILED' }
      const saved = reads.getCustomer(expected.id)
      const target = { ...expected, active }
      if (!saved.ok || snapshotKeys.some(key => saved.data[key] !== target[key])) {
        return { ok:false, code:'FAILED' }
      }
      return saved
    })
  }

  return Object.freeze({ saveCustomer, setCustomerActive, ...reads })
}
