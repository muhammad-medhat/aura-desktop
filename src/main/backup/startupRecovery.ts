import { createHash } from 'node:crypto'
import {
  closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, readSync, renameSync, rmdirSync, rmSync, unlinkSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { createBackupPaths } from './backupPaths'

type Paths = ReturnType<typeof createBackupPaths>
type Migrate = (db: DatabaseSync) => void
type Phase = 'preparing' | 'prepared' | 'replaced' | 'verified'
interface Journal {
  formatVersion: 1
  operationId: string
  backupId: string
  safetyBackupId: string
  phase: Phase
  originalHash: string
  candidateHash: string
  schemaVersion: number
}
type Action = 'clean' | 'original-preserved' | 'rolled-back' | 'verified-restore'
type Reason = 'INVALID_STATE' | 'ORPHANED_RESTORE' | 'RECOVERY_BUSY' | 'UNSAFE_PATH' |
  'JOURNAL_FILES_PRESENT' | 'SCHEMA_MISMATCH' | 'DATABASE_CHECK_FAILED' |
  'UNKNOWN_LIVE_DATABASE' | 'ORIGINAL_UNAVAILABLE' | 'STORAGE_ERROR'
export type StartupRecoveryResult =
  | { ok: true; action: Action }
  | { ok: false; code: 'RECOVERY_REQUIRED'; reason: Reason }

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const sha = /^[0-9a-f]{64}$/
class Blocked extends Error {
  readonly reason: Reason
  constructor(reason: Reason) { super(reason); this.reason = reason }
}
function block(reason: Reason): never { throw new Blocked(reason) }
function present(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}
function directory(path: string): void {
  const s = lstatSync(path)
  if (s.isSymbolicLink() || !s.isDirectory()) block('UNSAFE_PATH')
}
function regular(path: string): void {
  const s = lstatSync(path)
  if (s.isSymbolicLink() || !s.isFile() || s.nlink !== 1) block('UNSAFE_PATH')
}
function noSidecars(file: string): void {
  for (const suffix of ['-wal','-shm','-journal']) {
    if (present(file + suffix)) block('JOURNAL_FILES_PRESENT')
  }
}
function hash(file: string): string {
  regular(file)
  noSidecars(file)
  const fd = openSync(file,'r')
  try {
    const digest = createHash('sha256')
    const buffer = Buffer.allocUnsafe(256 * 1024)
    for (;;) {
      const n = readSync(fd,buffer,0,buffer.length,null)
      if (!n) return digest.digest('hex')
      digest.update(buffer.subarray(0,n))
    }
  } finally { closeSync(fd) }
}

function readJournal(file: string): Journal {
  regular(file)
  if (lstatSync(file).size > 8192) block('INVALID_STATE')
  let obj: unknown
  try { obj = JSON.parse(readFileSync(file,'utf8')) } catch { block('INVALID_STATE') }
  const fields = ['formatVersion','operationId','backupId','safetyBackupId','phase',
    'originalHash','candidateHash','schemaVersion']
  if (!obj || typeof obj !== 'object' || Object.keys(obj).length !== fields.length ||
      !fields.every(k => Object.prototype.hasOwnProperty.call(obj,k))) block('INVALID_STATE')
  const s = obj as Journal
  if (s.formatVersion !== 1 || !Number.isSafeInteger(s.schemaVersion) || s.schemaVersion < 1 ||
      typeof s.operationId !== 'string' || !uuid.test(s.operationId) ||
      typeof s.backupId !== 'string' || !uuid.test(s.backupId) ||
      typeof s.phase !== 'string' || !['preparing','prepared','replaced','verified'].includes(s.phase)) {
    block('INVALID_STATE')
  }
  if (s.phase === 'preparing') {
    if (s.safetyBackupId !== '' || s.originalHash !== '' || s.candidateHash !== '') block('INVALID_STATE')
  } else if (typeof s.safetyBackupId !== 'string' || !uuid.test(s.safetyBackupId) ||
             typeof s.originalHash !== 'string' || !sha.test(s.originalHash) ||
             typeof s.candidateHash !== 'string' || !sha.test(s.candidateHash)) block('INVALID_STATE')
  return s
}

function schema(db: DatabaseSync): string {
  const rows = db.prepare(
    "SELECT type, name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name"
  ).all()
  return JSON.stringify(rows.map(({type,name,sql}) => [
    type, name, typeof sql === 'string' ? sql.replace(/\r\n?/g,'\n').trim() : sql
  ]))
}

function referenceSchema(migrate: Migrate, version: number): string {
  const db = new DatabaseSync(':memory:')
  try {
    migrate(db)
    if (db.prepare('PRAGMA user_version').get()?.user_version !== version) block('SCHEMA_MISMATCH')
    return schema(db)
  } finally { db.close() }
}

// SQLite may create WAL sidecars even on a read-only connection. Inspect an
// isolated byte-for-byte copy so the original files stay unchanged on failure.
function inspect(file: string, expectedHash: string, journal: Journal, definition: string,
  recovery: string, requireAdmin: boolean): void {
  if (hash(file) !== expectedHash) block('DATABASE_CHECK_FAILED')
  const scratch = mkdtempSync(join(recovery,'inspect-'))
  try {
    const copy = join(scratch,'check.db')
    copyFileSync(file,copy,constants.COPYFILE_EXCL)
    if (hash(copy) !== expectedHash) block('DATABASE_CHECK_FAILED')
    const db = new DatabaseSync(copy,{readOnly:true,allowExtension:false})
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY')
      if (db.prepare('PRAGMA user_version').get()?.user_version !== journal.schemaVersion ||
          schema(db) !== definition) block('SCHEMA_MISMATCH')
      if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
          db.prepare('PRAGMA foreign_key_check').get()) block('DATABASE_CHECK_FAILED')
      if (requireAdmin && !db.prepare(
        "SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code='admin' AND u.is_active=1 LIMIT 1"
      ).get()) block('DATABASE_CHECK_FAILED')
    } finally { db.close() }
  } catch (error) {
    if (error instanceof Blocked) throw error
    block('DATABASE_CHECK_FAILED')
  } finally { rmSync(scratch,{recursive:true,force:true,maxRetries:3}) }
}

