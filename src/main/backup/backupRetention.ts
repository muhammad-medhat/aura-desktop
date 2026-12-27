import { createHash } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { BackupMetadata } from '../../shared/backup'
import type { HistoryEntry } from '../../shared/backupHistory'
import type {
  CleanupReport, CleanupResult, RetentionDecision, RetentionPolicy, RetentionPreviewResult
} from '../../shared/backupRetention'
import type { createBackupPaths } from './backupPaths'
import type { createBackupHistory } from './backupHistory'
import type { createBackupValidator } from './backupValidation'

type Paths = ReturnType<typeof createBackupPaths>
type History = Pick<ReturnType<typeof createBackupHistory>, 'getHistory'>
type Validator = Pick<ReturnType<typeof createBackupValidator>, 'validateBackup'>
type Pair = { db: string; json: string; stamp: string; id: string }

export const defaultRetention: RetentionPolicy = Object.freeze({ automatic: 30, safety: 10, upgrade: 5 })
const managed = ['automatic', 'safety', 'upgrade'] as const

function policyFor(input: Partial<RetentionPolicy>): RetentionPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !Object.hasOwn(defaultRetention, k))) throw new Error('INVALID_INPUT')
  const policy = { ...defaultRetention, ...input }
  for (const k of managed) {
    if (!Number.isSafeInteger(policy[k]) || policy[k] < 1) throw new Error('INVALID_INPUT')
  }
  return Object.freeze(policy)
}

function directory(path: string): void {
  const s = lstatSync(path)
  if (!s.isDirectory() || s.isSymbolicLink()) throw new Error('STORAGE_UNAVAILABLE')
}

function absent(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) === undefined
}

function checkRecovery(paths: Paths): void {
  directory(dirname(paths.restoreState))
  directory(paths.staging)
  if (!absent(join(dirname(paths.restoreState), 'upgrade-state.json'))) throw new Error('RECOVERY_REQUIRED')
  if (!absent(paths.restoreState) || readdirSync(paths.staging).length) throw new Error('RECOVERY_REQUIRED')
}

function stamp(db: string, json: string): string {
  directory(dirname(dirname(db)))
  directory(dirname(db))
  if (!absent(db + '.partial') || !absent(json + '.partial')) throw new Error('CHANGED')
  return [db, json].map(file => {
    const s = lstatSync(file, { bigint: true })
    if (!s.isFile() || s.isSymbolicLink() || s.nlink !== BigInt(1)) throw new Error('CHANGED')
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')
  }).join('|')
}

// Only reconstruct names from a checked, app-generated metadata record.
function pairFor(paths: Paths, m: BackupMetadata): Pair {
  if (m.kind === 'manual' || !/^[0-9a-f-]{36}$/.test(m.id) ||
      !Number.isSafeInteger(m.schemaVersion) || new Date(m.createdAt).toISOString() !== m.createdAt) {
    throw new Error('INVALID_INPUT')
  }
  const label = m.kind === 'upgrade' ? 'upgrade-v' + m.schemaVersion : m.kind === 'automatic' ? 'auto' : 'safety'
  const time = m.createdAt.slice(0,19).replace(/[-:]/g,'').replace('T','-') + 'Z'
  const base = join(paths.directories[m.kind], ['aura-pos',label,time,m.id].join('-'))
  const db = base + '.db'
  const json = base + '.json'
  return { db, json, stamp: stamp(db, json), id: m.id }
}

function unchanged(pair: Pair): void {
  if (stamp(pair.db, pair.json) !== pair.stamp) throw new Error('CHANGED')
}

function decision(row: HistoryEntry, action: RetentionDecision['action'],
  reason: RetentionDecision['reason']): RetentionDecision {
  return { id: row.id, kind: row.kind, createdAt: row.createdAt, action, reason,
    databaseBytes: row.status === 'complete' ? row.metadata.sizeBytes : 0 }
}

function errorCode(error: unknown): 'BUSY' | 'INVALID_INPUT' | 'RECOVERY_REQUIRED' | 'STORAGE_UNAVAILABLE' {
  const message = error instanceof Error ? error.message : ''
  if (message === 'RECOVERY_REQUIRED' || message === 'INVALID_INPUT' || message === 'BUSY') return message
  if (message === 'CHANGED') return 'BUSY'
  return 'STORAGE_UNAVAILABLE'
}

// The lock directory is private to this operation. Never recursively delete it.
// If interrupted, leave the lock and any staged files for explicit recovery.
function removePair(pair: Pair, lock: string): void {
  const db = join(lock, basename(pair.db))
  const json = join(lock, basename(pair.json))
  renameSync(pair.json, json)
  try {
    renameSync(pair.db, db)
  } catch (error) {
    // Restore the marker without overwriting any file created since the rename.
    linkSync(json, pair.json)
    unlinkSync(json)
    throw error
  }
  unlinkSync(db)
  unlinkSync(json)
}

