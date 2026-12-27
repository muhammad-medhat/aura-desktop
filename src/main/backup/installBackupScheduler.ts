import { app, powerMonitor } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import type { BackupSchedule } from '../../shared/backupSchedule'
import { access } from '../editionIpc'
import { backupMigrations } from '../database/migrate'
import { createBackupPaths } from './backupPaths'
import { createBackupService } from './backupService'
import { createBackupHistory } from './backupHistory'
import { createBackupValidator, parseMetadata } from './backupValidation'
import { createBackupRetention } from './backupRetention'
import { createBackupScheduler } from './backupScheduler'

interface InstallationOptions {
  schedule?: BackupSchedule
  cleanup?: 'preview' | 'apply'
}

let installed = false
export let backupScheduler: ReturnType<typeof createBackupScheduler> | undefined

// Install once in the main process after startup recovery and migrations.
export function installBackupScheduler(db: DatabaseSync, options: InstallationOptions = {}): void {
  if (installed) return
  access.requireFeature('backupRestore')
  const paths = createBackupPaths(app.getPath('userData'))
  const history = createBackupHistory(paths, parseMetadata)
  const validator = createBackupValidator(paths, backupMigrations)
  const writer = createBackupService(db, paths, app.getVersion())
  // Scope scheduled retention to automatic copies. Other kinds have separate lifecycles.
  const retention = createBackupRetention(paths, history, validator, {
    automatic: 30,
    safety: Number.MAX_SAFE_INTEGER,
    upgrade: Number.MAX_SAFE_INTEGER
  })
  const scheduler = createBackupScheduler({
    db,
    paths,
    history,
    validator,
    writer,
    retention,
    edition: access.info.edition,
    cleanup: options.cleanup ?? 'preview',
    report(result) {
      if (result.status === 'failed') console.warn('Automatic backup failed', result.code)
      else if (result.status === 'created') console.log('Automatic backup verified', result)
    }
  })
  if (options.schedule) scheduler.configure(options.schedule)
  const resume = (): void => {
    void scheduler.checkNow()
  }
  let draining = false
  let drained = false
  app.on('before-quit', (event) => {
    if (drained) return
    event.preventDefault()
    if (draining) return
    draining = true
    powerMonitor.removeListener('resume', resume)
    void scheduler
      .stop()
      .catch(() => console.warn('Backup scheduler shutdown error'))
      .finally(() => {
        drained = true
        setImmediate(() => app.quit())
      })
  })
  powerMonitor.on('resume', resume)
  installed = true
  scheduler.start()
  backupScheduler = scheduler
  console.log('Automatic backup scheduler started', options.cleanup ?? 'preview')
}
