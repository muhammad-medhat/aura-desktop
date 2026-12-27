import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, open, stat, unlink } from 'node:fs/promises'
import { basename } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import type { BackupErrorCode, BackupMetadata, BackupRequest, CreateBackupResult } from '../../shared/backup'
import type { createBackupPaths } from './backupPaths'

type Paths = ReturnType<typeof createBackupPaths>

// One operation at a time across all services in the Electron main process.
let busy = false

function failureCode(error: unknown): BackupErrorCode {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'INSUFFICIENT_SPACE'
  if (['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR', 'EEXIST', 'ENOTSUP'].includes(code ?? '')) {
    return 'STORAGE_UNAVAILABLE'
  }
  if (error instanceof Error && error.message === 'UNSAFE_BACKUP_DIRECTORY') {
    return 'STORAGE_UNAVAILABLE'
  }
  return 'BACKUP_FAILED'
}

async function checksum(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

async function removeOwned(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('Backup cleanup failed', (error as NodeJS.ErrnoException).code)
    }
  }
}

// Main process only. The caller owns the live connection.
export function createBackupService(db: DatabaseSync, paths: Paths, appVersion: string) {
  async function createBackup(request: BackupRequest): Promise<CreateBackupResult> {
    if (busy) return { ok: false, code: 'BUSY' }
    busy = true
    const owned = new Set<string>()
    try {
      const kind = request?.kind
      if (!['manual', 'automatic', 'safety', 'upgrade'].includes(kind) ||
          typeof appVersion !== 'string' || !appVersion.trim()) {
        return { ok: false, code: 'INVALID_INPUT' }
      }
      const expected = request.kind === 'upgrade' ? request.schemaVersion : undefined
      if (kind === 'upgrade' && (expected === undefined || !Number.isSafeInteger(expected) || expected < 1)) {
        return { ok: false, code: 'INVALID_INPUT' }
      }
      if (db.isTransaction) return { ok: false, code: 'BUSY' }
      const source = db.location()
      if (!source) return { ok: false, code: 'INVALID_DATABASE' }
      paths.ensureDirectories()
      const now = new Date()
      const files = paths.newBackup(request, now)
      const id = basename(files.database).match(/-([0-9a-f-]{36})\.db$/i)?.[1]
      if (!id) return { ok: false, code: 'BACKUP_FAILED' }

      const temp = files.partialDatabase
      const reservation = await open(temp, 'wx', 0o600)
      owned.add(temp)
      await reservation.close()

      // A separate reader keeps the live connection available to the POS.
      const reader = new DatabaseSync(source, { readOnly: true })
      try {
        await backup(reader, temp, { rate: 128 })
      } finally {
        reader.close()
      }

      // Normalize only the snapshot so it needs no WAL or SHM files.
      const snapshot = new DatabaseSync(temp)
      let schemaVersion: number
      try {
        if (snapshot.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete') {
          return { ok: false, code: 'BACKUP_FAILED' }
        }
        const version = snapshot.prepare('PRAGMA user_version').get()?.user_version
        if (typeof version !== 'number' || version < 1 ||
            snapshot.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') {
          return { ok: false, code: 'INVALID_DATABASE' }
        }
        if (expected !== undefined && expected !== version) {
          return { ok: false, code: 'INCOMPATIBLE_SCHEMA' }
        }
        schemaVersion = version
      } finally {
        snapshot.close()
      }

      const handle = await open(temp, 'r+')
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
      const data: BackupMetadata = {
        formatVersion: 1,
        application: 'aura-pos',
        id,
        kind,
        createdAt: now.toISOString(),
        appVersion,
        schemaVersion,
        sizeBytes: (await stat(temp)).size,
        sha256: await checksum(temp)
      }
      const metadata = await open(files.partialMetadata, 'wx', 0o600)
      owned.add(files.partialMetadata)
      try {
        await metadata.writeFile(JSON.stringify(data, null, 2) + '\n', 'utf8')
        await metadata.sync()
      } finally {
        await metadata.close()
      }

      // Same-directory hard links publish without replacing existing names.
      // The JSON file is the completion marker. Ignore unpaired files in history.
      await link(temp, files.database)
      owned.add(files.database)
      await link(files.partialMetadata, files.metadata)
      owned.delete(files.database)
      return { ok: true, data }
    } catch (error) {
      return { ok: false, code: failureCode(error) }
    } finally {
      for (const file of owned) await removeOwned(file)
      busy = false
    }
  }
  return { createBackup }
}
