// Development-only Windows smoke test. Run from the Aura POS project root.
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'

if (process.platform !== 'win32' || !process.env.APPDATA) throw new Error('Windows APPDATA required')
const root = join(process.env.APPDATA, 'aura-pos')
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const paths = createBackupPaths(root)
const db = new DatabaseSync(join(root, 'database', 'aura-pos.db'), { readOnly: true })
try {
  const result = await createBackupService(db, paths, version).createBackup({ kind: 'manual' })
  if (!result.ok) {
    console.error('Backup failed', result.code)
    process.exitCode = 1
  } else {
    console.log('Manual backup created', paths.directories.manual)
    console.table(result.data)
  }
} finally {
  db.close()
}
