import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { backupMigrations, CURRENT_SCHEMA_VERSION, runMigrations } from '../src/main/database/migrate.ts'
import * as cli from '../scripts/aura-validation-migrations.mjs'

test('application, CLI and CommonJS drill share one immutable migration registry', () => {
  const drill = createRequire(import.meta.url)('../scripts/aura-validation-migrations.mjs')
  for (const consumer of [cli, drill]) {
    assert.equal(consumer.migrations, backupMigrations)
    assert.equal(consumer.CURRENT_SCHEMA_VERSION, CURRENT_SCHEMA_VERSION)
  }
  assert.ok(Object.isFrozen(backupMigrations))
  assert.ok(backupMigrations.every(m => Object.isFrozen(m)))
  assert.equal(CURRENT_SCHEMA_VERSION, backupMigrations.at(-1).version)
  assert.deepEqual(backupMigrations.map(m => m.version), backupMigrations.map((_, i) => i + 1))
})

test('every numbered migration file after inline migration 001 is registered exactly once', async () => {
  const dir = new URL('../src/main/database/migrations/', import.meta.url)
  const files = readdirSync(dir).filter(name => /^\d{3,}-[\w-]+\.ts$/.test(name))
  const numbers = files.map(name => Number(name.split('-')[0])).sort((a,b) => a-b)
  assert.deepEqual(numbers, backupMigrations.slice(1).map(m => m.version))
  for (const name of files) {
    const version = Number(name.split('-')[0])
    const exports = Object.values(await import(new URL(name,dir)))
    const matches = exports.filter(m => m?.version === version)
    assert.equal(matches.length, 1, name)
    assert.deepEqual(matches[0], backupMigrations[version-1], name)
  }
})

test('fresh install and a second run agree with the registry and preserve shop settings', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  runMigrations(db)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, CURRENT_SCHEMA_VERSION)
  db.exec("UPDATE settings SET value='Test Shop' WHERE key='store.name_en'")
  runMigrations(db)
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='store.name_en'").get().value, 'Test Shop')
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, CURRENT_SCHEMA_VERSION)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('newer database is refused without changing its version or creating any tables', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const future = CURRENT_SCHEMA_VERSION + 1
  db.exec('PRAGMA user_version=' + future)
  assert.throws(() => runMigrations(db), /newer version/)
  assert.equal(db.isTransaction, false)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, future)
  assert.deepEqual(db.prepare('SELECT name FROM sqlite_schema').all(), [])
})
