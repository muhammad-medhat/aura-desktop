import { app } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import { backupMigrations } from '../database/migrate'
import { createBackupPaths } from './backupPaths'
import { createBackupService } from './backupService'
import { createBackupValidator } from './backupValidation'
import { runProtectedUpgrade } from './preUpgrade'

// Return false if a normal quit was requested while awaiting the snapshot.
export async function upgradeAtStartup(db: DatabaseSync): Promise<boolean> {
  let quitRequested = false
  function waitForUpgrade(event: { preventDefault(): void }): void {
    event.preventDefault()
    quitRequested = true
  }
  app.on('before-quit',waitForUpgrade)
  try {
    const result = await runProtectedUpgrade(db,{
      paths:createBackupPaths(app.getPath('userData')),
      migrations:backupMigrations,
      appVersion:app.getVersion(),
      createBackupService,
      createBackupValidator
    })
    console.log('Database schema version:',result.to)
    console.log('Upgrade status:',result.status)
    if (result.backupId) console.log('Pre-upgrade backup ID:',result.backupId)
    if (result.recovered) console.log('Previous upgrade interruption resolved')
  } finally {
    app.removeListener('before-quit',waitForUpgrade)
  }
  if (quitRequested) {
    app.quit()
    return false
  }
  return true
}