export function createBackupRetention(paths: Paths, history: History, validator: Validator,
  overrides: Partial<RetentionPolicy> = {}) {
  const policy = policyFor(overrides)
  const lock = join(dirname(paths.restoreState), 'retention.lock')
  let busy = false

  async function build() {
    checkRecovery(paths)
    const result = await history.getHistory({ order: 'newest' })
    if (!result.ok) throw new Error(result.code)
    const rows = result.data
    const counts = new Map<string, number>()
    for (const row of rows) counts.set(row.id, (counts.get(row.id) ?? 0) + 1)
    const entries = new Map<HistoryEntry, RetentionDecision>()
    const candidates: Pair[] = []
    const retained: Pair[] = []
    for (const row of rows) {
      if (row.status === 'invalid') entries.set(row, decision(row, 'review', 'INVALID'))
      else if (row.status === 'incomplete') entries.set(row, decision(row, 'review', 'INCOMPLETE'))
      else if (row.hasPartial) entries.set(row, decision(row, 'review', 'PARTIAL'))
      else if (counts.get(row.id) !== 1) entries.set(row, decision(row, 'review', 'AMBIGUOUS'))
      else if (row.kind === 'manual') entries.set(row, decision(row, 'keep', 'MANUAL'))
    }
    for (const kind of managed) {
      const group = rows.filter(r => r.kind === kind && !entries.has(r))
      let verified = 0
      for (const row of group) {
        if (row.status !== 'complete') throw new Error('CHANGED')
        if (group.length <= policy[kind]) {
          entries.set(row, decision(row, 'keep', 'WITHIN_LIMIT'))
          continue
        }
        const pair = pairFor(paths, row.metadata)
        const checked = await validator.validateBackup(row.id)
        unchanged(pair)
        if (!checked.ok) {
          if (['STORAGE_UNAVAILABLE','INSUFFICIENT_SPACE','BUSY','RECOVERY_REQUIRED'].includes(checked.code)) {
            throw new Error(checked.code)
          }
          entries.set(row, decision(row, 'review', 'VALIDATION_FAILED'))
          continue
        }
        if (!isDeepStrictEqual(checked.data.backup, row.metadata)) throw new Error('CHANGED')
        if (++verified <= policy[kind]) {
          retained.push(pair)
          entries.set(row, decision(row, 'keep', 'VERIFIED_KEEP'))
        } else {
          candidates.push(pair)
          entries.set(row, decision(row, 'remove', 'OVER_LIMIT'))
        }
      }
    }
    checkRecovery(paths)
    const ordered = rows.map(row => entries.get(row)!)
    const token = createHash('sha256').update(JSON.stringify([policy,ordered,retained,candidates])).digest('hex')
    const removableDatabaseBytes = ordered.reduce((sum, e) => sum + (e.action === 'remove' ? e.databaseBytes : 0), 0)
    return { plan: { policy, entries: ordered, removableDatabaseBytes, token }, retained, candidates }
  }

  async function preview(): Promise<RetentionPreviewResult> {
    if (busy) return { ok: false, code: 'BUSY' }
    busy = true
    try {
      checkRecovery(paths)
      if (!absent(lock)) throw new Error('BUSY')
      const { plan } = await build()
      if (!absent(lock)) throw new Error('BUSY')
      return { ok: true, data: plan }
    } catch (error) {
      return { ok: false, code: errorCode(error) }
    } finally { busy = false }
  }

  // Trusted main process only. Never accept paths, decisions or a policy from IPC.
  async function apply(token: string): Promise<CleanupResult> {
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return { ok: false, code: 'INVALID_INPUT' }
    if (busy) return { ok: false, code: 'BUSY' }
    busy = true
    const removedIds: string[] = []
    let locked = false
    let stopped: CleanupReport['stopped'] = null
    let failure: 'BUSY' | 'INVALID_INPUT' | 'RECOVERY_REQUIRED' | 'STORAGE_UNAVAILABLE' | null = null
    try {
      checkRecovery(paths)
      if (!absent(lock)) throw new Error('BUSY')
      mkdirSync(lock, { mode: 0o700 })
      locked = true
      const { plan, retained, candidates } = await build()
      if (plan.token !== token) throw new Error('CHANGED')
      for (const pair of [...candidates].reverse()) {
        checkRecovery(paths)
        directory(lock)
        for (const keep of retained) unchanged(keep)
        unchanged(pair)
        removePair(pair, lock)
        removedIds.push(pair.id)
      }
    } catch (error) {
      failure = errorCode(error)
      stopped = failure === 'RECOVERY_REQUIRED' ? failure : failure === 'BUSY' ? 'CHANGED' : 'STORAGE_UNAVAILABLE'
    } finally {
      if (locked) {
        try { rmdirSync(lock) } catch {
          stopped = 'RECOVERY_REQUIRED'
          failure = 'RECOVERY_REQUIRED'
        }
      }
      busy = false
    }
    if (failure && !removedIds.length) return { ok: false, code: failure }
    return { ok: true, data: { removedIds, stopped } }
  }
  return { preview, apply }
}
