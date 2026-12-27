import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { BackupErrorCode, BackupMetadata, RestoreRequest, RestoreResult } from '../../shared/backup'
import type { createBackupPaths } from './backupPaths'
import type { createBackupService } from './backupService'
import type { createBackupValidator } from './backupValidation'

type Paths = ReturnType<typeof createBackupPaths>
type Migration = { readonly version: number; readonly sql: string }
type Options = {
  paths: Paths
  appVersion: string
  migrations: readonly Migration[]
  createBackupService: typeof createBackupService
  createBackupValidator: typeof createBackupValidator
}

class RestoreFailure extends Error {
  readonly code: BackupErrorCode
  constructor(code: BackupErrorCode) {
    super(code)
    this.code = code
  }
}
function stop(code: BackupErrorCode): never { throw new RestoreFailure(code) }
function absent(file: string): boolean {
  return !lstatSync(file, { throwIfNoEntry: false })
}
function directory(path: string): void {
  const st = lstatSync(path)
  if (!st.isDirectory() || st.isSymbolicLink()) stop('STORAGE_UNAVAILABLE')
}
function regular(path: string): void {
  const st = lstatSync(path)
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) stop('INVALID_DATABASE')
}
function standalone(file: string): void {
  regular(file)
  for (const suffix of ['-wal','-shm','-journal']) {
    if (!absent(file + suffix)) stop('BUSY')
  }
}
function flush(file: string): void {
  const fd = openSync(file, 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
function digest(file: string): string {
  regular(file)
  const fd = openSync(file, 'r')
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(256 * 1024)
    let n: number
    while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0,n))
    return hash.digest('hex')
  } finally { closeSync(fd) }
}

function schema(db: DatabaseSync): string {
  const rows = db.prepare(
    "SELECT type, name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name"
  ).all()
  return JSON.stringify(rows.map(({type,name,sql}) => [
    type, name, typeof sql === 'string' ? sql.replace(/\r\n?/g, '\n').trim() : sql
  ]))
}

function verify(db: DatabaseSync, version: number, expected: string, requireAdmin: boolean): void {
  if (db.prepare('PRAGMA user_version').get()?.user_version !== version || schema(db) !== expected) {
    stop('INCOMPATIBLE_SCHEMA')
  }
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) stop('INVALID_DATABASE')
  if (requireAdmin && !db.prepare(
    "SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id WHERE u.is_active=1 AND r.code='admin' LIMIT 1"
  ).get()) stop('INVALID_DATABASE')
}

function inspect(file: string, hash: string, version: number, expected: string, admin: boolean): void {
  standalone(file)
  if (digest(file) !== hash) stop('CHECKSUM_MISMATCH')
  // A writable handle lets SQLite clean its own transient WAL files on close.
  const db = new DatabaseSync(file, { allowExtension: false })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    verify(db, version, expected, admin)
  } finally { db.close() }
  standalone(file)
}

function stage(paths: Paths, metadata: BackupMetadata, file: string,
  migrations: readonly Migration[], expected: string): void {
  const folder = paths.directories[metadata.kind]
  directory(dirname(folder))
  directory(folder)
  const matches = readdirSync(folder).filter(name => name.endsWith('-' + metadata.id + '.db'))
  if (matches.length !== 1) stop('BACKUP_NOT_FOUND')
  const source = join(folder, matches[0]!)
  regular(source)
  copyFileSync(source, file, constants.COPYFILE_EXCL)
  if (digest(file) !== metadata.sha256) stop('CHECKSUM_MISMATCH')
  const db = new DatabaseSync(file, { allowExtension: false })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL')
    if (db.prepare('PRAGMA user_version').get()?.user_version !== metadata.schemaVersion) {
      stop('INCOMPATIBLE_SCHEMA')
    }
    if (metadata.schemaVersion < migrations.length) {
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const m of migrations.slice(metadata.schemaVersion)) {
          db.exec(m.sql)
          db.exec('PRAGMA user_version=' + m.version)
        }
        verify(db, migrations.length, expected, true)
        db.exec('COMMIT')
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
    }
    verify(db, migrations.length, expected, true)
  } finally { db.close() }
  standalone(file)
}

function writeState(file: string, data: object): void {
  const fd = openSync(file,'wx',0o600)
  try {
    writeFileSync(fd, JSON.stringify(data) + '\n')
    fsyncSync(fd)
  } finally { closeSync(fd) }
}

