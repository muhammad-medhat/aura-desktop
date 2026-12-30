import { DatabaseSync } from 'node:sqlite'
import { inspectCustomerPhones } from '../src/main/database/customerPhone.ts'

if (process.argv.length !== 3) {
  console.error('Usage: node scripts/check-customer-phones.mjs <database-file>')
  process.exitCode = 2
} else {
  let db
  try {
    db = new DatabaseSync(process.argv[2], { readOnly: true, allowExtension: false })
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    const report = inspectCustomerPhones(db)
    console.log(JSON.stringify(report))
    if (report.invalidIds.length || report.duplicateIds.length) process.exitCode = 1
  } catch {
    console.error('Cannot check this database. Verify the file and customer schema.')
    process.exitCode = 2
  } finally {
    db?.close()
  }
}
