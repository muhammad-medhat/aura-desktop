import { join } from 'node:path'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { parseMetadata, createBackupValidator } from '../src/main/backup/backupValidation.ts'
import { createBackupHistory } from '../src/main/backup/backupHistory.ts'
import { createBackupRetention } from '../src/main/backup/backupRetention.ts'
import { migrations } from './aura-validation-migrations.mjs'

if (!process.env.APPDATA || process.argv.length !== 2) throw new Error('Preview only. Requires APPDATA and no arguments.')
const paths = createBackupPaths(join(process.env.APPDATA, 'aura-pos'))
const history = createBackupHistory(paths, parseMetadata)
const validator = createBackupValidator(paths, migrations)
const result = await createBackupRetention(paths, history, validator).preview()
if (!result.ok) {
  console.error('Retention preview blocked', result.code)
  process.exitCode = 1
} else {
  const { policy, entries, removableDatabaseBytes } = result.data
  console.log('PREVIEW ONLY - no backups deleted')
  console.log('Limits', policy)
  console.table(entries)
  for (const action of ['keep','review','remove']) {
    console.log(action, entries.filter(row => row.action === action).length)
  }
  console.log('Estimated removable database bytes', removableDatabaseBytes)
}
