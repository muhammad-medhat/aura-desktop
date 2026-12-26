import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { rolesUsersMigration } from '../src/main/database/migrations/002-roles-users.ts'
import { defaultRolesMigration } from '../src/main/database/migrations/009-default-roles.ts'
import { createAdminRepository } from '../src/main/database/adminRepository.ts'
import * as passwords from '../src/main/services/passwordService.ts'
import { createFirstRunService } from '../src/main/services/firstRunService.ts'

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT')
  db.exec(rolesUsersMigration.sql)
  db.exec(defaultRolesMigration.sql)
  const admins = createAdminRepository(db, passwords)
  const { getStartupState: read } = createFirstRunService(db, admins)
  return { db, admins, read }
}

test('fresh install shows setup without modifying any records', t => {
  const { db, read } = fixture(t)
  db.exec("INSERT INTO settings VALUES ('currency.code','EGP')")
  db.exec('PRAGMA query_only = ON')
  assert.deepEqual(read(), { screen: 'setup' })
})

test('creating the first administrator switches to login without restarting', async t => {
  const { admins, read } = fixture(t)
  assert.equal(read().screen, 'setup')
  await admins.createFirstAdmin({
    username: 'owner', displayName: 'مدير', password: 'Test fixture password only'
  })
  assert.deepEqual(read(), { screen: 'login' })
})

test('active cashier without setup marker still gets login', t => {
  const { db, read } = fixture(t)
  db.exec("INSERT INTO users(role_id,username,display_name,password_hash) SELECT id,'staff','Staff','fixture' FROM roles WHERE code='cashier'")
  assert.deepEqual(read(), { screen: 'login' })
})

test('disabled account cannot reopen setup', t => {
  const { db, read } = fixture(t)
  db.exec("INSERT INTO users(role_id,username,display_name,password_hash,is_active) SELECT id,'owner','Owner','fixture',0 FROM roles WHERE code='admin'")
  assert.deepEqual(read(), { screen: 'recovery', reason: 'NO_ACTIVE_USERS' })
})

test('setup marker prevents reopening setup after all users are removed', t => {
  const { db, read } = fixture(t)
  db.exec("INSERT INTO settings VALUES ('setup.admin_created','1')")
  assert.deepEqual(read(), { screen: 'recovery', reason: 'NO_ACTIVE_USERS' })
})

test('missing admin role blocks initial setup', t => {
  const { db, read } = fixture(t)
  db.exec("DELETE FROM roles WHERE code='admin'")
  assert.deepEqual(read(), { screen: 'recovery', reason: 'ADMIN_ROLE_MISSING' })
})

test('database errors propagate instead of authorizing setup', t => {
  const { db, read } = fixture(t)
  db.exec('DROP TABLE settings')
  assert.throws(read, /no such table/)
})
