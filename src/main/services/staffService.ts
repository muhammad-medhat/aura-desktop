import { appendAudit, noteAudit } from './securityAudit.ts'
import type { Identity } from './securityAudit'
import type { Action } from '../../shared/audit'
import type { DatabaseSync } from 'node:sqlite'
import type { Staff, StaffCommand, StaffError, StaffResult } from '../../shared/staff'
import type { AuthService } from './authService'
import type { PermissionService } from './permissionService'
import { passwordIssue } from '../../shared/passwordChange.ts'
import { hashPassword, verifyPassword } from './passwordService.ts'

const fail = (code: StaffError): StaffResult => ({ ok: false, code })
const columns = `SELECT u.id, u.username, u.display_name, r.code, u.is_active, u.must_change_password, u.last_login_at
  FROM users u JOIN roles r ON u.role_id=r.id WHERE r.code IN ('manager','cashier')`
const keys = {
  create: ['username','displayName','role','password'],
  edit: ['id','username','displayName','role'],
  setActive: ['id','active'],
  resetPassword: ['id','password']
}

function name(value: unknown): string {
  if (typeof value !== 'string' || value.length > 100 ||
      /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]/u.test(value)) return ''
  return value.trim()
}

export function createStaffService(db: DatabaseSync, auth: AuthService, permissions: PermissionService) {
  let writing = false

  function list(): StaffResult {
    const users: Staff[] = db.prepare(columns + ' ORDER BY u.display_name COLLATE NOCASE, u.id').all().map(row => {
      if (row.code !== 'manager' && row.code !== 'cashier') throw Error('Invalid role')
      return { id: Number(row.id), username: String(row.username), displayName: String(row.display_name),
        role: row.code, active: row.is_active === 1,
        mustChangePassword: row.must_change_password === 1,
        lastLogin: typeof row.last_login_at === 'string' ? row.last_login_at : null }
    })
    return { ok: true, users }
  }

  return async function handle(trusted: () => boolean, command: StaffCommand, args: unknown[]): Promise<StaffResult> {
    let actor: Identity | undefined
    let targetUser: Identity | undefined
    let action: Action | undefined
    let committed = false
    let owned = false
    let transaction = false
    try {
      if (!trusted()) return fail('FORBIDDEN')
      const session = auth.getStateForAuthorization()
      if (session.status === 'authenticated') actor = session.user
      if (command === 'create' || command === 'edit') action = command
      if (command === 'resetPassword') action = 'reset'
      function authorized(): boolean {
        return trusted() && session.status === 'authenticated' && session.user.role === 'admin' &&
          auth.getStateForAuthorization() === session && permissions.can('users.manage')
      }
      if (!authorized()) return fail('FORBIDDEN')
      if (command === 'list') return args.length ? fail('INVALID') : list()
      if (!Object.hasOwn(keys, command) || args.length !== 1 || !args[0] ||
          typeof args[0] !== 'object' || Array.isArray(args[0])) return fail('INVALID')
      const data = args[0] as Record<string, unknown>
      const fields = keys[command]
      if (Object.keys(data).length !== fields.length || !fields.every(k => Object.hasOwn(data,k))) {
        return fail('INVALID')
      }
      if (writing || db.isTransaction) return fail('BUSY')
      owned = writing = true
      const id = command === 'create' ? 0 : data.id
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || (command !== 'create' && id < 1)) {
        return fail('INVALID')
      }
      const target = () => db.prepare(columns + ' AND u.id = ?').get(id)
      const before = id ? target() : undefined
      if (before) targetUser = { id, username:String(before.username) }
      if (id && !before) return fail('STALE')
      const editing = command === 'edit' || command === 'create'
      const username = editing ? name(data.username) : String(before?.username)
      const displayName = name(data.displayName)
      const role = data.role
      if (editing && (!username || !displayName || (role !== 'manager' && role !== 'cashier'))) {
        return fail('INVALID')
      }
      if (command === 'setActive' && typeof data.active !== 'boolean') return fail('INVALID')

      if (command === 'setActive') action = data.active ? 'activate' : 'deactivate'
      let hash = ''
      let previous = ''
      if (command === 'create' || command === 'resetPassword') {
        const password = data.password
        if (typeof password !== 'string' || passwordIssue('', password, username)) return fail('WEAK')
        if (id) {
          previous = String(db.prepare('SELECT password_hash FROM users WHERE id=?').get(id)?.password_hash)
          if (await verifyPassword(password, previous)) return fail('WEAK')
          if (!authorized()) return fail('FORBIDDEN')
        }
        hash = await hashPassword(password)
      }
      // Never hold the SQLite write lock across an asynchronous operation.
      if (!authorized()) return fail('FORBIDDEN')
      if (db.isTransaction) return fail('BUSY')
      db.exec('BEGIN IMMEDIATE')
      transaction = true
      if (!authorized()) return fail('FORBIDDEN')
      if (id && JSON.stringify(target()) !== JSON.stringify(before)) return fail('STALE')
      if (editing && db.prepare('SELECT 1 FROM users WHERE username=? AND id<>?').get(username,id)) {
        return fail('DUPLICATE')
      }
      let changes: number | bigint
      switch (command) {
        case 'create':
          changes = db.prepare(`INSERT INTO users(role_id, username, display_name, password_hash, must_change_password)
            SELECT id, ?, ?, ?, 1 FROM roles WHERE code=?`).run(username, displayName, hash, String(role)).changes
          break
        case 'edit':
          changes = db.prepare(`UPDATE users SET username=?, display_name=?,
            role_id=(SELECT id FROM roles WHERE code=?) WHERE id=?`)
            .run(username, displayName, String(role), id).changes
          break
        case 'setActive':
          changes = db.prepare('UPDATE users SET is_active=? WHERE id=?').run(data.active ? 1 : 0,id).changes
          break
        case 'resetPassword':
          changes = db.prepare('UPDATE users SET password_hash=?, must_change_password=1 WHERE id=? AND password_hash=?')
            .run(hash,id,previous).changes
          break
      }
      if (changes !== 1) return fail('STALE')
      const targetId = id || Number(db.prepare('SELECT last_insert_rowid() AS id').get()?.id)
      if (!action) return fail('INVALID')
      appendAudit(db, {
        action, actor, target: {id:targetId,username},
        oldRole: command === 'edit' ? String(before?.code) : undefined,
        newRole: editing ? String(role) : undefined
      })
      const result = list()
      db.exec('COMMIT')
      transaction = false
      committed = true
      return result
    } catch {
      return fail('FAILED')
    } finally {
      if (owned) writing = false
      if (transaction && db.isTransaction) db.exec('ROLLBACK')
      if (actor && action && !committed && db.isOpen && !db.isTransaction) {
        noteAudit(db,{actor,action,target:targetUser,outcome:'failure'})
      }
    }
  }
}
