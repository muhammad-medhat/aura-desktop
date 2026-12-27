import { randomUUID } from 'node:crypto'
import {
  closeSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync,
  renameSync, unlinkSync, writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { constants, DatabaseSync } from 'node:sqlite'
import type { createBackupPaths } from './backupPaths'
import type { createBackupService } from './backupService'
import type { createBackupValidator } from './backupValidation'

type Migration = { readonly version: number; readonly sql: string }
type Paths = ReturnType<typeof createBackupPaths>
interface Options {
  paths: Paths
  migrations: readonly Migration[]
  appVersion: string
  createBackupService: typeof createBackupService
  createBackupValidator: typeof createBackupValidator
}
interface Receipt {
  formatVersion: 1
  from: number
  to: number
  backupId: string
  sha256: string
}
export interface UpgradeReport {
  readonly status: 'current' | 'initialized' | 'upgraded' | 'commit-confirmed'
  readonly from: number
  readonly to: number
  readonly backupId: string | null
  readonly recovered: boolean
}

function exists(path: string): boolean {
  return lstatSync(path,{throwIfNoEntry:false}) !== undefined
}

function assertStorage(paths: Paths): void {
  const root = dirname(paths.restoreState)
  for (const dir of [root,paths.staging]) {
    const info = lstatSync(dir)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('UNSAFE_RECOVERY_PATH')
  }
  if (exists(paths.restoreState) || exists(join(root,'retention.lock')) ||
      readdirSync(paths.staging).some(n => n.toLowerCase().startsWith('restore-'))) {
    throw new Error('RECOVERY_REQUIRED')
  }
}

function readReceipt(file: string): Receipt | null {
  if (!exists(file)) return null
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4096) {
    throw new Error('UNSAFE_UPGRADE_STATE')
  }
  let value: Receipt
  try { value = JSON.parse(readFileSync(file,'utf8')) as Receipt }
  catch { throw new Error('INVALID_UPGRADE_STATE') }
  if (!value || Object.keys(value).sort().join(',') !== 'backupId,formatVersion,from,sha256,to' ||
      value.formatVersion !== 1 || !Number.isSafeInteger(value.from) || value.from < 1 ||
      !Number.isSafeInteger(value.to) || value.to <= value.from ||
      typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256) ||
      typeof value.backupId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.backupId)) {
    throw new Error('INVALID_UPGRADE_STATE')
  }
  return value
}

function publish(file: string, value: Receipt): void {
  const temporary = file + '.' + randomUUID() + '.tmp'
  const fd = openSync(temporary,'wx',0o600)
  try {
    try {
      writeFileSync(fd,JSON.stringify(value)+'\n')
      fsyncSync(fd)
    } finally { closeSync(fd) }
    if (exists(file)) throw new Error('UPGRADE_ALREADY_PENDING')
    renameSync(temporary,file)
  } catch (error) {
    if (exists(temporary)) unlinkSync(temporary)
    throw error
  }
}

function versionOf(db: DatabaseSync): number {
  const n = db.prepare('PRAGMA user_version').get()?.user_version
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Error('INVALID_SCHEMA_VERSION')
  return n
}

function schema(db: DatabaseSync): string {
  return JSON.stringify(db.prepare(
    "SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name"
  ).all().map(({type,name,sql}) => [
    type,name,typeof sql === 'string' ? sql.replace(/\r\n?/g,'\n').trim() : sql
  ]))
}

function check(db: DatabaseSync, version: number, expected: string): void {
  if (versionOf(db) !== version || schema(db) !== expected) throw new Error('UPGRADE_SCHEMA_MISMATCH')
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) throw new Error('UPGRADE_INTEGRITY_FAILED')
}

// Migration files contain trusted schema/data SQL. Only the outer runner may
// change transaction boundaries or attach databases during this operation.
function execute(db: DatabaseSync, items: readonly Migration[]): void {
  db.setAuthorizer((action) => {
    if (action === constants.SQLITE_TRANSACTION || action === constants.SQLITE_SAVEPOINT ||
        action === constants.SQLITE_ATTACH || action === constants.SQLITE_DETACH) {
      return constants.SQLITE_DENY
    }
    return constants.SQLITE_OK
  })
  try {
    for (const item of items) {
      db.exec(item.sql)
      db.exec('PRAGMA user_version=' + item.version)
    }
  } finally { db.setAuthorizer(null) }
}

function reference(items: readonly Migration[]): string {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys=ON')
    execute(db,items)
    return schema(db)
  } finally { db.close() }
}

