import { join } from 'node:path'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupValidator } from '../src/main/backup/backupValidation.ts'
import { migrations } from './aura-validation-migrations.mjs'

if (!process.env.APPDATA || !process.argv[2]) {
  throw new Error('Run on Windows with node scripts/aura-validate-backup.mjs <backup-uuid>')
}
const paths = createBackupPaths(join(process.env.APPDATA, 'aura-pos'))
const result = await createBackupValidator(paths, migrations).validateBackup(process.argv[2])
if (!result.ok) {
  console.error('Backup validation failed', result.code)
  process.exitCode = 1
} else {
  const { backup, currentSchemaVersion, requiresMigration } = result.data
  console.table({ id: backup.id, kind: backup.kind, schemaVersion: backup.schemaVersion,
    currentSchemaVersion, requiresMigration, sizeBytes: backup.sizeBytes,
    checksum: 'OK', schema: 'OK', integrity: 'OK', foreignKeys: 'OK' })
}
