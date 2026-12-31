import type { DatabaseSync } from 'node:sqlite'
import { rolesUsersMigration } from './migrations/002-roles-users.ts'
import { categoriesUnitsMigration } from './migrations/003-categories-units.ts'
import { productsVariantsMigration } from './migrations/004-products-variants.ts'
import { stockMovementsMigration } from './migrations/005-stock-movements.ts'
import { salesMigration } from './migrations/006-sales.ts'
import { purchasesMigration } from './migrations/007-purchases.ts'
import { expensesMigration } from './migrations/008-expenses.ts'
import { defaultRolesMigration } from './migrations/009-default-roles.ts'
import { defaultUnitsMigration } from './migrations/010-default-units.ts'
import { defaultSettingsMigration } from './migrations/011-default-settings.ts'
import { defaultExpenseCategoriesMigration } from './migrations/012-default-expense-categories.ts'
import { saleVariantSnapshotMigration } from './migrations/013-sale-variant-snapshot.ts'

import { staffPasswordMigration } from './migrations/014-staff-password-change.ts'

import { securityAuditMigration } from './migrations/015-security-audit.ts'

import { customerPhonesMigration } from './migrations/016-customer-phones.ts'

import { customerStatusMigration } from './migrations/017-customer-status.ts'
import { supplierStatusMigration } from './migrations/019-supplier-status.ts'
import { supplierPhonesMigration } from './migrations/018-supplier-phones.ts'

interface Migration {
  version: number
  name: string
  sql: string
}

// Node scripts import this same module. Keep it free of Electron and database side effects.
function defineMigrations(entries: readonly Migration[]): readonly Migration[] {
  if (!entries.length) throw new Error('Missing database migrations')
  return Object.freeze(entries.map((entry, index) => {
    if (entry.version !== index + 1 || !entry.name.trim() || !entry.sql.trim()) {
      throw new Error('Expected a named, nonempty migration at version ' + (index + 1))
    }
    return Object.freeze({ ...entry })
  }))
}

// Append new versions here.
// Never edit a migration already shipped.
const migrations = defineMigrations([
  {
    version: 1,
    name: 'Create shop settings',
    sql: `
      CREATE TABLE settings (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      ) STRICT;
    `
  },
  rolesUsersMigration,
  categoriesUnitsMigration,
  productsVariantsMigration,
  stockMovementsMigration,
  salesMigration,
  purchasesMigration,
  expensesMigration,
  defaultRolesMigration,
  defaultUnitsMigration,
  defaultSettingsMigration,
  defaultExpenseCategoriesMigration,
  saleVariantSnapshotMigration,
  staffPasswordMigration,
  securityAuditMigration,
  customerPhonesMigration,
  customerStatusMigration,
  supplierPhonesMigration,
  supplierStatusMigration
])

// A validated sequence starts at 1 with no gaps, so its length is the target version.
// A backup's actual version still comes from its own PRAGMA user_version.
export const CURRENT_SCHEMA_VERSION = migrations.length
export { migrations as backupMigrations }

export function runMigrations(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')

  try {
    const row = db.prepare('PRAGMA user_version').get()
    const current = row?.user_version

    if (typeof current !== 'number' || !Number.isInteger(current) || current < 0) {
      throw new Error('Invalid database schema version')
    }

    if (current > CURRENT_SCHEMA_VERSION) {
      throw new Error('This database requires a newer version of Aura POS')
    }

    const pending = migrations.slice(current)

    for (const migration of pending) {
      console.log(`Applying migration ${migration.version}: ${migration.name}`)

      db.exec(migration.sql)

      db.exec(`PRAGMA user_version = ${migration.version}`)
    }

    if (pending.length && db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('Foreign key check failed after migration')
    }

    db.exec('COMMIT')

    console.log(`Database schema version: ${CURRENT_SCHEMA_VERSION}`)
    console.log(`Migrations applied: ${pending.length}`)
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }

    throw error
  }
}