// Caller holds Electron's single-instance lock. Never run with open app handles.
// Journal phases can lag a rename. Determine what actually happened by digest.
function run(paths: Paths, migrate: Migrate): Action {
  const recovery = dirname(paths.restoreState)
  const dbDir = join(dirname(recovery),'database')
  const live = join(dbDir,'aura-pos.db')
  directory(recovery)
  directory(paths.staging)
  const pending = readdirSync(paths.staging).filter(n => n.toLowerCase().startsWith('restore-'))
  if (present(dbDir)) directory(dbDir)
  if (present(live)) regular(live)
  if (present(join(recovery, 'upgrade-state.json')) && (pending.length || present(paths.restoreState))) block('RECOVERY_BUSY')
  if (!present(paths.restoreState)) {
    if (pending.length) block('ORPHANED_RESTORE')
    if (present(live)) {
      // Fail closed on a zero-length or non-SQLite shop. On normal startup
      // SQLite handles its own WAL recovery. Never remove those files here.
      const header = Buffer.alloc(16)
      const fd = openSync(live,'r')
      try {
        if (readSync(fd,header,0,16,0) !== 16 || !header.equals(Buffer.from('SQLite format 3\0'))) {
          block('DATABASE_CHECK_FAILED')
        }
      } finally { closeSync(fd) }
    } else {
      noSidecars(live)
      // A missing shop with existing backups must not silently become a new shop.
      if (Object.values(paths.directories).some(dir =>
        readdirSync(dir).some(name => /^aura-pos-.*\.(db|json)(\.partial)?$/i.test(name)))) {
        block('UNKNOWN_LIVE_DATABASE')
      }
    }
    return 'clean'
  }
  if (present(join(recovery,'retention.lock'))) block('RECOVERY_BUSY')
  const state = readJournal(paths.restoreState)
  const tag = 'restore-' + state.operationId
  if (pending.some(n => n !== tag)) block('ORPHANED_RESTORE')
  const work = join(paths.staging,tag)
  const archive = join(recovery,'archive')
  const saved = join(archive,tag)
  if (present(archive)) directory(archive)
  if (present(work)) directory(work)
  if (present(saved)) directory(saved)
  if (present(work) && present(saved)) block('ORPHANED_RESTORE')
  const source = present(work) ? work : saved
  const original = join(source,'original.db')
  const definition = referenceSchema(migrate,state.schemaVersion)
  directory(dbDir)
  noSidecars(live)
  const current = present(live) ? hash(live) : null
  let action: Action
  let finalHash: string
  if (state.phase === 'preparing') {
    // The writer never replaces the shop before publishing the prepared record.
    if (!current) block('UNKNOWN_LIVE_DATABASE')
    finalHash = current
    action = 'original-preserved'
  } else if (state.phase === 'verified' && current === state.candidateHash) {
    finalHash = state.candidateHash
    action = 'verified-restore'
  } else if (current === state.originalHash) {
    finalHash = state.originalHash
    action = 'original-preserved'
  } else {
    // A third digest may contain new sales. Never overwrite it automatically.
    if (current !== null && current !== state.candidateHash) block('UNKNOWN_LIVE_DATABASE')
    if (!present(original) || hash(original) !== state.originalHash) block('ORIGINAL_UNAVAILABLE')
    inspect(original,state.originalHash,state,definition,recovery,false)
    // Keep original.db intact until the installed copy passes every check.
    const temporary = mkdtempSync(join(source,'rollback-'))
    const replacement = join(temporary,'shop.db')
    try {
      copyFileSync(original,replacement,constants.COPYFILE_EXCL)
      const fd = openSync(replacement,'r+')
      try { fsyncSync(fd) } finally { closeSync(fd) }
      if (hash(replacement) !== state.originalHash) block('ORIGINAL_UNAVAILABLE')
      noSidecars(live)
      if ((present(live) ? hash(live) : null) !== current) block('UNKNOWN_LIVE_DATABASE')
      renameSync(replacement,live)
    } finally { rmSync(temporary,{recursive:true,force:true,maxRetries:3}) }
    finalHash = state.originalHash
    action = 'rolled-back'
  }

  inspect(live,finalHash,state,definition,recovery,action === 'verified-restore')
  // Archive first, retire the live marker last. Retrying either step is safe.
  if (!present(archive)) mkdirSync(archive,{mode:0o700})
  directory(archive)
  if (present(work)) renameSync(work,saved)
  else if (!present(saved)) mkdirSync(saved,{mode:0o700})
  directory(saved)
  const archivedMarker = join(saved,'restore-state.json')
  if (present(archivedMarker)) block('INVALID_STATE')
  if (hash(live) !== finalHash || JSON.stringify(readJournal(paths.restoreState)) !== JSON.stringify(state)) {
    block('UNKNOWN_LIVE_DATABASE')
  }
  renameSync(paths.restoreState,archivedMarker)
  return action
}

