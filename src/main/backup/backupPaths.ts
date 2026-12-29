import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

export type BackupRequest =
  | { kind: 'manual' | 'automatic' | 'safety' }
  | { kind: 'upgrade'; schemaVersion: number }

function ensureDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('UNSAFE_BACKUP_DIRECTORY')
  }
}

// Pass app.getPath('userData') from the Electron main process.
export function createBackupPaths(userDataPath: string) {
  if (!isAbsolute(userDataPath)) throw new Error('INVALID_USER_DATA_PATH')
  const root = resolve(userDataPath)
  const backups = join(root, 'backups')
  const recovery = join(root, 'recovery')
  const logs = join(root, 'logs')
  const staging = join(recovery, 'staging')
  const validation = join(recovery, 'validation')
  const directories = Object.freeze({
    manual: join(backups, 'manual'),
    automatic: join(backups, 'automatic'),
    safety: join(backups, 'safety'),
    upgrade: join(backups, 'upgrades')
  })

  function ensureDirectories(): void {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    for (const path of [backups, ...Object.values(directories), recovery, staging, validation, logs]) {
      ensureDirectory(path)
    }
  }

  // Names only. The backup writer must reserve temporary files exclusively.
  function newBackup(request: BackupRequest, now = new Date()) {
    const kind = request.kind
    let label: string
    switch (kind) {
      case 'manual':
      case 'safety':
        label = kind
        break
      case 'automatic':
        label = 'auto'
        break
      case 'upgrade': {
        const version = request.schemaVersion
        if (!Number.isSafeInteger(version) || version < 1) {
          throw new Error('INVALID_SCHEMA_VERSION')
        }
        label = 'upgrade-v' + version
        break
      }
      default:
        throw new Error('INVALID_BACKUP_KIND')
    }

    const timestamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-') + 'Z'
    const base = join(directories[kind], ['aura-pos', label, timestamp, randomUUID()].join('-'))
    return {
      database: base + '.db',
      metadata: base + '.json',
      partialDatabase: base + '.db.partial',
      partialMetadata: base + '.json.partial'
    }
  }

  return {
    directories,
    staging,
    validation,
    restoreState: join(recovery, 'restore-state.json'),
    backupLog: join(logs, 'backup.log'),
    ensureDirectories,
    newBackup
  }
}
