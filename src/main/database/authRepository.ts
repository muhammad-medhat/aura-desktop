import { auditedWrite } from '../services/securityAudit.ts'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { AuthenticatedUser } from '../../shared/auth'

// Main process only. Never return this record through IPC.
export interface AuthRecord {
  readonly user: AuthenticatedUser
  readonly passwordHash: string
  readonly mustChangePassword: boolean
}

export function createAuthRepository(db: DatabaseSync) {
  const query = `
    SELECT u.id, u.username, u.display_name, u.password_hash, u.must_change_password, r.code AS role
    FROM users u JOIN roles r ON r.id = u.role_id
    WHERE u.is_active = 1 AND `

  const byName = db.prepare(query + 'u.username = ?')
  const byId = db.prepare(query + 'u.id = ?')

  const markLogin = db.prepare(`
    UPDATE users SET last_login_at = CURRENT_TIMESTAMP
    WHERE id = ? AND is_active = 1 AND password_hash = ? AND must_change_password = ?
      AND username COLLATE BINARY = ? AND display_name = ?
      AND role_id = (SELECT id FROM roles WHERE code = ?)
  `)

  function lookup(statement: StatementSync, key: string | number): AuthRecord | null {
    const row = statement.get(key)
    if (!row) return null

    const { id, username, display_name, password_hash, role } = row
    if (role !== 'admin' && role !== 'manager' && role !== 'cashier') return null

    if (
      typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 ||
      typeof username !== 'string' || !username.trim() ||
      typeof display_name !== 'string' || !display_name.trim() ||
      typeof password_hash !== 'string' || !password_hash.trim()
    ) {
      throw new Error('INVALID_AUTH_RECORD')
    }

    return {
      user: { id, username, displayName: display_name, role },
      mustChangePassword: row.must_change_password === 1,
      passwordHash: password_hash
    }
  }

  function findActiveByUsername(username: string): AuthRecord | null {
    if (typeof username !== 'string' || /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(username)) {
      return null
    }
    const name = username.trim()
    return name && name.length <= 100 ? lookup(byName, name) : null
  }

  function findActiveById(id: number): AuthRecord | null {
    return Number.isSafeInteger(id) && id > 0 ? lookup(byId, id) : null
  }

  // Call only after password verification. Reject stale account details.
  function recordSuccessfulLogin(record: AuthRecord): boolean {
    const { user, passwordHash } = record
    return markLogin.run(
      user.id, passwordHash, Number(record.mustChangePassword), user.username, user.displayName, user.role
    ).changes === 1
  }

  // A single conditional write prevents overwriting another credential update.
  function replacePassword(record: AuthRecord, hash: string): boolean {
    if (db.isTransaction) throw new Error('DATABASE_BUSY')
    const { id, username, displayName, role } = record.user
    return auditedWrite(db, { action:'password', actor:record.user }, () => db.prepare(`
      UPDATE users SET password_hash = ?, must_change_password = 0
      WHERE id = ? AND is_active = 1 AND password_hash = ? AND must_change_password = ?
        AND username COLLATE BINARY = ? AND display_name = ?
        AND role_id = (SELECT id FROM roles WHERE code = ?)
    `).run(hash, id, record.passwordHash, Number(record.mustChangePassword), username, displayName, role).changes === 1)
  }

  return { findActiveByUsername, findActiveById, recordSuccessfulLogin, replacePassword }
}