// Only these files can be produced by an isolated read-only SQLite check.
// A linked directory, nested folder, extra file or shared inode is never disposable.
function validationFiles(dir: string): string[] {
  directory(dir)
  const names = readdirSync(dir)
  for (const name of names) {
    if (!/^snapshot\.db(?:-wal|-shm|-journal)?$/.test(name)) block('INVALID_STATE')
    regular(join(dir, name))
  }
  return names
}

function recoverValidation(paths: Paths): void {
  const recovery = dirname(paths.restoreState)
  // Older versions left anonymous mkdtemp directories beside restore work.
  // Preserve them intact in unique folders. Never recursively delete staging.
  for (const name of readdirSync(paths.staging)) {
    if (!/^validate-[A-Za-z0-9]{6}$/.test(name)) continue
    const dir = join(paths.staging, name)
    validationFiles(dir)
    const archive = mkdtempSync(join(recovery, 'abandoned-validation-'))
    renameSync(dir, join(archive, 'work'))
  }

  // Validation scratch is independent of restore. Reap only known dead jobs.
  if (!present(paths.validation)) return
  directory(paths.validation)
  for (const name of readdirSync(paths.validation)) {
    const match = /^validate-([1-9][0-9]{0,9})-[A-Za-z0-9]{6}$/.exec(name)
    if (!match) continue
    const pid = Number(match[1])
    if (pid > 0x7fffffff || pid === process.pid) continue
    try {
      process.kill(pid, 0) // Existence probe only. No signal is delivered.
      continue
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue
    }
    const dir = join(paths.validation, name)
    try {
      const files = validationFiles(dir)
      for (const file of files) unlinkSync(join(dir, file))
      rmdirSync(dir)
    } catch {
      // Preserve ambiguous or locked scratch work. It cannot block a restore.
      console.warn('Skipped cleanup of a validation workspace')
    }
  }
}

export function recoverBeforeStartup(paths: Paths, migrate: Migrate): StartupRecoveryResult {
  try {
    const action = run(paths, migrate)
    recoverValidation(paths)
    return { ok:true, action }
  } catch (error) {
    return { ok:false, code:'RECOVERY_REQUIRED',
      reason:error instanceof Blocked ? error.reason : 'STORAGE_ERROR' }
  }
}
