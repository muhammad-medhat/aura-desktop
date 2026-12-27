import type { DatabaseSync } from 'node:sqlite'
import { rolesUsersMigration } from './migrations/002-roles-users'
import { categoriesUnitsMigration } from './migrations/003-categories-units'
import { productsVariantsMigration } from './migrations/004-products-variants'
import { stockMovementsMigration } from './migrations/005-stock-movements'
import { salesMigration } from './migrations/006-sales'
import { purchasesMigration } from './migrations/007-purchases'
import { expensesMigration } from './migrations/008-expenses'
import { defaultRolesMigration } from './migrations/009-default-roles'
import { defaultUnitsMigration } from './migrations/010-default-units'
import { defaultSettingsMigration } from './migrations/011-default-settings'
import { defaultExpenseCategoriesMigration } from './migrations/012-default-expense-categories'

interface Migration {
  version: number
  name: string
  sql: string
}

// Append new versions here.
// Never edit a migration already shipped.
const migrations: readonly Migration[] = [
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
  defaultExpenseCategoriesMigration
]

export function runMigrations(db: DatabaseSync): void {
  for (const [index, migration] of migrations.entries()) {
    if (migration.version !== index + 1) {
      throw new Error('Migration versions must start at 1 and be consecutive')
    }
  }

  db.exec('BEGIN IMMEDIATE')

  try {
    const row = db.prepare('PRAGMA user_version').get()
    const current = row?.user_version

    if (typeof current !== 'number' || !Number.isInteger(current) || current < 0) {
      throw new Error('Invalid database schema version')
    }

    if (current > migrations.length) {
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

    console.log(`Database schema version: ${migrations.length}`)
    console.log(`Migrations applied: ${pending.length}`)
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }

    throw error
  }
}
export { migrations as backupMigrations }
