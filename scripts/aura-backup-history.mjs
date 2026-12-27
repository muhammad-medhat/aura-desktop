import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { parseMetadata } from '../src/main/backup/backupValidation.ts'
import { createBackupHistory } from '../src/main/backup/backupHistory.ts'

const { values } = parseArgs({
  options: Object.fromEntries(['kind','status','order','from','to'].map(key => [key, { type: 'string' }]))
})
if (!process.env.APPDATA) throw new Error('APPDATA is required')
const paths = createBackupPaths(join(process.env.APPDATA, 'aura-pos'))
const result = await createBackupHistory(paths, parseMetadata).getHistory(values)
if (!result.ok) {
  console.error('Backup history failed', result.code)
  process.exitCode = 1
} else {
  console.table(result.data.map(row => ({
    UTC: row.createdAt, kind: row.kind, status: row.status, schema: row.metadata?.schemaVersion ?? '-',
    bytes: row.metadata?.sizeBytes ?? '-', partial: row.hasPartial, issue: row.reason ?? '-', id: row.id
  })))
  console.log('Entries:', result.data.length)
  console.log('Complete means paired files and matching size. Run validation before restore.')
}
