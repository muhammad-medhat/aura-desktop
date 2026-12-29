import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  BackupErrorCode,
  BackupKind,
  BackupMetadata,
  RestorePreviewResult
} from '../../shared/backup'
import type { createBackupPaths } from './backupPaths'

type Paths = ReturnType<typeof createBackupPaths>
type Migration = { version: number; sql: string }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const keys = 'appVersion,application,createdAt,formatVersion,id,kind,schemaVersion,sha256,sizeBytes'
const kinds: BackupKind[] = ['manual', 'automatic', 'safety', 'upgrade']

function fail(code: BackupErrorCode): never {
  throw Object.assign(new Error(code), { validationCode: code })
}

export function parseMetadata(
  raw: Buffer,
  id: string,
  kind: BackupKind,
  name: string
): BackupMetadata {
  if (raw.length > 16384) fail('INVALID_METADATA')
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  } catch {
    fail('INVALID_METADATA')
  }
  if (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== keys) {
    fail('INVALID_METADATA')
  }
  const m = value as BackupMetadata
  if (
    m.application !== 'aura-pos' ||
    m.id !== id ||
    m.kind !== kind ||
    !Number.isSafeInteger(m.formatVersion)
  )
    fail('INVALID_METADATA')
  if (m.formatVersion !== 1) fail('UNSUPPORTED_FORMAT')
  if (
    typeof m.appVersion !== 'string' ||
    !/^[0-9A-Za-z.+-]{1,100}$/.test(m.appVersion) ||
    typeof m.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(m.createdAt)) ||
    new Date(m.createdAt).toISOString() !== m.createdAt ||
    !Number.isSafeInteger(m.schemaVersion) ||
    m.schemaVersion < 1 ||
    !Number.isSafeInteger(m.sizeBytes) ||
    m.sizeBytes < 1 ||
    typeof m.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(m.sha256)
  ) {
    fail('INVALID_METADATA')
  }
  const stamp = m.createdAt.slice(0, 19).replace(/[-:]/g, '').replace('T', '-') + 'Z'
  const label =
    kind === 'automatic' ? 'auto' : kind === 'upgrade' ? 'upgrade-v' + m.schemaVersion : kind
  if (name !== ['aura-pos', label, stamp, id].join('-') + '.db') fail('INVALID_METADATA')
  return m
}

async function checkDirectory(path: string): Promise<void> {
  const info = await lstat(path)
  if (info.isSymbolicLink() || !info.isDirectory()) fail('STORAGE_UNAVAILABLE')
}

async function resolvePair(paths: Paths, id: string) {
  await checkDirectory(dirname(paths.directories.manual))
  const matches: { name: string; kind: BackupKind; folder: string }[] = []
  for (const kind of kinds) {
    const folder = paths.directories[kind]
    await checkDirectory(folder)
    const names = await readdir(folder)
    for (const name of names) {
      if (name.endsWith('-' + id + '.db')) matches.push({ name, kind, folder })
    }
  }
  if (!matches.length) fail('BACKUP_NOT_FOUND')
  if (matches.length !== 1) fail('INVALID_METADATA')
  const { name, kind, folder } = matches[0]!
  const database = join(folder, name)
  const json = database.slice(0, -3) + '.json'
  const info = await lstat(json).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') fail('INVALID_METADATA')
    throw error
  })
  if (!info.isFile() || info.isSymbolicLink() || info.size > 16384) fail('INVALID_METADATA')
  const metadata = parseMetadata(await readFile(json), id, kind, name)
  const file = await lstat(database)
  if (!file.isFile() || file.isSymbolicLink()) fail('INVALID_DATABASE')
  if (file.size !== metadata.sizeBytes) fail('CHECKSUM_MISMATCH')
  return { database, metadata }
}

// Compare declared objects with a reference built only from trusted application SQL.
// Normalize line endings for Windows checkouts. Keep SQL literals and trigger bodies.
function schema(db: DatabaseSync): string {
  const rows = db
    .prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name"
    )
    .all()
  return JSON.stringify(
    rows.map(({ type, name, sql }) => [
      type,
      name,
      typeof sql === 'string' ? sql.replace(/\r\n?/g, '\n').trim() : sql
    ])
  )
}

function inspect(file: string, version: number, expected: string): void {
  try {
    const db = new DatabaseSync(file, { readOnly: true, allowExtension: false })
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY')
      if (db.prepare('PRAGMA user_version').get()?.user_version !== version)
        fail('INCOMPATIBLE_SCHEMA')
      if (schema(db) !== expected) fail('INCOMPATIBLE_SCHEMA')
      if (
        db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get()
      )
        fail('INVALID_DATABASE')
    } finally {
      db.close()
    }
  } catch (error) {
    if ((error as { validationCode?: string })?.validationCode === 'INCOMPATIBLE_SCHEMA') {
      fail('INCOMPATIBLE_SCHEMA')
    }
    fail('INVALID_DATABASE')
  }
}

// Pass the application's trusted ordered migrations, never SQL from the backup or renderer.
export function createBackupValidator(paths: Paths, migrations: readonly Migration[]) {
  const currentSchemaVersion = migrations.length
  if (!currentSchemaVersion || migrations.some((m, i) => m.version !== i + 1 || !m.sql.trim())) {
    throw new Error('INVALID_MIGRATION_LIST')
  }
  const reference = new DatabaseSync(':memory:')
  const expected = new Map<number, string>()
  try {
    for (const migration of migrations) {
      reference.exec(migration.sql)
      expected.set(migration.version, schema(reference))
    }
  } finally {
    reference.close()
  }

  async function validateBackup(id: string): Promise<RestorePreviewResult> {
    if (typeof id !== 'string' || !uuid.test(id)) return { ok: false, code: 'INVALID_INPUT' }
    try {
      const { database, metadata } = await resolvePair(paths, id)
      const definition = expected.get(metadata.schemaVersion)
      if (!definition) fail('INCOMPATIBLE_SCHEMA')
      // The standalone CLI can run before the first launch after an upgrade.
      await checkDirectory(dirname(paths.validation))
      try {
        await mkdir(paths.validation, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      await checkDirectory(paths.validation)
      // Never borrow restore staging. A PID protects live CLI jobs during startup.
      const dir = await mkdtemp(join(paths.validation, 'validate-' + process.pid + '-'))
      try {
        // Hash and inspect the same isolated copy, away from sibling WAL/journal files.
        const file = join(dir, 'snapshot.db')
        await copyFile(database, file, constants.COPYFILE_EXCL)
        if ((await stat(file)).size !== metadata.sizeBytes) fail('CHECKSUM_MISMATCH')
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(file)) hash.update(chunk)
        if (hash.digest('hex') !== metadata.sha256) fail('CHECKSUM_MISMATCH')
        inspect(file, metadata.schemaVersion, definition)
        return {
          ok: true,
          data: {
            backup: metadata,
            currentSchemaVersion,
            requiresMigration: metadata.schemaVersion < currentSchemaVersion
          }
        }
      } finally {
        await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      }
    } catch (error) {
      const e = error as { validationCode?: BackupErrorCode; code?: string }
      if (e?.validationCode) return { ok: false, code: e.validationCode }
      if (e?.code === 'ENOSPC' || e?.code === 'EDQUOT')
        return { ok: false, code: 'INSUFFICIENT_SPACE' }
      return { ok: false, code: 'STORAGE_UNAVAILABLE' }
    }
  }
  return { validateBackup }
}
