import { createSupplierReads } from './supplierReads.ts'
import type { DatabaseSync } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import type { PermissionService } from '../services/permissionService'
import type { SaveSupplierInput, Supplier, SupplierResult } from '../../shared/suppliers'
import { normalizeSupplierPhone } from './supplierPhone.ts'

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

function validSnapshot(value: Supplier): boolean {
  return exact(value,['id','name','phone','address','notes','active','createdAt']) &&
    Number.isSafeInteger(value.id) && value.id > 0 && typeof value.active === 'boolean' &&
    typeof value.createdAt === 'string' && !!clean(value.createdAt,64) &&
    !!clean(value.name,150) && clean(value.address,300)!==undefined &&
    clean(value.notes,1000)!==undefined && value.phone!==undefined &&
    normalizeSupplierPhone(value.phone)===value.phone
}

// Read-only preflight. Existing profile text is never silently rewritten.
export function inspectSupplierProfiles(db:DatabaseSync):number[] {
  const invalidProfileIds:number[] = []
  for (const row of db.prepare(`SELECT id,name,address,notes,
      instr(name,char(0)) OR instr(coalesce(address,''),char(0)) OR
      instr(coalesce(notes,''),char(0)) AS nul FROM suppliers ORDER BY id`).iterate()) {
    if (row.nul || !clean(row.name,150) || clean(row.address,300)===undefined ||
        clean(row.notes,1000)===undefined) invalidProfileIds.push(Number(row.id))
  }
  return invalidProfileIds
}

// Main only. The permission service belongs to the same store as this connection.
export function createSupplierRepository(db: DatabaseSync, permissions: PermissionService) {
  function saveSupplier(input: SaveSupplierInput): SupplierResult<Supplier> {
    function manager() {
      try { return permissions.requirePermission('suppliers.manage') } catch { return null }
    }
    const actor = manager()
    if (!actor || !Number.isSafeInteger(actor.id) || actor.id < 1 ||
        (actor.role !== 'admin' && actor.role !== 'manager')) return {ok:false,code:'FORBIDDEN'}
    const {id,role} = actor
    try {
      if (arguments.length !== 1 ||
          !((exact(input,['mode','values']) && input.mode==='create') ||
            (exact(input,['mode','expected','values']) && input.mode==='edit' && validSnapshot(input.expected))) ||
          !exact(input.values,['name','phone','address','notes'])) return {ok:false,code:'INVALID_INPUT'}
      const expected = input.mode==='edit' ? input.expected : null
      const name = clean(input.values.name,150)
      const address = clean(input.values.address,300)
      const notes = clean(input.values.notes,1000)
      if (!name || address === undefined || notes === undefined) return {ok:false,code:'INVALID_INPUT'}
      const phone = normalizeSupplierPhone(input.values.phone)
      if (phone === undefined) return {ok:false,code:'INVALID_PHONE'}
      if (db.isTransaction) return {ok:false,code:'BUSY'}
      db.exec('BEGIN IMMEDIATE')
      try {
        const staff = db.prepare(`SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id
          WHERE u.id=? AND u.is_active=1 AND u.must_change_password=0 AND r.code=?`)
        const authorized = () => manager()===actor && actor.id===id && actor.role===role &&
          db.isTransaction && !!staff.get(id,role)
        if (!authorized()) return {ok:false,code:'FORBIDDEN'}
        if (Number(db.prepare('PRAGMA user_version').get()?.user_version)<18) return {ok:false,code:'FAILED'}
        // The write lock keeps the snapshot check and the update indivisible.
        if (expected) {
          const current = db.prepare('SELECT * FROM suppliers WHERE id=?').get(expected.id)
          if (!current) return {ok:false,code:'NOT_FOUND'}
          if (current.name!==expected.name || current.phone!==expected.phone ||
              current.address!==expected.address || current.notes!==expected.notes ||
              current.is_active!==Number(expected.active) || current.created_at!==expected.createdAt) {
            return {ok:false,code:'STALE_RECORD'}
          }
          if (!expected.active) return {ok:false,code:'INACTIVE'}
        }
        if (phone !== null && db.prepare('SELECT 1 FROM suppliers WHERE phone=? AND id IS NOT ?')
            .get(phone,expected?.id ?? null)) return {ok:false,code:'DUPLICATE_PHONE'}

        const result = expected
          ? db.prepare(`UPDATE suppliers SET name=?,phone=?,address=?,notes=?
              WHERE id=? AND is_active=1`).run(name,phone,address,notes,expected.id)
          : db.prepare(`INSERT INTO suppliers(name,phone,address,notes)
              VALUES(?,?,?,?)`).run(name,phone,address,notes)
        const supplierId = expected?.id ?? result.lastInsertRowid
        if (result.changes!==1 || typeof supplierId!=='number' || !Number.isSafeInteger(supplierId) ||
            supplierId<1) return {ok:false,code:'FAILED'}
        const saved = db.prepare('SELECT * FROM suppliers WHERE id=?').get(supplierId)
        if (!saved || saved.name!==name || saved.phone!==phone || saved.address!==address ||
            saved.notes!==notes || saved.is_active!==1 || typeof saved.created_at!=='string' ||
            (expected && saved.created_at!==expected.createdAt)) {
          return {ok:false,code:'FAILED'}
        }
        if (!authorized()) return {ok:false,code:'FORBIDDEN'}
        db.exec('COMMIT')
        return {ok:true,data:{id:supplierId,name,phone,address,notes,active:true,createdAt:saved.created_at}}
      } finally {
        if (db.isTransaction) {
          try { db.exec('ROLLBACK') } catch (error) { db.close(); throw error }
        }
      }
    } catch (error) {
      if (error instanceof Error && 'errcode' in error && typeof error.errcode==='number') {
        if ([5,6].includes(error.errcode & 255)) return {ok:false,code:'BUSY'}
        if ((error.errcode & 255)===19 && ['Duplicate supplier phone','UNIQUE constraint failed: suppliers.phone']
          .includes(error.message)) return {ok:false,code:'DUPLICATE_PHONE'}
      }
      return {ok:false,code:'FAILED'}
    }
  }
  return Object.freeze({saveSupplier,...createSupplierReads(db,permissions)})
}