// Offline maintenance only. The caller must own the app single-instance lock,
// shut down normal DB connections and keep all other writers stopped.
// No renderer paths, migration SQL or database handles are accepted in the request.
export function createBackupRestoreService(options: Options) {
  const { paths, appVersion, migrations, createBackupService, createBackupValidator } = options
  const validator = createBackupValidator(paths, migrations)
  const reference = new DatabaseSync(':memory:')
  let expected: string
  try {
    for (const m of migrations) reference.exec(m.sql)
    expected = schema(reference)
  } finally { reference.close() }
  const recovery = dirname(paths.restoreState)
  const dbDir = join(dirname(recovery), 'database')
  const live = join(dbDir, 'aura-pos.db')
  const retentionLock = join(recovery, 'retention.lock')
  let busy = false

  async function restoreOffline(request: RestoreRequest): Promise<RestoreResult> {
    if (!request || typeof request !== 'object' || request.confirmed !== true ||
        typeof request.backupId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request.backupId) ||
        Object.keys(request).some(key => key !== 'backupId' && key !== 'confirmed')) {
      return { ok: false, code: 'INVALID_INPUT' }
    }
    if (busy) return { ok: false, code: 'BUSY' }
    busy = true
    const backupId = request.backupId
    const operationId = randomUUID()
    const work = join(paths.staging, 'restore-' + operationId)
    const candidate = join(work, 'candidate.db')
    const original = join(work, 'original.db')
    const next = join(work, 'next.json')
    const state = {
      formatVersion: 1, operationId, backupId, safetyBackupId: '', phase: 'preparing',
      originalHash: '', candidateHash: '', schemaVersion: migrations.length
    }
    function record(phase: string): void {
      state.phase = phase
      writeState(next, state)
      renameSync(next, paths.restoreState)
    }
    let claimed = false
    let madeWork = false
    let replaced = false
    let preserve = false
    let result: RestoreResult = { ok:false, code:'RESTORE_FAILED' }
    try {
      directory(recovery)
      directory(paths.staging)
      directory(dbDir)
      if (!absent(paths.restoreState) || readdirSync(paths.staging).length) stop('RECOVERY_REQUIRED')
      if (!absent(join(recovery, 'upgrade-state.json'))) stop('RECOVERY_REQUIRED')
      if (!absent(retentionLock)) stop('BUSY')
      regular(live)
      for (const ext of ['-wal','-shm','-journal']) {
        if (!absent(live + ext)) regular(live + ext)
      }
      if (lstatSync(paths.staging).dev !== lstatSync(dbDir).dev) stop('STORAGE_UNAVAILABLE')
      try { writeState(paths.restoreState,state) } catch (error) {
        if (!absent(paths.restoreState)) stop('RECOVERY_REQUIRED')
        throw error
      }
      claimed = true
      if (!absent(join(recovery, 'upgrade-state.json'))) stop('RECOVERY_REQUIRED')
      if (!absent(retentionLock)) stop('BUSY')
      mkdirSync(work, {mode:0o700})
      madeWork = true
      const selected = await validator.validateBackup(backupId)
      if (!selected.ok) stop(selected.code)
      stage(paths, selected.data.backup, candidate, migrations, expected)
      const stagedHash = digest(candidate)

      // Hold a reserved write lock while the online backup API reads through
      // its own independent connection. Never copy an open WAL database.
      regular(live)
      const initial = lstatSync(live,{bigint:true})
      const guard = new DatabaseSync(live, { allowExtension: false })
      let wal = false
      try {
        guard.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0')
        wal = guard.prepare('PRAGMA journal_mode').get()?.journal_mode === 'wal'
        if (wal && guard.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0) stop('BUSY')
        try { guard.exec('BEGIN IMMEDIATE') } catch { stop('BUSY') }
        verify(guard, migrations.length, expected, false)
        const reader = new DatabaseSync(live, { readOnly:true })
        try {
          const saved = await createBackupService(reader,paths,appVersion).createBackup({kind:'safety'})
          if (!saved.ok || saved.data.kind !== 'safety') stop('SAFETY_BACKUP_FAILED')
          state.safetyBackupId = saved.data.id
          const checked = await validator.validateBackup(saved.data.id)
          if (!checked.ok || checked.data.backup.kind !== 'safety' ||
              checked.data.backup.sha256 !== saved.data.sha256 ||
              checked.data.backup.schemaVersion !== migrations.length) stop('SAFETY_BACKUP_FAILED')
        } finally { reader.close() }
      } finally {
        try { if (guard.isTransaction) guard.exec('ROLLBACK') } finally { guard.close() }
      }
      // No awaits from here through replacement, verification and rollback.
      standalone(live)
      const current = lstatSync(live,{bigint:true})
      if (initial.dev !== current.dev || initial.ino !== current.ino) stop('BUSY')
      standalone(candidate)
      if (digest(candidate) !== stagedHash) stop('CHECKSUM_MISMATCH')
      if (wal) {
        const db = new DatabaseSync(candidate)
        try {
          if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') stop('RESTORE_FAILED')
        } finally { db.close() }
      }
      standalone(candidate)
      flush(candidate)
      state.candidateHash = digest(candidate)
      copyFileSync(live,original,constants.COPYFILE_EXCL)
      flush(original)
      state.originalHash = digest(original)
      if (digest(live) !== state.originalHash) stop('BUSY')
      if (!absent(join(recovery, 'upgrade-state.json'))) stop('RECOVERY_REQUIRED')
      if (!absent(retentionLock)) stop('BUSY')
      record('prepared')
      directory(dbDir)
      directory(work)
      standalone(candidate)
      standalone(live)
      renameSync(candidate,live)
      replaced = true
      record('replaced')
      inspect(live,state.candidateHash,migrations.length,expected,true)
      record('verified')
      result = {ok:true,data:{
        status:'completed', backupId, safetyBackupId:state.safetyBackupId, completedAt:new Date().toISOString()
      }}
    } catch (error) {
      const code = error instanceof RestoreFailure ? error.code :
        (error as NodeJS.ErrnoException)?.code === 'ENOSPC' ? 'INSUFFICIENT_SPACE' : 'RESTORE_FAILED'
      result = { ok:false, code }
      if (replaced) {
        try {
          standalone(live)
          standalone(original)
          if (digest(original) !== state.originalHash) stop('RECOVERY_REQUIRED')
          renameSync(original,live)
          inspect(live,state.originalHash,migrations.length,expected,false)
          result = { ok:false, code:'RESTORE_FAILED' }
        } catch {
          preserve = true
          result = { ok:false, code:'RECOVERY_REQUIRED' }
        }
      }
    } finally {
      if (claimed && !preserve) {
        try {
          if (madeWork) rmSync(work,{recursive:true,force:true,maxRetries:3})
          unlinkSync(paths.restoreState)
        } catch { result = {ok:false,code:'RECOVERY_REQUIRED'} }
      }
      busy = false
    }
    return result
  }
  return { previewRestore: validator.validateBackup, restoreOffline }
}
