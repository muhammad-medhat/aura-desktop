import type { DatabaseSync } from 'node:sqlite'
import { actions, outcomes } from '../../shared/audit.ts'
import type { Action, Outcome, AuditEntry, AuditFilter, AuditResult } from '../../shared/audit'
import type { PermissionService } from './permissionService'

export type Identity = { id: number; username: string }
type Event = {
  action: Action
  outcome?: Outcome
  actor?: Identity
  target?: Identity
  oldRole?: string
  newRole?: string
}

// Only main supplies identities from SQLite or active sessions. No raw request or exception data.
export function appendAudit(db: DatabaseSync, e: Event): void {
  db.prepare(`INSERT INTO security_audit
    (action,outcome,actor_id,actor_name,target_id,target_name,old_role,new_role)
    VALUES (?,?,?,?,?,?,?,?)`).run(e.action, e.outcome ?? 'success',
    e.actor?.id ?? null, e.actor?.username ?? null, e.target?.id ?? null,
    e.target?.username ?? null, e.oldRole ?? null, e.newRole ?? null)
}

// Revocation must still work if the disk is full or the database is closing.
export function noteAudit(db: DatabaseSync, e: Event): void {
  try { appendAudit(db,e) } catch { console.error('Security event could not be recorded') }
}

export function auditedWrite(db: DatabaseSync, e: Event, write: () => boolean): boolean {
  if (db.isTransaction) throw Error('DATABASE_BUSY')
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!write()) return false
    appendAudit(db,e)
    db.exec('COMMIT')
    return true
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
  }
}

export function readAudit(db: DatabaseSync, permissions: PermissionService,
  trusted: () => boolean, args: unknown[]): AuditResult {
  const denied = { ok:false, code:'FORBIDDEN' } as const
  const invalid = { ok:false, code:'INVALID' } as const
  try {
    if (!trusted() || !permissions.can('audit.view')) return denied
    const value = args[0]
    if (args.length !== 1 || !value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some(k => !['action','outcome','search','before'].includes(k))) return invalid
    const { action, outcome, search = '', before } = value as AuditFilter
    if ((action !== undefined && !actions.includes(action)) ||
        (outcome !== undefined && !outcomes.includes(outcome)) ||
        typeof search !== 'string' || search.length > 100 || search.includes('\0') ||
        (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) return invalid
    const where: string[] = []
    const params: (string | number)[] = []
    if (before) { where.push('id < ?'); params.push(before) }
    if (action) { where.push('action = ?'); params.push(action) }
    if (outcome) { where.push('outcome = ?'); params.push(outcome) }
    if (search.trim()) {
      where.push('(instr(lower(actor_name),lower(?)) OR instr(lower(target_name),lower(?)))')
      params.push(search.trim(),search.trim())
    }
    const sql = `SELECT id,created_at AS createdAt,action,outcome,actor_id AS actorId,
      actor_name AS actor,target_id AS targetId,target_name AS target,
      old_role AS oldRole,new_role AS newRole FROM security_audit ` +
      (where.length ? 'WHERE ' + where.join(' AND ') : '') + ' ORDER BY id DESC LIMIT 26'
    const rows = db.prepare(sql).all(...params) as unknown as AuditEntry[]
    if (!trusted() || !permissions.can('audit.view')) return denied
    return {ok:true,rows:rows.slice(0,25),more:rows.length>25}
  } catch { return {ok:false,code:'FAILED'} }
}
