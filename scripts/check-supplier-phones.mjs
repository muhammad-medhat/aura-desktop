import { DatabaseSync } from 'node:sqlite'
import { inspectSupplierProfiles } from '../src/main/database/supplierRepository.ts'
import { inspectSupplierPhones } from '../src/main/database/supplierPhone.ts'

if (process.argv.length !== 3) {
  console.error('Usage: node scripts/check-supplier-phones.mjs <database-file>')
  process.exitCode = 2
} else {
  let db
  try {
    db = new DatabaseSync(process.argv[2], { readOnly: true, allowExtension: false })
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    db.exec('BEGIN')
    const report = {...inspectSupplierPhones(db), invalidProfileIds:inspectSupplierProfiles(db)}
    db.exec('COMMIT')
    console.log(JSON.stringify(report))
    if (report.invalidIds.length || report.duplicateIds.length || report.invalidProfileIds.length) process.exitCode = 1
  } catch {
    console.error('Cannot check this database. Verify the file and supplier schema.')
    process.exitCode = 2
  } finally {
    db?.close()
  }
}