async function validateReceipt(options: Options, receipt: Receipt): Promise<void> {
  // Only replay the source schema in memory. Pending SQL must not run before verification.
  const validator = options.createBackupValidator(options.paths, options.migrations.slice(0,receipt.from))
  const result = await validator.validateBackup(receipt.backupId)
  if (!result.ok) throw new Error('UPGRADE_BACKUP_INVALID_' + result.code)
  const m = result.data.backup
  if (m.kind !== 'upgrade' || m.schemaVersion !== receipt.from ||
      m.sha256 !== receipt.sha256 || m.id !== receipt.backupId) throw new Error('UPGRADE_BACKUP_MISMATCH')
}

async function snapshot(db: DatabaseSync, options: Options, from: number): Promise<Receipt> {
  const location = db.location()
  if (!location) throw new Error('UPGRADE_REQUIRES_FILE')
  const reader = new DatabaseSync(location,{readOnly:true,allowExtension:false})
  try {
    const service = options.createBackupService(reader,options.paths,options.appVersion)
    const saved = await service.createBackup({kind:'upgrade',schemaVersion:from})
    if (!saved.ok) throw new Error('UPGRADE_BACKUP_FAILED_' + saved.code)
    const receipt: Receipt = {formatVersion:1,from,to:options.migrations.length,
      backupId:saved.data.id,sha256:saved.data.sha256}
    await validateReceipt(options,receipt)
    return receipt
  } finally { reader.close() }
}

// Invoke once, after startup recovery, before registering writers or opening a window.
// A failure rejects startup. Never fall back to the unprotected migration runner.
export async function runProtectedUpgrade(db: DatabaseSync, options: Options): Promise<UpgradeReport> {
  const {paths,migrations} = options
  const to = migrations.length
  if (!to || migrations.some((m,i) => m.version !== i+1 || !m.sql.trim())) {
    throw new Error('INVALID_MIGRATION_LIST')
  }
  if (db.isTransaction) throw new Error('DATABASE_BUSY')
  const file = join(dirname(paths.restoreState),'upgrade-state.json')
  const initial = versionOf(db)
  if (initial > to) throw new Error('NEWER_DATABASE')
  if (initial === to && !exists(file)) {
    return {status:'current',from:initial,to,backupId:null,recovered:false}
  }
  assertStorage(paths)
  const journal = db.prepare('PRAGMA journal_mode').get()?.journal_mode
  if (journal !== 'wal' && journal !== 'delete' && journal !== 'truncate' && journal !== 'persist') {
    throw new Error('UNSAFE_JOURNAL_MODE')
  }
  const previousSync = db.prepare('PRAGMA synchronous').get()?.synchronous
  if (typeof previousSync !== 'number' || previousSync < 1 || previousSync > 3) {
    throw new Error('UNSAFE_SYNC_MODE')
  }
  db.exec('PRAGMA synchronous=FULL')
  try {
    db.exec('BEGIN IMMEDIATE')
    const from = versionOf(db)
    if (from !== initial) throw new Error('DATABASE_CHANGED')
    const pending = readReceipt(file)
    if (pending) {
      if (pending.to > to || (from !== pending.from && from !== pending.to)) {
        throw new Error('UPGRADE_STATE_CONFLICT')
      }
      await validateReceipt(options,pending)
      check(db,from,reference(migrations.slice(0,from)))
      assertStorage(paths)
      if (from === to) {
        db.exec('COMMIT')
        unlinkSync(file)
        return {status:'commit-confirmed',from:pending.from,to,backupId:pending.backupId,recovered:true}
      }
      // SQLite rolled back or a newer release is now pending. Never reuse a
      // previous snapshot for a new attempt, as the shop may have changed.
      unlinkSync(file)
    }
    let receipt: Receipt | null = null
    if (from === 0) {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()) {
        throw new Error('UNVERSIONED_DATABASE')
      }
    } else {
      receipt = await snapshot(db,options,from)
      assertStorage(paths)
      publish(file,receipt)
    }
    const expected = reference(migrations)
    execute(db,migrations.slice(from))
    check(db,to,expected)
    db.exec('COMMIT')
    // If a process exits after COMMIT, next startup confirms the committed
    // schema instead of replaying migrations or replacing current business data.
    check(db,to,expected)
    if (receipt) unlinkSync(file)
    return {status:from === 0 ? 'initialized' : 'upgraded',from,to,
      backupId:receipt?.backupId ?? null,recovered:pending !== null}
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  } finally {
    if (!db.isTransaction) db.exec('PRAGMA synchronous=' + previousSync)
  }
}
